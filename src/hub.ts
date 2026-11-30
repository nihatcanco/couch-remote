import * as vscode from 'vscode';
import { OutputLine, newestLines } from './debug';
import { LocalWindow, WindowInfo, WindowSnapshot, obj, str } from './local';
import { APP_ID, HttpError, HttpServer, RequestContext, callWindow } from './server';

/** A peer that sent nothing for this long is treated as gone. */
const PEER_TIMEOUT_MS = 10_000;
const MAX_PEER_OUTPUT = 3000;
const MAX_PEER_OUTPUT_CHARS = 2_000_000;
/** Pull, push and starting a debug session can take a while. */
const FORWARD_TIMEOUT_MS = 120_000;

type WindowOutputLine = OutputLine & { windowId: string };

interface PeerEntry {
  id: string;
  info: WindowInfo;
  port: number;
  lastSeen: number;
  snapshot?: WindowSnapshot;
  output: OutputLine[];
}

export interface HubStatus {
  clients: number;
  windows: { id: string; name: string }[];
}

export interface HubHooks {
  onClientsChanged(): void;
  onWindowsChanged(): void;
  /** A peer window asked to stop the server for all windows. */
  onStopRequested(): void;
}

/**
 * The window that owns the public port. It serves the web UI, combines the state
 * of every VS Code window and forwards actions to the window they target.
 */
export class Hub {
  private readonly server: HttpServer;
  private readonly peers = new Map<string, PeerEntry>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private sweepTimer?: NodeJS.Timeout;
  private stateTimer?: NodeJS.Timeout;
  private outputTimer?: NodeJS.Timeout;
  private pendingOutput: WindowOutputLine[] = [];

  constructor(
    private readonly local: LocalWindow,
    getToken: () => string,
    webRoot: string,
    private readonly log: vscode.LogOutputChannel,
    private readonly hooks: HubHooks,
  ) {
    this.server = new HttpServer({
      getToken,
      webRoot,
      publicRoutes: {
        'GET /api/hello': () => ({ app: APP_ID, role: 'hub' }),
      },
      routes: {
        'GET /api/state': () => this.state(),
        'POST /api/rpc': (ctx) => this.rpc(ctx),
      },
      // Only other VS Code windows can call these: their requests are sealed with the token.
      windowRoutes: {
        'POST /api/peer/update': (ctx) => this.peerUpdate(requireLocal(ctx)),
        'POST /api/peer/leave': (ctx) => this.peerLeave(requireLocal(ctx)),
        'POST /api/peer/stopAll': (ctx) => {
          requireLocal(ctx);
          setImmediate(() => this.hooks.onStopRequested());
          return { ok: true };
        },
      },
      onEventStream: (send) => {
        send('state', this.state());
        send('output-backlog', this.backlog());
      },
      onClientsChanged: () => this.hooks.onClientsChanged(),
    });
  }

  get clientCount(): number {
    return this.server.clientCount;
  }

  get windowCount(): number {
    return this.peers.size + 1;
  }

  /** What the panels of all windows show: connected clients and windows. */
  status(): HubStatus {
    const windows = [
      { id: this.local.id, name: this.local.info().name },
      ...[...this.peers.values()].map((p) => ({ id: p.id, name: p.info.name })),
    ];
    windows.sort((a, b) => a.name.localeCompare(b.name));
    return { clients: this.server.clientCount, windows };
  }

  /** Resolves with the port actually bound. */
  async start(host: string, port: number): Promise<number> {
    const bound = await this.server.listen(host, port);
    this.subscriptions.push(
      this.local.onDidChange(() => this.scheduleState()),
      this.local.onOutput((line) => this.queueOutput([{ ...line, windowId: this.local.id }])),
    );
    this.sweepTimer = setInterval(() => this.sweep(), 2000);
    return bound;
  }

  /** Stops the server. With `notifyPeers`, the other windows are told to stop too instead of taking over. */
  async stop(notifyPeers: boolean): Promise<void> {
    clearInterval(this.sweepTimer);
    clearTimeout(this.stateTimer);
    clearTimeout(this.outputTimer);
    vscode.Disposable.from(...this.subscriptions).dispose();
    this.subscriptions.length = 0;
    if (notifyPeers) {
      // Tells the web pages not to reconnect: the token should not go to whatever uses the port next.
      this.server.broadcast('stopped', {});
      await Promise.allSettled(
        [...this.peers.values()].map((p) => callWindow(peerEndpoint(p), '/api/control/stop', this.server.link, {}, 2000)),
      );
    }
    this.peers.clear();
    await this.server.close();
  }

  dropClients(): void {
    this.server.dropClients();
  }

  private state() {
    const windows = [
      { id: this.local.id, ...this.local.info(), ...this.local.snapshot() },
      ...[...this.peers.values()]
        .filter((p) => p.snapshot)
        .map((p) => ({ id: p.id, ...p.info, ...p.snapshot! })),
    ];
    windows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { windows };
  }

