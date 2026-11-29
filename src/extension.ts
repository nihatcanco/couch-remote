import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { DebugController, OutputLine } from './debug';
import { DiffGroup, ScmController } from './scm';
import { RemoteServer, errorMessage } from './server';

const TOKEN_KEY = 'remoteControl.token';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('Remote Control', { log: true });
  const debug = new DebugController();
  const scm = new ScmController();
  context.subscriptions.push(log, debug, scm);
  void scm.init();

  // A fixed token from the environment (for scripted or headless use) takes precedence over the stored one.
  const envToken = process.env.VSCODE_REMOTE_CONTROL_TOKEN?.trim();
  let token = envToken || (await context.secrets.get(TOKEN_KEY));
  if (!token) {
    token = newToken();
    await context.secrets.store(TOKEN_KEY, token);
  }

  const settings = () => {
    const config = vscode.workspace.getConfiguration('remoteControl');
    return {
      host: config.get<string>('host', '0.0.0.0'),
      port: config.get<number>('port', 7878),
      autoStart: config.get<boolean>('autoStart', false),
    };
  };

  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const handlers: Record<string, (p: Record<string, unknown>) => unknown> = {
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

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -100);
  context.subscriptions.push(status);
  status.show();

  const server = new RemoteServer({
    mediaDir: path.join(context.extensionPath, 'media'),
    getToken: () => token!,
    snapshot: () => ({ debug: debug.snapshot(), scm: scm.snapshot() }),
    onConnect: (send) => send('output-backlog', debug.outputBacklog()),
    onClientsChanged: () => updateStatus(),
    rpc: async (method, params, remote) => {
      const handler = handlers[method];
      if (!handler) {
        throw new Error(`Unknown method: ${method}`);
      }
      if (!method.endsWith('.diff') && !method.endsWith('.scopes') && !method.endsWith('.variables')) {
        log.info(`${remote} ${method}`);
      }
      try {
        return await handler(params);
      } catch (err) {
        log.warn(`${remote} ${method} failed: ${errorMessage(err)}`);
        throw err;
      }
    },
  });

  // Coalesce bursts of state changes into one push.
  let stateTimer: NodeJS.Timeout | undefined;
  const scheduleState = () => {
    if (!stateTimer) {
      stateTimer = setTimeout(() => {
        stateTimer = undefined;
        server.broadcast('state', { debug: debug.snapshot(), scm: scm.snapshot() });
      }, 150);
    }
  };
  let pendingOutput: OutputLine[] = [];
  let outputTimer: NodeJS.Timeout | undefined;
  context.subscriptions.push(
    debug.onDidChange(scheduleState),
    scm.onDidChange(scheduleState),
    debug.onOutput((line) => {
      pendingOutput.push(line);
      if (!outputTimer) {
        outputTimer = setTimeout(() => {
          outputTimer = undefined;
          server.broadcast('output', pendingOutput);
          pendingOutput = [];
        }, 100);
      }
    }),
    { dispose: () => void server.close() },
  );

  function updateStatus(): void {
    if (server.running) {
      const clients = server.clientCount;
      status.text = `$(broadcast) Remote :${settings().port}${clients ? ` (${clients})` : ''}`;
      status.tooltip = `Remote Control running, ${clients} client(s) connected. Click for connection URL.`;
      status.command = 'remoteControl.showUrl';
    } else {
      status.text = '$(circle-slash) Remote';
      status.tooltip = 'Remote Control is stopped. Click to start.';
      status.command = 'remoteControl.start';
    }
  }

  async function start(): Promise<boolean> {
    if (server.running) {
      return true;
    }
    const { host, port } = settings();
    try {
      await server.listen(host, port);
      log.info(`Listening on ${host}:${port}`);
      updateStatus();
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const detail =
        code === 'EADDRINUSE'
          ? `Port ${port} is in use (another VS Code window may already run Remote Control). Change remoteControl.port.`
          : errorMessage(err);
      void vscode.window.showErrorMessage(`Remote Control: could not start. ${detail}`);
      updateStatus();
      return false;
    }
  }

  async function stop(): Promise<void> {
    await server.close();
    log.info('Stopped');
    updateStatus();
  }

  function connectionUrls(): string[] {
    const { host, port } = settings();
    const hosts: string[] = [];
    if (host === '0.0.0.0' || host === '::') {
      for (const addrs of Object.values(os.networkInterfaces())) {
        for (const a of addrs ?? []) {
          if (a.family === 'IPv4' && !a.internal) {
            hosts.push(a.address);
          }
        }
      }
      hosts.push('localhost');
    } else {
      hosts.push(host === '127.0.0.1' ? 'localhost' : host);
    }
    return hosts.map((h) => `http://${h}:${port}/#token=${token}`);
  }

  async function showUrl(): Promise<void> {
    if (!server.running && !(await start())) {
      return;
    }
    const items: vscode.QuickPickItem[] = connectionUrls().map((url) => ({
      label: url.replace(/#token=.*/, ''),
      description: 'copy URL with token',
      detail: url,
    }));
    items.push({ label: '$(circle-slash) Stop server', description: '', detail: undefined });
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Remote Control: open one of these URLs on your other device',
      placeHolder: 'Select a URL to copy it (it includes the access token)',
    });
    if (!picked) {
      return;
    }
    if (!picked.detail) {
      await stop();
      return;
    }
    await vscode.env.clipboard.writeText(picked.detail);
    void vscode.window.showInformationMessage('Remote Control URL copied. It contains the access token: keep it private.');
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('remoteControl.start', async () => {
      if (await start()) {
        await showUrl();
      }
    }),
    vscode.commands.registerCommand('remoteControl.stop', stop),
    vscode.commands.registerCommand('remoteControl.showUrl', showUrl),
    vscode.commands.registerCommand('remoteControl.regenerateToken', async () => {
      token = newToken();
      await context.secrets.store(TOKEN_KEY, token);
      server.dropClients();
      log.info('Access token regenerated; existing clients disconnected');
      if (server.running) {
        await showUrl();
      }
    }),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if ((e.affectsConfiguration('remoteControl.host') || e.affectsConfiguration('remoteControl.port')) && server.running) {
        await stop();
        await start();
      }
    }),
  );

  updateStatus();
  if (settings().autoStart) {
    await start();
  }
}

export function deactivate(): void {
  // Disposables registered in activate() close the server.
}

function newToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}
