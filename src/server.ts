import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { LinkError, Reply, WindowLink } from './link';

/** Identifies our servers when probing a port. */
export const APP_ID = 'couch-remote';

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
  /** Routes for the web page and scripts, keyed by "METHOD /path". They need the token. */
  routes?: Record<string, Handler>;
  /** Routes for other VS Code windows, keyed by "POST /path". Requests and replies are sealed (see WindowLink). */
  windowRoutes?: Record<string, Handler>;
  /** Routes that need no token, keyed by "METHOD /path". */
  publicRoutes?: Record<string, Handler>;
  /** When set, the web UI in this folder is served at "/". */
  webRoot?: string;
  /** When set, GET /api/events opens an event stream; called for each new client. */
  onEventStream?: (send: SendEvent) => void;
  onClientsChanged?: (count: number) => void;
}

export interface Endpoint {
  host: string;
  port: number;
}

const MAX_BODY = 4 * 1024 * 1024;

/** The files of the web UI, by URL path. Nothing else is served from disk. */
const WEB_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png' },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png' },
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json' },
};

/** The page holds the token, so it may only run its own script and only talk to this server. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const COMMON_HEADERS: http.OutgoingHttpHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
};

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * Small HTTP server with token authentication, JSON routes, sealed routes for other VS Code windows and a
 * Server-Sent Events stream.
 */
export class HttpServer {
  /** Seals the requests and replies of window routes. Also used to call other windows. */
  readonly link: WindowLink;
  private server?: http.Server;
  private readonly clients = new Set<http.ServerResponse>();
  private heartbeat?: NodeJS.Timeout;

  constructor(private readonly opts: ServerOptions) {
    this.link = new WindowLink(opts.getToken);
  }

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
    const local = isLocalAddress(remote);

    const webFile = this.opts.webRoot && req.method === 'GET' ? WEB_FILES[url.pathname] : undefined;
    if (webFile) {
      await this.sendWebFile(res, webFile.file, webFile.type);
      return;
    }
    const publicHandler = this.opts.publicRoutes?.[key];
    if (publicHandler) {
      sendJson(res, 200, { result: (await publicHandler({ body: {}, remote, local })) ?? null });
      return;
    }
    const windowHandler = this.opts.windowRoutes?.[key];
    if (windowHandler) {
      await this.handleWindowRequest(req, res, key, windowHandler, remote, local);
      return;
    }
    if (!url.pathname.startsWith('/api/')) {
      throw new HttpError(404, 'Not found');
    }
    const events = key === 'GET /api/events' && this.opts.onEventStream;
    // EventSource cannot set headers, so only the event stream also takes the token from the query string.
    if (!this.authorized(req, events ? url : undefined)) {
      throw new HttpError(401, 'Unauthorized');
    }
    if (events) {
      this.openEventStream(req, res, events);
      return;
    }
    const handler = this.opts.routes?.[key];
    if (!handler) {
      throw new HttpError(404, 'Not found');
    }
    const body = req.method === 'POST' ? await readJson(req) : {};
    const result = await handler({ body, remote, local });
    sendJson(res, 200, { result: result ?? null });
  }

  private async sendWebFile(res: http.ServerResponse, file: string, type: string): Promise<void> {
    let data: Buffer;
    try {
      data = await fs.promises.readFile(path.join(this.opts.webRoot!, file));
    } catch {
      throw new HttpError(404, 'Not found');
    }
    const headers: http.OutgoingHttpHeaders = { ...COMMON_HEADERS, 'Content-Type': type };
    if (type.startsWith('text/html')) {
      headers['Content-Security-Policy'] = CONTENT_SECURITY_POLICY;
      headers['X-Frame-Options'] = 'DENY';
    }
    res.writeHead(200, headers);
    res.end(data);
  }

  /** Opens a sealed request, runs the handler and seals its reply, bound to the request. */
  private async handleWindowRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: string,
    handler: Handler,
    remote: string,
    local: boolean,
  ): Promise<void> {
    const envelope = await readJson(req);
    let request: { body: unknown; nonce: string };
    try {
      request = this.link.openRequest(route, typeof envelope.sealed === 'string' ? envelope.sealed : '');
    } catch (err) {
      throw new HttpError(401, err instanceof LinkError ? err.message : 'Unauthorized');
    }
    let status = 200;
    let reply: Reply;
    try {
      reply = { result: (await handler({ body: asObject(request.body), remote, local })) ?? null };
    } catch (err) {
      status = err instanceof HttpError ? err.status : 500;
      reply = { error: errorMessage(err) };
    }
    sendJson(res, status, { sealed: this.link.sealReply(route, request.nonce, reply) });
  }

  private authorized(req: http.IncomingMessage, url?: URL): boolean {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : url?.searchParams.get('token') ?? '';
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
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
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

/** Reads a public route of another server, without a token. Resolves with its `result`. */
export async function getPublic(target: Endpoint, urlPath: string, timeoutMs = 5000): Promise<unknown> {
  const response = await send(target, 'GET', urlPath, undefined, timeoutMs);
  if (response.status >= 400 || !response.body || typeof response.body !== 'object') {
    throw unexpected(response);
  }
  return (response.body as { result?: unknown }).result;
}

/**
 * Calls a window route of another VS Code window's server. The request and the reply are sealed with `link`, so the
 * call only works with a server that knows the same access token. Resolves with the reply's `result`.
 */
export async function callWindow(
  target: Endpoint,
  urlPath: string,
  link: WindowLink,
  body: unknown,
  timeoutMs = 5000,
): Promise<unknown> {
  const route = `POST ${urlPath}`;
  const request = link.sealRequest(route, body);
  const response = await send(target, 'POST', urlPath, { sealed: request.sealed }, timeoutMs);
  const sealed = (response.body as { sealed?: unknown } | undefined)?.sealed;
  if (typeof sealed !== 'string') {
    throw unexpected(response);
  }
  let reply: Reply;
  try {
    reply = link.openReply(route, request.nonce, sealed);
  } catch (err) {
    throw new HttpError(502, errorMessage(err));
  }
  if (response.status >= 400 || reply.error !== undefined) {
    throw new HttpError(response.status >= 400 ? response.status : 500, reply.error ?? `HTTP ${response.status}`);
  }
  return reply.result;
}

interface RawResponse {
  status: number;
  /** The parsed JSON body, or undefined when the body is not JSON. */
  body: unknown;
}

function send(target: Endpoint, method: 'GET' | 'POST', urlPath: string, body: unknown, timeoutMs: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: http.OutgoingHttpHeaders = {};
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const req = http.request(
      { host: target.host, port: target.port, path: urlPath, method, headers, agent: false, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY) {
            req.destroy(new HttpError(502, 'Response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            parsed = undefined;
          }
          resolve({ status: res.statusCode ?? 500, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

function unexpected(response: RawResponse): HttpError {
  const error = (response.body as { error?: unknown } | undefined)?.error;
  return new HttpError(
    response.status >= 400 ? response.status : 502,
    typeof error === 'string' ? error : `Unexpected response (HTTP ${response.status})`,
  );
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
  res.writeHead(status, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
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
        resolve(asObject(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')));
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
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
