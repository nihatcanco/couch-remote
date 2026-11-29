import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

/** Identifies our servers when probing a port. */
export const APP_ID = 'vscode-remote-control';

export type SendEvent = (event: string, data: unknown) => void;

export interface RequestContext {
  body: Record<string, unknown>;
  /** Address of the client. */
  remote: string;
  /** True when the client runs on this machine. */
  local: boolean;
}

export type Handler = (ctx: RequestContext) => unknown;

export interface ServerOptions {
  getToken: () => string;
  /** Token-protected routes, keyed by "METHOD /path". */
  routes: Record<string, Handler>;
  /** Routes that need no token, keyed by "METHOD /path". */
  publicRoutes?: Record<string, Handler>;
  /** When set, the web UI (index.html in this folder) is served at "/". */
  mediaDir?: string;
  /** When set, GET /api/events opens an event stream; called for each new client. */
  onEventStream?: (send: SendEvent) => void;
  onClientsChanged?: (count: number) => void;
}

const MAX_BODY = 4 * 1024 * 1024;

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Small HTTP server with token authentication, JSON routes and a
 * Server-Sent Events stream.
 */
export class HttpServer {
  private server?: http.Server;
  private readonly clients = new Set<http.ServerResponse>();
  private heartbeat?: NodeJS.Timeout;

  constructor(private readonly opts: ServerOptions) {}

  get running(): boolean {
    return !!this.server?.listening;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Resolves with the port actually bound (useful with port 0). */
  listen(host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((err) => {
          const status = err instanceof HttpError ? err.status : 500;
          sendJson(res, status, { error: errorMessage(err) });
        });
      });
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        this.server = server;
        // Comment lines keep idle connections open through proxies and detect dead clients.
        this.heartbeat = setInterval(() => this.writeAll(': ping\n\n'), 25_000);
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : port);
      });
    });
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.dropClients();
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }

  /** Disconnects every event-stream client (for example after the token changed). */
  dropClients(): void {
    for (const client of this.clients) {
      client.end();
    }
    this.clients.clear();
    this.opts.onClientsChanged?.(0);
  }

  broadcast(event: string, data: unknown): void {
    if (this.clients.size > 0) {
      this.writeAll(formatEvent(event, data));
    }
  }

  private writeAll(chunk: string): void {
    for (const client of this.clients) {
      client.write(chunk);
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const key = `${req.method} ${url.pathname}`;
    const remote = req.socket.remoteAddress ?? '?';

    if (this.opts.mediaDir && req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = await fs.promises.readFile(path.join(this.opts.mediaDir, 'index.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(html);
      return;
    }

    const publicHandler = this.opts.publicRoutes?.[key];
    if (publicHandler) {
      sendJson(res, 200, { result: (await publicHandler({ body: {}, remote, local: isLocalAddress(remote) })) ?? null });
      return;
    }
    if (!url.pathname.startsWith('/api/')) {
      throw new HttpError(404, 'Not found');
    }
    if (!this.authorized(req, url)) {
      throw new HttpError(401, 'Unauthorized');
    }
    if (key === 'GET /api/events' && this.opts.onEventStream) {
      this.openEventStream(req, res, this.opts.onEventStream);
      return;
    }
    const handler = this.opts.routes[key];
    if (!handler) {
      throw new HttpError(404, 'Not found');
    }
    const body = req.method === 'POST' ? await readJson(req) : {};
    const result = await handler({ body, remote, local: isLocalAddress(remote) });
    sendJson(res, 200, { result: result ?? null });
  }

  private authorized(req: http.IncomingMessage, url: URL): boolean {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token') ?? '';
    // Hash both sides so timingSafeEqual gets equal-length inputs.
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(this.opts.getToken()).digest();
    return given.length > 0 && crypto.timingSafeEqual(a, b);
  }

  private openEventStream(req: http.IncomingMessage, res: http.ServerResponse, onConnect: (send: SendEvent) => void): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    req.socket.setKeepAlive(true);
    res.write('retry: 2000\n\n');
    onConnect((event, data) => res.write(formatEvent(event, data)));
    this.clients.add(res);
    this.opts.onClientsChanged?.(this.clients.size);
    req.on('close', () => {
      if (this.clients.delete(res)) {
        this.opts.onClientsChanged?.(this.clients.size);
      }
    });
  }
}

/** Calls a route of another instance of this server. Resolves with its `result`. */
export function requestJson(
  host: string,
  port: number,
  urlPath: string,
  token: string,
  body?: unknown,
  timeoutMs = 5000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: http.OutgoingHttpHeaders = { Authorization: `Bearer ${token}` };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const req = http.request(
      { host, port, path: urlPath, method: data ? 'POST' : 'GET', headers, agent: false, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 500;
          let parsed: { result?: unknown; error?: unknown } | undefined;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            reject(new HttpError(status, `Unexpected response (HTTP ${status})`));
            return;
          }
          if (status >= 400 || parsed?.error) {
            reject(new HttpError(status, typeof parsed?.error === 'string' ? parsed.error : `HTTP ${status}`));
            return;
          }
          resolve(parsed?.result);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

/** True when the address belongs to this machine. */
export function isLocalAddress(address: string): boolean {
  const addr = address.replace(/^::ffff:/, '');
  if (addr === '127.0.0.1' || addr === '::1') {
    return true;
  }
  return Object.values(os.networkInterfaces()).some((list) => list?.some((i) => i.address === addr));
}

function formatEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function errorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    // Git extension errors carry the useful text in stderr.
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim()) {
      return stderr.trim();
    }
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') {
      return message;
    }
  }
  return String(err);
}
