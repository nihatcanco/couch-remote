import * as path from 'path';
import * as vscode from 'vscode';

export interface OutputLine {
  sessionId: string;
  category: string;
  text: string;
}

interface Frame {
  id: number;
  name: string;
  path?: string;
  source?: string;
  line: number;
  column: number;
}

type SessionState = 'running' | 'stopped' | 'terminated';

interface Tracked {
  session: vscode.DebugSession;
  state: SessionState;
  threadId?: number;
  reason?: string;
  description?: string;
  frames: Frame[];
  output: OutputLine[];
  /** Characters of text in `output`. */
  outputChars: number;
  endedAt?: number;
}

interface LaunchEntry {
  folder?: string;
  folderName: string;
  name: string;
  type?: string;
  request?: string;
  compound: boolean;
}

const MAX_OUTPUT_PER_SESSION = 1000;
/** Keeps the buffered console output of a session, and the updates between windows, to a sensible size. */
const MAX_OUTPUT_CHARS_PER_SESSION = 200_000;
const MAX_LINE_CHARS = 10_000;
const MAX_ENDED_SESSIONS = 3;
/** DAP requests after which the debuggee is running again. */
const RESUME_REQUESTS = new Set(['continue', 'next', 'stepIn', 'stepOut', 'stepBack', 'reverseContinue', 'goto', 'restartFrame']);
const STEP_REQUESTS: Record<string, string> = {
  continue: 'continue',
  pause: 'pause',
  stepOver: 'next',
  stepInto: 'stepIn',
  stepOut: 'stepOut',
};

/**
 * Tracks debug sessions through a debug adapter tracker (stopped/continued/output events)
 * and drives them with DAP requests.
 */
export class DebugController implements vscode.Disposable {
  private readonly sessions = new Map<string, Tracked>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly outputEmitter = new vscode.EventEmitter<OutputLine>();
  private readonly disposables: vscode.Disposable[] = [];

  readonly onDidChange = this.changeEmitter.event;
  readonly onOutput = this.outputEmitter.event;

  constructor() {
    this.disposables.push(
      this.changeEmitter,
      this.outputEmitter,
      vscode.debug.registerDebugAdapterTrackerFactory('*', {
        createDebugAdapterTracker: (session) => this.createTracker(session),
      }),
      vscode.debug.onDidStartDebugSession((session) => {
        this.track(session);
        this.changed();
      }),
      vscode.debug.onDidTerminateDebugSession((session) => this.ended(session)),
      vscode.debug.onDidChangeActiveDebugSession(() => this.changed()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('launch')) {
          this.changed();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.changed()),
    );
    if (vscode.debug.activeDebugSession) {
      this.track(vscode.debug.activeDebugSession);
    }
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }

  snapshot() {
    const sessions = [...this.sessions.values()].map((t) => ({
      id: t.session.id,
      name: t.session.name,
      type: t.session.type,
      parentId: t.session.parentSession?.id,
      folder: t.session.workspaceFolder?.name,
      state: t.state,
      reason: t.reason,
      description: t.description,
      threadId: t.threadId,
      frames: t.frames,
      endedAt: t.endedAt,
    }));
    return {
      configs: this.configs(),
      activeId: vscode.debug.activeDebugSession?.id,
      sessions,
    };
  }

  outputBacklog(): OutputLine[] {
    return [...this.sessions.values()].flatMap((t) => t.output);
  }