  private backlog(): WindowOutputLine[] {
    const lines: WindowOutputLine[] = this.local.outputBacklog().map((l) => ({ ...l, windowId: this.local.id }));
    for (const peer of this.peers.values()) {
      lines.push(...peer.output.map((l) => ({ ...l, windowId: peer.id })));
    }
    return lines;
  }

  private async rpc({ body, remote }: RequestContext): Promise<unknown> {
    const windowId = str(body.window) || this.local.id;
    const method = str(body.method);
    const params = obj(body.params);
    if (windowId === this.local.id) {
      return this.local.call(method, params, remote);
    }
    const peer = this.peers.get(windowId);
    if (!peer) {
      throw new HttpError(404, 'That VS Code window is no longer connected');
    }
    return callWindow(peerEndpoint(peer), '/api/rpc', this.server.link, { method, params, remote }, FORWARD_TIMEOUT_MS);
  }

  private peerUpdate(body: Record<string, unknown>) {
    const id = str(body.id);
    const port = Number(body.port);
    if (!id || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new HttpError(400, 'Invalid peer update');
    }
    const info: WindowInfo = {
      name: str(body.name) || 'Untitled window',
      folders: Array.isArray(body.folders) ? body.folders.filter((f): f is string => typeof f === 'string') : [],
    };
    const state = body.state && typeof body.state === 'object' ? (body.state as WindowSnapshot) : undefined;
    let peer = this.peers.get(id);
    let changed = false;
    if (!peer) {
      if (!state) {
        // We do not know this window (for example after a hub takeover): ask for everything.
        return { needFull: true };
      }
      peer = { id, info, port, lastSeen: Date.now(), output: [] };
      this.peers.set(id, peer);
      this.log.info(`Window joined: ${info.name}`);
      this.hooks.onWindowsChanged();
      changed = true;
    }
    peer.lastSeen = Date.now();
    peer.port = port;
    if (peer.info.name !== info.name || peer.info.folders.join('\n') !== info.folders.join('\n')) {
      peer.info = info;
      changed = true;
    }
    if (state) {
      peer.snapshot = state;
      changed = true;
    }
    if (Array.isArray(body.backlog)) {
      peer.output = newestLines(outputLines(body.backlog), MAX_PEER_OUTPUT, MAX_PEER_OUTPUT_CHARS);
    }
    if (Array.isArray(body.output) && body.output.length) {
      const lines = outputLines(body.output);
      peer.output = newestLines(peer.output.concat(lines), MAX_PEER_OUTPUT, MAX_PEER_OUTPUT_CHARS);
      this.queueOutput(lines.map((l) => ({ ...l, windowId: id })));
    }
    if (changed) {
      this.scheduleState();
    }
    return { ok: true, status: this.status() };
  }

  private peerLeave(body: Record<string, unknown>) {
    const peer = this.peers.get(str(body.id));
    if (peer) {
      this.removePeer(peer, 'left');
    }
    return { ok: true };
  }

  private sweep(): void {
    const now = Date.now();
    for (const peer of this.peers.values()) {
      if (now - peer.lastSeen > PEER_TIMEOUT_MS) {
        this.removePeer(peer, 'timed out');
      }
    }
  }

  private removePeer(peer: PeerEntry, why: string): void {
    this.peers.delete(peer.id);
    this.log.info(`Window ${why}: ${peer.info.name}`);
    this.hooks.onWindowsChanged();
    this.scheduleState();
  }

  /** Coalesces bursts of state changes into one push. */
  private scheduleState(): void {
    if (!this.stateTimer) {
      this.stateTimer = setTimeout(() => {
        this.stateTimer = undefined;
        this.server.broadcast('state', this.state());
      }, 150);
    }
  }

  private queueOutput(lines: WindowOutputLine[]): void {
    this.pendingOutput.push(...lines);
    if (!this.outputTimer) {
      this.outputTimer = setTimeout(() => {
        this.outputTimer = undefined;
        this.server.broadcast('output', this.pendingOutput);
        this.pendingOutput = [];
      }, 100);
    }
  }
}

/** Peer routes are only for other VS Code windows on this machine. */
function requireLocal(ctx: RequestContext): Record<string, unknown> {
  if (!ctx.local) {
    throw new HttpError(403, 'Forbidden');
  }
  return ctx.body;
}

/** Peers only listen on 127.0.0.1. */
function peerEndpoint(peer: PeerEntry) {
  return { host: '127.0.0.1', port: peer.port };
}

function outputLines(lines: unknown[]): OutputLine[] {
  return lines.filter(
    (l): l is OutputLine =>
      !!l &&
      typeof (l as OutputLine).sessionId === 'string' &&
      typeof (l as OutputLine).category === 'string' &&
      typeof (l as OutputLine).text === 'string',
  );
}
