import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Hub } from './hub';
import { LocalWindow } from './local';
import { PanelMessage, PanelProvider, PanelState } from './panel';
import { Peer } from './peer';
import { APP_ID, errorMessage, requestJson } from './server';

const TOKEN_KEY = 'remoteControl.token';
/** How often a window without a role checks for a hub to join. */
const PROBE_INTERVAL_MS = 3000;

type Role = 'off' | 'hub' | 'peer';

function settings() {
  const config = vscode.workspace.getConfiguration('remoteControl');
  return {
    host: config.get<string>('host', '0.0.0.0'),
    port: config.get<number>('port', 7878),
    autoStart: config.get<boolean>('autoStart', false),
    joinRunningServer: config.get<boolean>('joinRunningServer', true),
  };
}

/** Address other windows on this machine use to reach the hub. */
function hubHost(host: string): string {
  return host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('Remote Control', { log: true });
  const local = new LocalWindow(log);
  context.subscriptions.push(log, local);

  // A fixed token from the environment (for scripted or headless use) takes precedence over the stored one.
  const envToken = process.env.VSCODE_REMOTE_CONTROL_TOKEN?.trim();
  let token = envToken || (await context.secrets.get(TOKEN_KEY));
  if (!token) {
    token = newToken();
    await context.secrets.store(TOKEN_KEY, token);
  }
  const getToken = () => token!;

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -100);
  context.subscriptions.push(status);
  status.show();

  let role: Role = 'off';
  let hub: Hub | undefined;
  let peer: Peer | undefined;
  /** This window makes sure a server runs (it started it, or autoStart is on, or it took over). */
  let wantRunning = settings().autoStart;
  /** Set when a port problem was already reported, so the probe loop does not repeat it. */
  let reportedPortConflict = false;
  /** Last start problem, shown in the panel until the server runs. */
  let lastError: string | undefined;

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
      status.text = `$(broadcast) Remote :${port}${clients ? ` (${clients})` : ''}`;
      status.tooltip = `Remote Control server runs in this window: ${clients} client(s), ${windows} VS Code window(s).`;
    } else if (role === 'peer') {
      status.text = '$(broadcast) Remote';
      status.tooltip = `This window is available through the Remote Control server on port ${port}, which runs in another VS Code window.`;
    } else {
      status.text = '$(circle-slash) Remote';
      status.tooltip = 'Remote Control is stopped.';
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
        await vscode.env.clipboard.writeText(message.url);
        void vscode.window.showInformationMessage('Remote Control URL copied. It contains the access token: keep it private.');
        break;
      case 'open':
        await vscode.env.openExternal(vscode.Uri.parse(message.url, true));
        break;
      case 'regenerate': {
        const choice = await vscode.window.showWarningMessage(
          'Regenerate the access token? Connected devices are disconnected and need the new URL or QR code.',
          { modal: true },
          'Regenerate',
        );
        if (choice === 'Regenerate') {
          await regenerateToken();
        }
        break;
      }
      case 'settings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'remoteControl.');
        break;
      case 'log':
        log.show();
        break;
      case 'autoStart':
        await vscode.workspace
          .getConfiguration('remoteControl')
          .update('autoStart', message.value, vscode.ConfigurationTarget.Global);
        break;
    }
  }

  async function regenerateToken(): Promise<void> {
    // Every window picks up the new token through the secret storage change event.
    token = newToken();
    await context.secrets.store(TOKEN_KEY, token);
    hub?.dropClients();
    log.info('Access token regenerated; connected clients were disconnected');
    updateStatus();
  }

  async function probe(): Promise<'hub' | 'none' | 'other'> {
    const { host, port } = settings();
    try {
      const hello = (await requestJson(hubHost(host), port, '/api/hello', '', undefined, 1500)) as {
        app?: string;
        role?: string;
      } | null;
      return hello?.app === APP_ID && hello.role === 'hub' ? 'hub' : 'other';
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'none' : 'other';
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
      reportPortConflict();
      return;
    }
    await becomeHub();
  }

  function reportPortConflict(): void {
    wantRunning = false;
    lastError = `Port ${settings().port} is used by another program. Change the remoteControl.port setting.`;
    if (!reportedPortConflict) {
      reportedPortConflict = true;
      void vscode.window.showErrorMessage(`Remote Control: ${lastError}`);
    }
    updateStatus();
  }

  async function becomeHub(): Promise<void> {
    const { host, port } = settings();
    const candidate = new Hub(local, getToken, path.join(context.extensionPath, 'media'), log, {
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
      void vscode.window.showErrorMessage(`Remote Control: ${lastError}`);
      updateStatus();
      return;
    }
    hub = candidate;
    role = 'hub';
    reportedPortConflict = false;
    lastError = undefined;
    log.info(`Server running on ${host}:${port}`);
    updateStatus();
  }

  async function becomePeer(): Promise<void> {
    const { host, port } = settings();
    const candidate: Peer = new Peer(local, getToken, hubHost(host), port, {
      onLost: () => void run(() => peerLost(candidate)),
      onStopRequested: () => void run(() => peerStopped(candidate)),
      onStatus: updateStatus,
    });
    try {
      await candidate.start();
    } catch (err) {
      await candidate.stop(false);
      log.warn(`Could not join the server in another window: ${errorMessage(err)}`);
      return;
    }
    peer = candidate;
    role = 'peer';
    lastError = undefined;
    log.info(`Joined the server on port ${port} that runs in another VS Code window`);
    updateStatus();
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
      reportedPortConflict = false;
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
    const items: vscode.QuickPickItem[] = connectionUrls().map((url) => ({
      label: url.replace(/#token=.*/, ''),
      description: 'copy URL with token',
      detail: url,
    }));
    items.push({ label: '$(circle-slash) Stop server (all windows)', detail: undefined });
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Remote Control: open one of these URLs on your other device',
      placeHolder: 'Select a URL to copy it (it includes the access token)',
    });
    if (!picked) {
      return;
    }
    if (!picked.detail) {
      await run(stopAll);
      return;
    }
    await vscode.env.clipboard.writeText(picked.detail);
    void vscode.window.showInformationMessage('Remote Control URL copied. It contains the access token: keep it private.');
  }

  const probeTimer = setInterval(() => void run(tick), PROBE_INTERVAL_MS);

  context.subscriptions.push(
    { dispose: () => clearInterval(probeTimer) },
    // Closing this window: a hub leaves its port to the other windows, a peer says goodbye.
    { dispose: () => void leave(false) },
    vscode.commands.registerCommand('remoteControl.start', async () => {
      if (await start()) {
        await showUrl();
      }
    }),
    vscode.commands.registerCommand('remoteControl.stop', () => run(stopAll)),
    vscode.commands.registerCommand('remoteControl.showUrl', showUrl),
    vscode.commands.registerCommand('remoteControl.regenerateToken', async () => {
      await regenerateToken();
      if (role !== 'off') {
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
      if (e.affectsConfiguration('remoteControl')) {
        updateStatus();
      }
      if (e.affectsConfiguration('remoteControl.host') || e.affectsConfiguration('remoteControl.port')) {
        void run(async () => {
          const wasRunning = wantRunning || role === 'hub';
          await leave(true);
          wantRunning = wasRunning;
          reportedPortConflict = false;
          await tick();
        });
      }
    }),
  );

  updateStatus();
  await run(tick);
}

export function deactivate(): void {
  // Disposables registered in activate() stop the server or leave the hub.
}

function newToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}
