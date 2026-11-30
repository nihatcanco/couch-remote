import './useVscodeStub';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { afterEach, describe, test } from 'node:test';
import type * as vscode from 'vscode';
import type { OutputLine } from '../debug';
import { Hub } from '../hub';
import type { LocalWindow } from '../local';
import { Peer, PeerHooks } from '../peer';
import { HttpError } from '../server';
import { EventEmitter } from './vscodeStub';

const TOKEN = 'shared-window-token';
/** Text that only appears in a window's state, to check where the state goes. */
const PRIVATE_FOLDER = '/home/someone/very-private-project';

class FakeWindow {
  readonly changed = new EventEmitter<void>();
  readonly output = new EventEmitter<OutputLine>();
  readonly onDidChange = this.changed.event;
  readonly onOutput = this.output.event;
  readonly calls: { method: string; params: Record<string, unknown>; remote: string }[] = [];

  constructor(readonly id: string, private readonly name: string) {}

  info() {
    return { name: this.name, folders: [`${PRIVATE_FOLDER}/${this.name}`] };
  }

  snapshot() {
    return { debug: { configs: [], activeId: undefined, sessions: [] }, scm: { error: undefined, repos: [] } };
  }

  outputBacklog(): OutputLine[] {
    return [];
  }

  async call(method: string, params: Record<string, unknown>, remote: string): Promise<unknown> {
    this.calls.push({ method, params, remote });
    return { handledBy: this.name, method };
  }

  asLocal(): LocalWindow {
    return this as unknown as LocalWindow;
  }
}

const log = { info() {}, warn() {}, error() {} } as unknown as vscode.LogOutputChannel;

function hooks(overrides: Partial<PeerHooks> = {}): PeerHooks {
  return { onLost() {}, onRejected() {}, onStopRequested() {}, onStatus() {}, ...overrides };
}

function hubHooks() {
  return { onClientsChanged() {}, onWindowsChanged() {}, onStopRequested() {} };
}

function api(port: number, method: string, urlPath: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers: http.OutgoingHttpHeaders = { Authorization: `Bearer ${TOKEN}` };
    if (data) {
      headers['Content-Type'] = 'application/json';
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Waits until `check` passes. `poke` runs before each check, for example to make a window send an update. */
async function eventually(check: () => boolean, what: string, poke?: () => void): Promise<void> {
  for (let i = 0; i < 100; i++) {
    poke?.();
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`Timed out waiting until ${what}`);
}

describe('a hub and a peer window', () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    while (cleanup.length) {
      await cleanup.pop()!();
    }
  });

  async function startHub(window = new FakeWindow('hub-id', 'Hub window'), token = TOKEN) {
    const hub = new Hub(window.asLocal(), () => token, '/nonexistent', log, hubHooks());
    const port = await hub.start('127.0.0.1', 0);
    cleanup.push(() => hub.stop(false));
    return { hub, port, window };
  }

  async function startPeer(port: number, window = new FakeWindow('peer-id', 'Peer window'), token = TOKEN, peerHooks = hooks()) {
    const peer = new Peer(window.asLocal(), () => token, { host: '127.0.0.1', port }, peerHooks);
    cleanup.push(() => peer.stop(false));
    await peer.start();
    return { peer, window };
  }

  test('the peer joins and its state reaches the web page', async () => {
    const { hub, port } = await startHub();
    await startPeer(port);
    assert.deepEqual(
      hub.status().windows.map((w) => w.name),
      ['Hub window', 'Peer window'],
    );
    const state = await api(port, 'GET', '/api/state');
    assert.equal(state.status, 200);
    const names = state.json.result.windows.map((w: { name: string }) => w.name);
    assert.deepEqual(names, ['Hub window', 'Peer window']);
  });

  test('the hub forwards actions to the window they target', async () => {
    const { port } = await startHub();
    const { window } = await startPeer(port);
    const res = await api(port, 'POST', '/api/rpc', { window: 'peer-id', method: 'scm.fetch', params: { root: '/r' } });
    assert.deepEqual(res.json, { result: { handledBy: 'Peer window', method: 'scm.fetch' } });
    assert.equal(window.calls.length, 1);
    assert.deepEqual(window.calls[0].params, { root: '/r' });
    assert.equal(window.calls[0].remote, '127.0.0.1');
    const missing = await api(port, 'POST', '/api/rpc', { window: 'gone', method: 'scm.fetch', params: {} });
    assert.equal(missing.status, 404);
  });

  test('a peer with another token cannot join', async () => {
    const { hub, port } = await startHub();
    await assert.rejects(
      startPeer(port, new FakeWindow('intruder', 'Intruder'), 'another-token'),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
    assert.equal(hub.windowCount, 1);
  });

  test('stopping the hub for all windows stops the peer', async () => {
    const { hub, port } = await startHub();
    let stopped = false;
    await startPeer(port, undefined, TOKEN, hooks({ onStopRequested: () => (stopped = true) }));
    await hub.stop(true);
    await eventually(() => stopped, 'the peer is asked to stop');
  });

  test('stopping the hub for all windows tells the web pages not to reconnect', async () => {
    const { hub, port } = await startHub();
    const received = new Promise<string>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: `/api/events?token=${TOKEN}`, agent: false }, (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString('utf8')));
        res.on('end', () => resolve(text));
      });
      req.on('error', reject);
    });
    await eventually(() => hub.clientCount === 1, 'the page is connected');
    await hub.stop(true);
    assert.match(await received, /event: stopped\n/);
  });

  test('the peer notices when the hub goes away', async () => {
    const { hub, port } = await startHub();
    let lost = false;
    const { window } = await startPeer(port, undefined, TOKEN, hooks({ onLost: () => (lost = true) }));
    await hub.stop(false);
    // State changes make the peer send updates now instead of at its next heartbeat.
    await eventually(() => lost, 'the peer reports the hub as lost', () => window.changed.fire());
  });

  test('a program that pretends to be the hub learns neither the token nor the window state', async () => {
    const seen: string[] = [];
    const fake = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url}\n${JSON.stringify(req.headers)}\n${body}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(req.url === '/api/hello' ? '{"result":{"app":"couch-remote","role":"hub"}}' : '{"result":{"ok":true}}');
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise((resolve) => fake.close(resolve)));
    const port = (fake.address() as { port: number }).port;

    let rejected = '';
    const window = new FakeWindow('victim-id', 'Victim window');
    await assert.rejects(startPeer(port, window, TOKEN, hooks({ onRejected: (r) => (rejected = r) })), HttpError);
    await eventually(() => rejected !== '', 'the peer leaves the fake hub');

    assert.ok(seen.length > 0, 'the peer contacted the fake hub');
    for (const request of seen) {
      assert.ok(!request.includes(TOKEN), 'the token was sent');
      assert.ok(!request.includes(PRIVATE_FOLDER), 'the window state was sent');
      assert.ok(!request.includes('Victim window'), 'the window name was sent');
    }
  });
});
