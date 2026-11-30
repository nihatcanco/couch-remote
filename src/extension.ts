import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Hub } from './hub';
import { LocalWindow } from './local';
import { PanelMessage, PanelProvider, PanelState } from './panel';
import { Peer } from './peer';
import { APP_ID, Endpoint, HttpError, errorMessage, getPublic } from './server';

const TOKEN_KEY = 'couchRemote.token';
/** How often a window without a role checks for a hub to join. */
const PROBE_INTERVAL_MS = 3000;
/** Errors that mean nothing listens on the hub's address, so this window may start a server there. */
const NOTHING_LISTENING = new Set(['ECONNREFUSED', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EHOSTUNREACH']);

type Role = 'off' | 'hub' | 'peer';

function settings() {
  const config = vscode.workspace.getConfiguration('couchRemote');
  return {
    host: config.get<string>('host', '0.0.0.0'),
    port: config.get<number>('port', 7878),
    autoStart: config.get<boolean>('autoStart', false),
    joinRunningServer: config.get<boolean>('joinRunningServer', true),
  };
}

/** Address other windows on this machine use to reach the hub. */
function hubEndpoint(): Endpoint {
  const { host, port } = settings();
  return { host: host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host, port };
}

/** Leaves the server role when the window closes; set while the extension is active. */
let shutdown: (() => Promise<unknown>) | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('Couch Remote', { log: true });
  const local = new LocalWindow(log);
  context.subscriptions.push(log, local);

  // A fixed token from the environment (for scripted or headless use) takes precedence over the stored one.
  const envToken = process.env.COUCH_REMOTE_TOKEN?.trim();
  let token = envToken || (await context.secrets.get(TOKEN_KEY));
  if (!token) {
    token = newToken();
    await context.secrets.store(TOKEN_KEY, token);
  }
  const getToken = () => token!;

  const status = vscode.window.createStatusBarItem('couchRemote.status', vscode.StatusBarAlignment.Left, -100);
  status.name = 'Couch Remote';
  context.subscriptions.push(status);
  status.show();

  let role: Role = 'off';
  let hub: Hub | undefined;
  let peer: Peer | undefined;
  /** This window makes sure a server runs (it started it, or autoStart is on, or it took over). */
  let wantRunning = settings().autoStart;
  /** Set when a start problem was already reported, so the probe loop does not repeat it. */
  let reportedStartProblem = false;
  /** Last start problem, shown in the panel until the server runs. */
  let lastError: string | undefined;
  /** Last reason a join failed, so the probe loop logs each reason once. */
  let lastJoinProblem: string | undefined;

  const panel = new PanelProvider(context.extensionUri, panelState, (message) => void onPanelMessage(message));
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(PanelProvider.viewId, panel));

  // Role changes run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const run = <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    const next = queue.then(fn).catch((err) => {
      log.error(errorMessage(err));
      return undefined;
    });
    queue = next;
    return next;
  };

  function updateStatus(): void {
    panel.refresh();
    const { port } = settings();
    status.command = `${PanelProvider.viewId}.focus`;
    if (role === 'hub' && hub) {
      const clients = hub.clientCount;
      const windows = hub.windowCount;
      status.text = `$(broadcast) Couch Remote${clients ? ` (${clients})` : ''}`;
      status.tooltip = `Couch Remote server runs in this window on port ${port}: ${clients} device(s) connected, ${windows} VS Code window(s).`;
    } else if (role === 'peer') {
      status.text = '$(broadcast) Couch Remote';
      status.tooltip = `This window is available through the Couch Remote server on port ${port}, which runs in another VS Code window.`;
    } else {
      status.text = '$(circle-slash) Couch Remote';
      status.tooltip = 'Couch Remote is stopped.';
    }
  }

  function panelState(): PanelState {
    const { port, autoStart } = settings();
    const windows = hub ? hub.status().windows : peer?.hubStatus?.windows ?? [];
    return {
      role,
      port,
      urls: connectionUrls().map((url) => ({ label: url.replace(/^http:\/\/|#token=.*$/g, ''), url })),
      clients: hub ? hub.clientCount : peer?.hubStatus?.clients,
      windows: windows.map((w) => ({ name: w.name, self: w.id === local.id })),
      error: role === 'off' ? lastError : undefined,
      autoStart,
    };
  }

  async function onPanelMessage(message: PanelMessage): Promise<void> {
    switch (message.type) {
      case 'start':
        await start();
        break;
      case 'stop':
        await run(stopAll);
        break;
      case 'copy':
        // Only the URLs of this server, never something else the view sends.
        if (connectionUrls().includes(message.url)) {
          await vscode.env.clipboard.writeText(message.url);
          void vscode.window.showInformationMessage('Couch Remote URL copied. It contains the access token: keep it private.');
        }
        break;
      case 'open':
        if (connectionUrls().includes(message.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(message.url, true));
        }
        break;
      case 'regenerate':
        await confirmAndRegenerateToken();
        break;
      case 'settings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'couchRemote.');
        break;
      case 'log':
        log.show();
        break;
      case 'autoStart':
        await vscode.workspace
          .getConfiguration('couchRemote')
          .update('autoStart', message.value === true, vscode.ConfigurationTarget.Global);
        break;
    }
  }

  async function confirmAndRegenerateToken(): Promise<boolean> {
    if (envToken) {
      void vscode.window.showWarningMessage(
        'The access token comes from the COUCH_REMOTE_TOKEN environment variable. Change the variable to change the token.',
      );
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      'Regenerate the access token? Connected devices are disconnected and need the new URL or QR code.',
      { modal: true },
      'Regenerate',
    );
    if (choice !== 'Regenerate') {
      return false;
    }
    // Every window picks up the new token through the secret storage change event.
    token = newToken();
    await context.secrets.store(TOKEN_KEY, token);
    hub?.dropClients();
    log.info('Access token regenerated; connected clients were disconnected');
    updateStatus();
    return true;
  }

  async function probe(): Promise<'hub' | 'none' | 'other'> {
    try {
      const hello = (await getPublic(hubEndpoint(), '/api/hello', 1500)) as { app?: string; role?: string } | null;
      return hello?.app === APP_ID && hello.role === 'hub' ? 'hub' : 'other';
    } catch (err) {
      return NOTHING_LISTENING.has((err as NodeJS.ErrnoException).code ?? '') ? 'none' : 'other';
    }
  }

  /** Joins a running hub, or becomes the hub when this window wants a server and none runs. */
  async function tick(): Promise<void> {
    if (role !== 'off') {
      return;
    }
    if (!wantRunning && !settings().joinRunningServer) {
      return;
    }
    const found = await probe();
    if (found === 'hub') {
      await becomePeer();
      return;
    }
    if (!wantRunning) {
      return;
    }
    if (found === 'other') {
      reportStartProblem(`Port ${settings().port} is used by another program. Change the couchRemote.port setting.`);
      return;
    }
    await becomeHub();
  }

  function reportStartProblem(message: string): void {
    wantRunning = false;
    lastError = message;
    if (!reportedStartProblem) {
      reportedStartProblem = true;
      void vscode.window.showErrorMessage(`Couch Remote: ${lastError}`);
    }
    updateStatus();
  }

  async function becomeHub(): Promise<void> {
    const { host, port } = settings();
    const candidate = new Hub(local, getToken, path.join(context.extensionPath, 'media', 'web'), log, {
      onClientsChanged: updateStatus,
      onWindowsChanged: updateStatus,
      onStopRequested: () => void run(stopAll),
    });
    try {
      await candidate.start(host, port);
    } catch (err) {
      await candidate.stop(false);
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        // Another window was faster. The next probe joins it.
        return;
      }
      wantRunning = false;
      lastError = `Could not start: ${errorMessage(err)}`;
      void vscode.window.showErrorMessage(`Couch Remote: ${lastError}`);
      updateStatus();
      return;
    }
    hub = candidate;
    role = 'hub';
    reportedStartProblem = false;
    lastError = undefined;
    log.info(`Server running on ${host}:${port}`);
    updateStatus();
  }

  async function becomePeer(): Promise<void> {
    const { port } = settings();
    const candidate: Peer = new Peer(local, getToken, hubEndpoint(), {
      onLost: () => void run(() => peerLost(candidate)),
      onRejected: (reason) => void run(() => peerRejected(candidate, reason)),
      onStopRequested: () => void run(() => peerStopped(candidate)),
      onStatus: updateStatus,
    });
    try {
      await candidate.start();
    } catch (err) {
      await candidate.stop(false);
      if (err instanceof HttpError && err.status === 401) {
        // The server does not know this window's token: it is another VS Code application, or another user's.
        const problem = `Port ${port} is used by a Couch Remote server with a different access token, for example in another VS Code application. Stop that server or change the couchRemote.port setting.`;
        if (wantRunning) {
          reportStartProblem(problem);
        }
        logJoinProblem(problem);
      } else {
        logJoinProblem(`Could not join the server in another window: ${errorMessage(err)}`);
      }
      return;
    }
    peer = candidate;
    role = 'peer';
    lastError = undefined;
    lastJoinProblem = undefined;
    log.info(`Joined the server on port ${port} that runs in another VS Code window`);
    updateStatus();
  }

  function logJoinProblem(problem: string): void {
    if (problem !== lastJoinProblem) {
      lastJoinProblem = problem;
      log.warn(problem);
    }
  }

  /** The hub window went away without stopping the server: try to take over its port. */
  async function peerLost(lost: Peer): Promise<void> {
    if (peer !== lost) {
      return;
    }
    await lost.stop(false);
    peer = undefined;
    role = 'off';
    wantRunning = true;
    log.info('The server window went away; taking over if no other window does');
    updateStatus();
    // Spread the windows out so that one of them clearly wins the port.
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 1000));
    await tick();
  }

  /** The hub runs but turned an update down. The probe loop joins it again. */
  async function peerRejected(rejected: Peer, reason: string): Promise<void> {
    if (peer !== rejected) {
      return;
    }
    await rejected.stop(false);
    peer = undefined;
    role = 'off';
    log.warn(`The server in another window turned down an update (${reason}); joining again`);
    updateStatus();
  }

  async function peerStopped(stopped: Peer): Promise<void> {
    if (peer !== stopped) {
      return;
    }
    await stopped.stop(false);
    peer = undefined;
    role = 'off';
    wantRunning = false;
    log.info('Server stopped from another window');
    updateStatus();
  }

  /** Stops the server for every window. */
  async function stopAll(): Promise<void> {
    wantRunning = false;
    if (hub) {
      await hub.stop(true);
      hub = undefined;
      role = 'off';
      log.info('Server stopped');
    } else if (peer) {
      // The hub stops and then tells every window, this one included.
      await peer.requestStopAll().catch((err) => log.warn(`Could not reach the server: ${errorMessage(err)}`));
    }
    updateStatus();
  }

  /** Leaves the current role. A hub hands over to the other windows only if `notifyPeers` is false. */
  async function leave(notifyPeers: boolean): Promise<void> {
    if (hub) {
      await hub.stop(notifyPeers);
      hub = undefined;
    }
    if (peer) {
      await peer.stop(true);
      peer = undefined;
    }
    role = 'off';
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

  async function start(): Promise<boolean> {
    await run(async () => {
      wantRunning = true;
      reportedStartProblem = false;
      await tick();
      if (role === 'off' && wantRunning) {
        // Lost the race for the port to another window: join it.
        await tick();
      }
    });
    return role !== 'off';
  }

  async function showUrl(): Promise<void> {
    if (role === 'off' && !(await start())) {
      return;
    }
    // The token stays off the screen (think of screen sharing): it is only copied.
    const items: (vscode.QuickPickItem & { action: 'copy' | 'qr' | 'stop'; url?: string })[] = connectionUrls().map(
      (url) => ({ label: url.replace(/#token=.*/, ''), description: 'copy the URL with the access token', action: 'copy', url }),
    );
    items.push(
      { label: '$(device-mobile) Show QR code', description: 'in the Couch Remote view', action: 'qr' },
      { label: '$(circle-slash) Stop server (all windows)', action: 'stop' },
    );
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Couch Remote: open one of these addresses on your other device',
      placeHolder: 'Select an address to copy its URL. The URL includes the access token.',
    });
    if (picked?.action === 'stop') {
      await run(stopAll);
    } else if (picked?.action === 'qr') {
      await vscode.commands.executeCommand(`${PanelProvider.viewId}.focus`);
    } else if (picked?.url) {
      await vscode.env.clipboard.writeText(picked.url);
      void vscode.window.showInformationMessage('Couch Remote URL copied. It contains the access token: keep it private.');
    }
  }

  const probeTimer = setInterval(() => void run(tick), PROBE_INTERVAL_MS);
  // Closing this window: a hub leaves its port to the other windows, a peer says goodbye.
  shutdown = () => {
    clearInterval(probeTimer);
    return run(() => leave(false));
  };

  context.subscriptions.push(
    { dispose: () => clearInterval(probeTimer) },
    vscode.commands.registerCommand('couchRemote.start', async () => {
      if (await start()) {
        await showUrl();
      }
    }),
    vscode.commands.registerCommand('couchRemote.stop', () => run(stopAll)),
    vscode.commands.registerCommand('couchRemote.showUrl', showUrl),
    vscode.commands.registerCommand('couchRemote.regenerateToken', async () => {
      if ((await confirmAndRegenerateToken()) && role !== 'off') {
        await showUrl();
      }
    }),
    context.secrets.onDidChange(async (e) => {
      if (e.key !== TOKEN_KEY || envToken) {
        return;
      }
      const stored = await context.secrets.get(TOKEN_KEY);
      if (stored && stored !== token) {
        token = stored;
        hub?.dropClients();
        updateStatus();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('couchRemote')) {
        updateStatus();
      }
      if (e.affectsConfiguration('couchRemote.host') || e.affectsConfiguration('couchRemote.port')) {
        void run(async () => {
          const wasRunning = wantRunning || role === 'hub';
          await leave(true);
          wantRunning = wasRunning;
          reportedStartProblem = false;
          await tick();
        });
      }
    }),
  );

  updateStatus();
  await run(tick);
}

export function deactivate(): Promise<unknown> | undefined {
  const leave = shutdown;
  shutdown = undefined;
  return leave?.();
}

function newToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}
