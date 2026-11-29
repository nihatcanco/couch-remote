import * as vscode from 'vscode';
import { OutputLine } from './debug';
import type { HubStatus } from './hub';
import { LocalWindow, obj, str } from './local';
import { APP_ID, HttpServer, requestJson } from './server';

const HEARTBEAT_MS = 3000;
/** Consecutive failed updates after which the hub is treated as gone. */
const MAX_FAILURES = 2;
const MAX_PENDING_OUTPUT = 3000;

export interface PeerHooks {
  /** The hub stopped answering. */
  onLost(): void;
  /** The hub asked this window to stop (the server was stopped). */
  onStopRequested(): void;
  /** The hub reported a new client or window count. */
  onStatus(): void;
}

/**
 * A window that joined the hub run by another VS Code window. It pushes its state to the hub
 * and runs a server on 127.0.0.1 only, so the hub can forward actions to it.
 */
export class Peer {
  private readonly server: HttpServer;
  private readonly subscriptions: vscode.Disposable[] = [];
  private port = 0;
  private heartbeat?: NodeJS.Timeout;
  private pushTimer?: NodeJS.Timeout;
  private pushing?: Promise<void>;
  private pushAgain = false;
  private needFull = true;
  private stateDirty = true;
  private pendingOutput: OutputLine[] = [];
  private failures = 0;
  private stopped = false;
  /** Latest clients and windows reported by the hub. */
  hubStatus?: HubStatus;

  constructor(
    private readonly local: LocalWindow,
    private readonly getToken: () => string,
    private readonly hubHost: string,
    private readonly hubPort: number,
    private readonly hooks: PeerHooks,
  ) {
    this.server = new HttpServer({
      getToken,
      publicRoutes: {
        'GET /api/hello': () => ({ app: APP_ID, role: 'peer' }),
      },
      routes: {
        'POST /api/rpc': ({ body }) => this.local.call(str(body.method), obj(body.params), str(body.remote) || 'hub'),
        'POST /api/control/stop': () => {
          setImmediate(() => this.hooks.onStopRequested());
          return { ok: true };
        },
      },
    });
  }

  /** Throws when the hub cannot be reached or rejects this window. */
  async start(): Promise<void> {
    this.port = await this.server.listen('127.0.0.1', 0);
    await this.push();
    this.subscriptions.push(
      this.local.onDidChange(() => {
        this.stateDirty = true;
        this.schedulePush();
      }),
      this.local.onOutput((line) => {
        this.pendingOutput.push(line);
        if (this.pendingOutput.length > MAX_PENDING_OUTPUT) {
          this.pendingOutput.splice(0, this.pendingOutput.length - MAX_PENDING_OUTPUT);
        }
        this.schedulePush();
      }),
    );
    this.heartbeat = setInterval(() => this.push().catch(() => undefined), HEARTBEAT_MS);
  }

  /** With `leave`, tells the hub that this window goes away. */
  async stop(leave: boolean): Promise<void> {
    this.stopped = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.pushTimer);
    vscode.Disposable.from(...this.subscriptions).dispose();
    this.subscriptions.length = 0;
    if (leave) {
      await requestJson(this.hubHost, this.hubPort, '/api/peer/leave', this.getToken(), { id: this.local.id }, 1500).catch(
        () => undefined,
      );
    }
    await this.server.close();
  }

  /** Asks the hub to stop the server for every window. */
  requestStopAll(): Promise<unknown> {
    return requestJson(this.hubHost, this.hubPort, '/api/peer/stopAll', this.getToken(), {}, 3000);
  }

  private schedulePush(): void {
    if (!this.pushTimer && !this.stopped) {
      this.pushTimer = setTimeout(() => {
        this.pushTimer = undefined;
        this.push().catch(() => undefined);
      }, 150);
    }
  }

  /** Sends one update at a time; changes made meanwhile go in a follow-up update. */
  private push(): Promise<void> {
    if (this.pushing) {
      this.pushAgain = true;
      return this.pushing;
    }
    this.pushing = this.sendUpdate().finally(() => {
      this.pushing = undefined;
      if (this.pushAgain && !this.stopped) {
        this.pushAgain = false;
        this.push().catch(() => undefined);
      }
    });
    return this.pushing;
  }

  private async sendUpdate(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const full = this.needFull;
    const body: Record<string, unknown> = { id: this.local.id, ...this.local.info(), port: this.port };
    const sendState = full || this.stateDirty;
    if (sendState) {
      body.state = this.local.snapshot();
    }
    // The backlog already contains everything still pending.
    const output = full ? [] : this.pendingOutput;
    if (full) {
      body.backlog = this.local.outputBacklog();
    } else if (output.length) {
      body.output = output;
    }
    this.stateDirty = false;
    this.pendingOutput = [];
    try {
      const res = (await requestJson(this.hubHost, this.hubPort, '/api/peer/update', this.getToken(), body)) as {
        needFull?: boolean;
        status?: HubStatus;
      } | null;
      this.failures = 0;
      if (res?.status && JSON.stringify(res.status) !== JSON.stringify(this.hubStatus)) {
        this.hubStatus = res.status;
        this.hooks.onStatus();
      }
      if (res?.needFull) {
        this.needFull = true;
        this.pushAgain = true;
      } else if (full) {
        this.needFull = false;
      }
    } catch (err) {
      this.stateDirty ||= sendState;
      this.pendingOutput = output.concat(this.pendingOutput).slice(-MAX_PENDING_OUTPUT);
      this.failures++;
      if (this.failures >= MAX_FAILURES && !this.stopped) {
        this.stopped = true;
        setImmediate(() => this.hooks.onLost());
      }
      throw err;
    }
  }
}
