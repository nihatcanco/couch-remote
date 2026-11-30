import * as crypto from 'crypto';

/** How old a sealed request may be. Windows on one machine share a clock, so this only has to cover slow delivery. */
const MAX_AGE_MS = 60_000;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A sealed message that was not made with the same access token, was changed, is too old or was seen before. */
export class LinkError extends Error {}

export interface Reply {
  result?: unknown;
  error?: string;
}

/**
 * Seals the messages that VS Code windows send each other with AES-256-GCM, under a key derived from the access
 * token. The token itself never travels between windows. A program that answers on the server's port without knowing
 * the token, such as another user's program on a shared machine, can neither read what a window sends nor make it act.
 *
 * Every request carries a time and a random nonce, so it can only be used once. Every reply is bound to its request,
 * so a reply cannot be swapped for another one.
 */
export class WindowLink {
  private cached?: { token: string; key: Buffer };
  private readonly seen = new Map<string, number>();

  constructor(private readonly getToken: () => string) {}

  sealRequest(route: string, body: unknown): { sealed: string; nonce: string } {
    const nonce = crypto.randomBytes(16).toString('base64url');
    return { sealed: this.seal(`request\n${route}`, { time: Date.now(), nonce, body }), nonce };
  }

  openRequest(route: string, sealed: string): { body: unknown; nonce: string } {
    const message = this.open(`request\n${route}`, sealed) as { time?: unknown; nonce?: unknown; body?: unknown };
    const { time, nonce } = message ?? {};
    const now = Date.now();
    if (typeof time !== 'number' || typeof nonce !== 'string' || Math.abs(now - time) > MAX_AGE_MS) {
      throw new LinkError('The request is too old');
    }
    for (const [seenNonce, seenAt] of this.seen) {
      if (now - seenAt > 2 * MAX_AGE_MS) {
        this.seen.delete(seenNonce);
      }
    }
    if (this.seen.has(nonce)) {
      throw new LinkError('The request was already handled');
    }
    this.seen.set(nonce, now);
    return { body: message.body, nonce };
  }

  sealReply(route: string, nonce: string, reply: Reply): string {
    return this.seal(`reply\n${route}\n${nonce}`, reply);
  }

  openReply(route: string, nonce: string, sealed: string): Reply {
    const reply = this.open(`reply\n${route}\n${nonce}`, sealed);
    return reply && typeof reply === 'object' ? (reply as Reply) : {};
  }

  private key(): Buffer {
    const token = this.getToken();
    if (this.cached?.token !== token) {
      const key = Buffer.from(crypto.hkdfSync('sha256', token, 'couch-remote', 'window link v1', 32));
      this.cached = { token, key };
    }
    return this.cached.key;
  }

  private seal(purpose: string, payload: unknown): string {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key(), iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(purpose, 'utf8'));
    const data = Buffer.concat([cipher.update(JSON.stringify(payload) ?? 'null', 'utf8'), cipher.final()]);
    return Buffer.concat([iv, data, cipher.getAuthTag()]).toString('base64url');
  }

  private open(purpose: string, sealed: string): unknown {
    const raw = Buffer.from(sealed, 'base64url');
    if (raw.length < IV_BYTES + TAG_BYTES) {
      throw new LinkError('The message is not sealed');
    }
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key(), raw.subarray(0, IV_BYTES), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(purpose, 'utf8'));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      const data = Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]);
      return JSON.parse(data.toString('utf8'));
    } catch {
      throw new LinkError('The message was not sealed with this access token');
    }
  }
}