  async start(folderUri: string | undefined, name: string, noDebug: boolean): Promise<void> {
    let folder: vscode.WorkspaceFolder | undefined;
    if (folderUri) {
      folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(folderUri));
      if (!folder) {
        throw new Error('Workspace folder not found');
      }
    }
    const ok = await vscode.debug.startDebugging(folder, name, { noDebug });
    if (!ok) {
      throw new Error(`Could not start "${name}". Check VS Code for details.`);
    }
  }

  async action(sessionId: string, action: string): Promise<void> {
    const t = this.get(sessionId);
    const session = t.session;
    if (action === 'stop') {
      await vscode.debug.stopDebugging(session);
      return;
    }
    if (action === 'restart') {
      await this.restart(session);
      return;
    }
    const command = STEP_REQUESTS[action];
    if (!command) {
      throw new Error(`Unknown action: ${action}`);
    }
    const threadId = t.threadId ?? (await this.firstThread(session));
    if (threadId === undefined) {
      throw new Error('This session has no threads. Try its child session.');
    }
    // The tracker sees this request and marks the session as running.
    await session.customRequest(command, { threadId });
  }

  async evaluate(sessionId: string, expression: string, frameId?: number) {
    const t = this.get(sessionId);
    const response = await t.session.customRequest('evaluate', {
      expression,
      frameId: frameId ?? t.frames[0]?.id,
      context: 'repl',
    });
    return {
      result: String(response?.result ?? ''),
      type: typeof response?.type === 'string' ? response.type : undefined,
      ref: toInt(response?.variablesReference),
    };
  }

  async scopes(sessionId: string, frameId: number) {
    const t = this.get(sessionId);
    const response = await t.session.customRequest('scopes', { frameId });
    return (response?.scopes ?? []).map((s: { name: string; variablesReference: number; expensive?: boolean }) => ({
      name: String(s.name),
      ref: toInt(s.variablesReference),
      expensive: !!s.expensive,
    }));
  }

  async variables(sessionId: string, ref: number) {
    const t = this.get(sessionId);
    const response = await t.session.customRequest('variables', { variablesReference: ref });
    return (response?.variables ?? []).map(
      (v: { name: string; value: string; type?: string; variablesReference: number }) => ({
        name: String(v.name),
        value: String(v.value),
        type: typeof v.type === 'string' ? v.type : undefined,
        ref: toInt(v.variablesReference),
      }),
    );
  }

  clearEnded(): void {
    for (const [id, t] of this.sessions) {
      if (t.state === 'terminated') {
        this.sessions.delete(id);
      }
    }
    this.changed();
  }

  private get(sessionId: string): Tracked {
    const t = this.sessions.get(sessionId);
    if (!t || t.state === 'terminated') {
      throw new Error('Debug session not found or already ended');
    }
    return t;
  }

  private async restart(session: vscode.DebugSession): Promise<void> {
    let root = session;
    while (root.parentSession) {
      root = root.parentSession;
    }
    let active = vscode.debug.activeDebugSession;
    while (active?.parentSession) {
      active = active.parentSession;
    }
    if (active?.id === root.id) {
      // The built-in command handles compounds and adapter-specific restart support.
      await vscode.commands.executeCommand('workbench.action.debug.restart');
      return;
    }
    const folder = root.workspaceFolder;
    const configuration = root.configuration;
    await vscode.debug.stopDebugging(root);
    await vscode.debug.startDebugging(folder, configuration);
  }

  private createTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker {
    const t = this.track(session);
    return {
      onWillReceiveMessage: (message: { type?: string; command?: string }) => {
        if (message?.type === 'request' && message.command && RESUME_REQUESTS.has(message.command)) {
          this.setRunning(t);
        }
      },
      onDidSendMessage: (message: { type?: string; event?: string; body?: Record<string, unknown> }) => {
        if (message?.type !== 'event') {
          return;
        }
        if (message.event === 'stopped') {
          void this.onStopped(t, message.body ?? {});
        } else if (message.event === 'continued') {
          this.setRunning(t);
        } else if (message.event === 'output') {
          this.onOutputEvent(t, message.body ?? {});
        }
      },
    };
  }

  private track(session: vscode.DebugSession): Tracked {
    let t = this.sessions.get(session.id);
    if (!t) {
      t = { session, state: 'running', frames: [], output: [], outputChars: 0 };
      this.sessions.set(session.id, t);
    }
    return t;
  }

  private ended(session: vscode.DebugSession): void {
    const t = this.sessions.get(session.id);
    if (!t) {
      return;
    }
    t.state = 'terminated';
    t.frames = [];
    t.reason = undefined;
    t.description = undefined;
    t.endedAt = Date.now();
    const ended = [...this.sessions.values()]
      .filter((s) => s.state === 'terminated')
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    for (const old of ended.slice(MAX_ENDED_SESSIONS)) {
      this.sessions.delete(old.session.id);
    }
    this.changed();
  }

  private setRunning(t: Tracked): void {
    if (t.state === 'running') {
      return;
    }
    t.state = 'running';
    t.frames = [];
    t.reason = undefined;
    t.description = undefined;
    this.changed();
  }

  private async onStopped(t: Tracked, body: Record<string, unknown>): Promise<void> {
    t.state = 'stopped';
    t.reason = typeof body.reason === 'string' ? body.reason : undefined;
    const description = body.description ?? body.text;
    t.description = typeof description === 'string' ? description : undefined;
    if (typeof body.threadId === 'number') {
      t.threadId = body.threadId;
    } else if (t.threadId === undefined) {
      t.threadId = await this.firstThread(t.session);
    }
    this.changed();
    t.frames = await this.stackTrace(t);
    this.changed();
  }

  private onOutputEvent(t: Tracked, body: Record<string, unknown>): void {
    const category = typeof body.category === 'string' ? body.category : 'console';
    if (category === 'telemetry' || typeof body.output !== 'string') {
      return;
    }
    const text = body.output.length > MAX_LINE_CHARS ? `${body.output.slice(0, MAX_LINE_CHARS)}… (truncated)\n` : body.output;
    const line: OutputLine = { sessionId: t.session.id, category, text };
    t.output.push(line);
    t.outputChars += text.length;
    while (t.output.length > MAX_OUTPUT_PER_SESSION || t.outputChars > MAX_OUTPUT_CHARS_PER_SESSION) {
      t.outputChars -= t.output.shift()!.text.length;
    }
    this.outputEmitter.fire(line);
  }

  private async firstThread(session: vscode.DebugSession): Promise<number | undefined> {
    try {
      const response = await session.customRequest('threads');
      return response?.threads?.[0]?.id;
    } catch {
      return undefined;
    }
  }

  private async stackTrace(t: Tracked): Promise<Frame[]> {
    if (t.threadId === undefined) {
      return [];
    }
    try {
      const response = await t.session.customRequest('stackTrace', { threadId: t.threadId, startFrame: 0, levels: 30 });
      return (response?.stackFrames ?? []).map(
        (f: { id: number; name: string; line: number; column: number; source?: { name?: string; path?: string } }) => ({
          id: toInt(f.id),
          name: String(f.name),
          path: f.source?.path,
          source: sourceLabel(f.source),
          line: toInt(f.line),
          column: toInt(f.column),
        }),
      );
    } catch {
      return [];
    }
  }

  private configs(): LaunchEntry[] {
    const entries: LaunchEntry[] = [];
    const folders = vscode.workspace.workspaceFolders ?? [];
    const singleFolder = folders.length === 1 && !vscode.workspace.workspaceFile;

    const add = (values: unknown, compound: boolean, folder: vscode.WorkspaceFolder | undefined) => {
      if (!Array.isArray(values)) {
        return;
      }
      for (const c of values) {
        if (!c || typeof c.name !== 'string' || c.presentation?.hidden) {
          continue;
        }
        entries.push({
          folder: folder?.uri.toString(),
          folderName: folder?.name ?? 'Workspace',
          name: c.name,
          type: compound ? undefined : c.type,
          request: compound ? undefined : c.request,
          compound,
        });
      }
    };

    for (const folder of folders) {
      const launch = vscode.workspace.getConfiguration('launch', folder.uri);
      const configs = launch.inspect('configurations');
      const compounds = launch.inspect('compounds');
      add(configs?.workspaceFolderValue ?? (singleFolder ? configs?.workspaceValue : undefined), false, folder);
      add(compounds?.workspaceFolderValue ?? (singleFolder ? compounds?.workspaceValue : undefined), true, folder);
    }
    if (vscode.workspace.workspaceFile) {
      const launch = vscode.workspace.getConfiguration('launch');
      add(launch.inspect('configurations')?.workspaceValue, false, undefined);
      add(launch.inspect('compounds')?.workspaceValue, true, undefined);
    }
    return entries;
  }

  private changed(): void {
    this.changeEmitter.fire();
  }
}

/** The newest lines, at most `maxLines` of them with at most `maxChars` characters of text in all. */
export function newestLines(lines: OutputLine[], maxLines: number, maxChars: number): OutputLine[] {
  let start = lines.length;
  let chars = 0;
  while (start > 0 && lines.length - start < maxLines && chars + lines[start - 1].text.length <= maxChars) {
    start--;
    chars += lines[start].text.length;
  }
  return start === 0 ? lines : lines.slice(start);
}

/** A short name for a frame's source: relative to its workspace folder, or the file name. Phones have little room. */
function sourceLabel(source: { name?: string; path?: string } | undefined): string | undefined {
  const file = source?.path;
  if (file && path.isAbsolute(file)) {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
    return folder ? path.relative(folder.uri.fsPath, file).split(path.sep).join('/') : path.basename(file);
  }
  return source?.name ?? file;
}

function toInt(v: unknown): number {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : 0;
}
