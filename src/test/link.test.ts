import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { LinkError, WindowLink } from '../link';

const ROUTE = 'POST /api/peer/update';

test('a sealed request opens with the same token', () => {
  const sender = new WindowLink(() => 'token-a');
  const receiver = new WindowLink(() => 'token-a');
  const { sealed, nonce } = sender.sealRequest(ROUTE, { hello: 'world' });
  const opened = receiver.openRequest(ROUTE, sealed);
  assert.deepEqual(opened.body, { hello: 'world' });
  assert.equal(opened.nonce, nonce);
});

test('the sealed text does not contain the token or the body', () => {
  const link = new WindowLink(() => 'super-secret-token');
  const { sealed } = link.sealRequest(ROUTE, { folder: '/home/someone/private-project' });
  const text = Buffer.from(sealed, 'base64url').toString('latin1') + sealed;
  assert.ok(!text.includes('super-secret-token'));
  assert.ok(!text.includes('private-project'));
});

test('a request sealed with another token is refused', () => {
  const { sealed } = new WindowLink(() => 'token-a').sealRequest(ROUTE, {});
  assert.throws(() => new WindowLink(() => 'token-b').openRequest(ROUTE, sealed), LinkError);
});

test('a request only opens for the route it was sealed for', () => {
  const link = new WindowLink(() => 'token');
  const { sealed } = link.sealRequest('POST /api/peer/leave', {});
  assert.throws(() => link.openRequest('POST /api/rpc', sealed), LinkError);
});

test('a request is only accepted once', () => {
  const link = new WindowLink(() => 'token');
  const { sealed } = link.sealRequest(ROUTE, {});
  link.openRequest(ROUTE, sealed);
  assert.throws(() => link.openRequest(ROUTE, sealed), /already handled/);
});

test('an old request is refused', (t) => {
  const link = new WindowLink(() => 'token');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now - 5 * 60_000);
  const { sealed } = link.sealRequest(ROUTE, {});
  t.mock.restoreAll();
  assert.throws(() => link.openRequest(ROUTE, sealed), /too old/);
});

test('a changed message is refused', () => {
  const link = new WindowLink(() => 'token');
  const raw = Buffer.from(link.sealRequest(ROUTE, { a: 1 }).sealed, 'base64url');
  raw[raw.length - 20] ^= 1;
  assert.throws(() => link.openRequest(ROUTE, raw.toString('base64url')), LinkError);
  assert.throws(() => link.openRequest(ROUTE, 'not sealed'), LinkError);
  assert.throws(() => link.openRequest(ROUTE, ''), LinkError);
});

test('a reply only opens for the request it answers', () => {
  const link = new WindowLink(() => 'token');
  const first = link.sealRequest(ROUTE, {});
  const second = link.sealRequest(ROUTE, {});
  const reply = link.sealReply(ROUTE, first.nonce, { result: 42 });
  assert.deepEqual(link.openReply(ROUTE, first.nonce, reply), { result: 42 });
  assert.throws(() => link.openReply(ROUTE, second.nonce, reply), LinkError);
});

test('a new token takes effect for the next message', () => {
  let token = 'old';
  const link = new WindowLink(() => token);
  const { sealed } = link.sealRequest(ROUTE, {});
  token = 'new';
  assert.throws(() => link.openRequest(ROUTE, sealed), LinkError);
  assert.doesNotThrow(() => link.openRequest(ROUTE, link.sealRequest(ROUTE, {}).sealed));
});
