import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { DebugController, OutputLine } from './debug';
import { DiffGroup, ScmController } from './scm';
import { HttpError, errorMessage } from './server';

export interface WindowInfo {
  name: string;
  folders: string[];
}

export type WindowSnapshot = {
  debug: ReturnType<DebugController['snapshot']>;
  scm: ReturnType<ScmController['snapshot']>;
};

/** Methods that only read state; they are not logged. */
const QUIET_METHODS = new Set(['scm.diff', 'scm.branches', 'debug.scopes', 'debug.variables']);

/** The Run & Debug and Source Control state of this VS Code window, and the actions on it. */
export class LocalWindow implements vscode.Disposable {
  /** New on every window (re)load. */
  readonly id = crypto.randomUUID();
  readonly onDidChange: vscode.Event<void>;
  readonly onOutput: vscode.Event<OutputLine>;

  private readonly debug = new DebugController();
  private readonly scm = new ScmController();
  private readonly handlers: Record<string, (p: Record<string, unknown>) => unknown>;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly log: vscode.LogOutputChannel) {
    const changed = new vscode.EventEmitter<void>();
    this.onDidChange = changed.event;
    this.onOutput = this.debug.onOutput;
    this.disposables.push(
      this.debug,
      this.scm,
      changed,
      this.debug.onDidChange(() => changed.fire()),
      this.scm.onDidChange(() => changed.fire()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()),
    );
    void this.scm.init();

    const debug = this.debug;
    const scm = this.scm;
    this.handlers = {
      'debug.start': (p) => debug.start(str(p.folder) || undefined, str(p.name), p.noDebug === true),
      'debug.action': (p) => debug.action(str(p.sessionId), str(p.action)),
      'debug.evaluate': (p) =>
        debug.evaluate(str(p.sessionId), str(p.expression), typeof p.frameId === 'number' ? p.frameId : undefined),
      'debug.scopes': (p) => debug.scopes(str(p.sessionId), Number(p.frameId)),
      'debug.variables': (p) => debug.variables(str(p.sessionId), Number(p.ref)),
      'debug.clearEnded': () => debug.clearEnded(),
      'scm.stage': (p) => scm.stage(str(p.root), strings(p.paths)),
      'scm.unstage': (p) => scm.unstage(str(p.root), strings(p.paths)),
      'scm.discard': (p) => scm.discard(str(p.root), strings(p.paths)),
      'scm.commit': (p) => scm.commit(str(p.root), str(p.message), p.stageAll === true),
      'scm.setMessage': (p) => scm.setMessage(str(p.root), str(p.message)),
      'scm.fetch': (p) => scm.fetch(str(p.root)),
      'scm.pull': (p) => scm.pull(str(p.root)),
      'scm.push': (p) => scm.push(str(p.root)),
      'scm.branches': (p) => scm.branches(str(p.root)),
      'scm.checkout': (p) => scm.checkout(str(p.root), str(p.ref)),
      'scm.createBranch': (p) => scm.createBranch(str(p.root), str(p.name)),
      'scm.diff': (p) => scm.diff(str(p.root), str(p.path), str(p.group) as DiffGroup),
    };
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }

  info(): WindowInfo {
    return {
      name: vscode.workspace.name ?? 'Untitled window',
      folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    };
  }

  snapshot(): WindowSnapshot {
    return { debug: this.debug.snapshot(), scm: this.scm.snapshot() };
  }

  outputBacklog(): OutputLine[] {
    return this.debug.outputBacklog();
  }

  async call(method: string, params: Record<string, unknown>, remote: string): Promise<unknown> {
    const handler = this.handlers[method];
    if (!handler) {
      throw new HttpError(404, `Unknown method: ${method}`);
    }
    if (!QUIET_METHODS.has(method)) {
      this.log.info(`${remote} ${method}`);
    }
    try {
      return await handler(params);
    } catch (err) {
      this.log.warn(`${remote} ${method} failed: ${errorMessage(err)}`);
      throw err;
    }
  }
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
