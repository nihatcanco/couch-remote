import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

export type RpcHandler = (method: string, params: Record<string, unknown>, remote: string) => Promise<unknown>;
export type SendEvent = (event: string, data: unknown) => void;

export interface ServerOptions {
  mediaDir: string;
  getToken: () => string;
  rpc: RpcHandler;
  snapshot: () => unknown;
  /** Called for every new event-stream client, after the initial state was sent. */
  onConnect?: (send: SendEvent) => void;
  onClientsChanged?: (count: number) => void;
}

const MAX_BODY = 1024 * 1024;

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Small HTTP server: serves the web UI, a token-protected JSON-RPC endpoint
 * and a Server-Sent Events stream that pushes state changes to clients.
 */
export class RemoteServer {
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

  listen(host: string, port: number): Promise<void> {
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
        resolve();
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

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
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

    if (!url.pathname.startsWith('/api/')) {
      throw new HttpError(404, 'Not found');
    }
    if (!this.authorized(req, url)) {
      throw new HttpError(401, 'Unauthorized');
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      this.openEventStream(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      sendJson(res, 200, this.opts.snapshot());
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/rpc') {
      const body = await readJson(req);
      const method = typeof body.method === 'string' ? body.method : '';
      const params = body.params && typeof body.params === 'object' ? (body.params as Record<string, unknown>) : {};
      const result = await this.opts.rpc(method, params, req.socket.remoteAddress ?? '?');
      sendJson(res, 200, { result: result ?? null });
      return;
    }
    throw new HttpError(404, 'Not found');
  }

  private authorized(req: http.IncomingMessage, url: URL): boolean {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token') ?? '';
    // Hash both sides so timingSafeEqual gets equal-length inputs.
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(this.opts.getToken()).digest();
    return given.length > 0 && crypto.timingSafeEqual(a, b);
  }

  private openEventStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    req.socket.setKeepAlive(true);
    res.write('retry: 2000\n\n');
    res.write(formatEvent('state', this.opts.snapshot()));
    this.opts.onConnect?.((event, data) => res.write(formatEvent(event, data)));
    this.clients.add(res);
    this.opts.onClientsChanged?.(this.clients.size);
    req.on('close', () => {
      if (this.clients.delete(res)) {
        this.opts.onClientsChanged?.(this.clients.size);
      }
    });
  }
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
