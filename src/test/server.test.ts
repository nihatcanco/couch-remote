import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { WindowLink } from '../link';
import { HttpError, HttpServer, SendEvent, callWindow, errorMessage, getPublic } from '../server';

const TOKEN = 'test-token-1234567890';

interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

function request(port: number, method: string, urlPath: string, headers: http.OutgoingHttpHeaders = {}, body?: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('HttpServer', () => {
  let webRoot: string;
  let server: HttpServer;
  let port: number;
  let eventSend: SendEvent | undefined;

  before(async () => {
    webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'couch-remote-test-'));
    fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>test</title>');
    fs.writeFileSync(path.join(webRoot, 'app.js'), 'console.log(1);');
    server = new HttpServer({
      getToken: () => TOKEN,
      webRoot,
      publicRoutes: { 'GET /api/hello': () => ({ app: 'test' }) },
      routes: {
        'GET /api/state': () => ({ ok: true }),
        'POST /api/echo': ({ body }) => body,
        'POST /api/fail': () => {
          throw new HttpError(409, 'Nope');
        },
      },
      windowRoutes: {
        'POST /api/window/echo': ({ body }) => ({ echo: body }),
        'POST /api/window/fail': () => {
          throw new HttpError(404, 'No such thing');
        },
      },
      onEventStream: (send) => {
        eventSend = send;
        send('state', { hello: 1 });
      },
    });
    port = await server.listen('127.0.0.1', 0);
  });

  after(async () => {
    await server.close();
    fs.rmSync(webRoot, { recursive: true, force: true });
  });

  test('serves the page with a strict content security policy', async () => {
    const res = await request(port, 'GET', '/');
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'] ?? '', /^text\/html/);
    const csp = String(res.headers['content-security-policy'] ?? '');
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  });

  test('serves only the files of the web UI', async () => {
    assert.equal((await request(port, 'GET', '/app.js')).status, 200);
    assert.match((await request(port, 'GET', '/app.js')).headers['content-type'] ?? '', /^text\/javascript/);
    // Listed, but missing in this folder.
    assert.equal((await request(port, 'GET', '/icon-192.png')).status, 404);
    for (const p of ['/package.json', '/../index.html', '/%2e%2e/index.html', '/app.js/..', '/.vscode/settings.json']) {
      const res = await request(port, 'GET', p);
      assert.ok(res.status === 404 || (res.status === 200 && res.text.includes('<title>test</title>')), `${p}: ${res.status}`);
    }
  });

  test('public routes need no token', async () => {
    const res = await request(port, 'GET', '/api/hello');
    assert.deepEqual(JSON.parse(res.text), { result: { app: 'test' } });
    assert.deepEqual(await getPublic({ host: '127.0.0.1', port }, '/api/hello'), { app: 'test' });
  });

  test('routes need the token in the Authorization header', async () => {
    assert.equal((await request(port, 'GET', '/api/state')).status, 401);
    assert.equal((await request(port, 'GET', '/api/state', { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await request(port, 'GET', '/api/state', { Authorization: 'Bearer ' })).status, 401);
    const ok = await request(port, 'GET', '/api/state', { Authorization: `Bearer ${TOKEN}` });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.text), { result: { ok: true } });
  });

  test('only the event stream takes the token from the query string', async () => {
    assert.equal((await request(port, 'GET', `/api/state?token=${TOKEN}`)).status, 401);
    const events = await new Promise<string>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: `/api/events?token=${TOKEN}`, agent: false }, (res) => {
        assert.equal(res.headers['content-type'], 'text/event-stream');
        let text = '';
        res.on('data', (c: Buffer) => {
          text += c.toString('utf8');
          if (text.includes('event: state')) {
            req.destroy();
            resolve(text);
          }
        });
      });
      req.on('error', (err) => (eventSend ? undefined : reject(err)));
    });
    assert.match(events, /event: state\ndata: \{"hello":1\}/);
  });

  test('POST routes get the JSON body and report errors', async () => {
    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const echo = await request(port, 'POST', '/api/echo', auth, JSON.stringify({ a: [1, 2] }));
    assert.deepEqual(JSON.parse(echo.text), { result: { a: [1, 2] } });
    const fail = await request(port, 'POST', '/api/fail', auth, '{}');
    assert.equal(fail.status, 409);
    assert.deepEqual(JSON.parse(fail.text), { error: 'Nope' });
    assert.equal((await request(port, 'POST', '/api/echo', auth, '{not json')).status, 400);
    assert.equal((await request(port, 'GET', '/api/missing', auth)).status, 404);
  });

  test('rejects request bodies over the size limit', async () => {
    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const res = await request(port, 'POST', '/api/echo', auth, JSON.stringify({ big: 'x'.repeat(5 * 1024 * 1024) })).catch(
      (err: NodeJS.ErrnoException) => ({ status: err.code === 'ECONNRESET' || err.code === 'EPIPE' ? 413 : 0 }),
    );
    assert.equal(res.status, 413);
  });

  test('window routes answer sealed calls from a window with the same token', async () => {
    const link = new WindowLink(() => TOKEN);
    assert.deepEqual(await callWindow({ host: '127.0.0.1', port }, '/api/window/echo', link, { x: 'y' }), { echo: { x: 'y' } });
    await assert.rejects(callWindow({ host: '127.0.0.1', port }, '/api/window/fail', link, {}), (err: unknown) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 404);
      assert.equal(err.message, 'No such thing');
      return true;
    });
  });

  test('window routes refuse other tokens, and the bearer token', async () => {
    await assert.rejects(
      callWindow({ host: '127.0.0.1', port }, '/api/window/echo', new WindowLink(() => 'other-token'), {}),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
    const auth = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    assert.equal((await request(port, 'POST', '/api/window/echo', auth, '{}')).status, 401);
  });

  test('a replayed window request is refused', async () => {
    const link = new WindowLink(() => TOKEN);
    const { sealed } = link.sealRequest('POST /api/window/echo', { n: 1 });
    const body = JSON.stringify({ sealed });
    const headers = { 'Content-Type': 'application/json' };
    assert.equal((await request(port, 'POST', '/api/window/echo', headers, body)).status, 200);
    assert.equal((await request(port, 'POST', '/api/window/echo', headers, body)).status, 401);
  });
});

describe('callWindow against a server that does not know the token', () => {
  let fake: http.Server;
  let port: number;
  const reply = { body: '{}' as string };

  before(async () => {
    fake = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(reply.body);
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    port = (fake.address() as { port: number }).port;
  });

  after(() => new Promise<void>((resolve) => fake.close(() => resolve())));

  test('a forged reply is refused', async () => {
    const link = new WindowLink(() => TOKEN);
    for (const body of ['{"result":{"ok":true}}', '{"sealed":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}', 'not json']) {
      reply.body = body;
      await assert.rejects(callWindow({ host: '127.0.0.1', port }, '/api/peer/update', link, {}), HttpError);
    }
  });
});

test('errorMessage prefers the stderr of Git errors', () => {
  assert.equal(errorMessage(Object.assign(new Error('Failed'), { stderr: ' fatal: not a git repository \n' })), 'fatal: not a git repository');
  assert.equal(errorMessage(new Error('Plain')), 'Plain');
  assert.equal(errorMessage('text'), 'text');
});
