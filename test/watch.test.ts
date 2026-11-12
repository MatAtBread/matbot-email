import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FolderWatcher, type WatchClient } from '../src/watch.ts';

// A mailbox the test adds to, and the connections opened onto it. `search` answers a `n:*` range the way
// a server does: it always includes the highest UID, even when that is below n.
class Mailbox {
  validity = 1n;
  uids: number[] = [1, 2, 3];
  clients: FakeClient[] = [];
  failConnects = 0;

  arrive(...uids: number[]): void {
    const prev = this.uids.length;
    this.uids.push(...uids);
    for (const c of this.clients) if (!c.closed) c.emit('exists', { count: this.uids.length, prevCount: prev });
  }
  async connect(): Promise<WatchClient> {
    if (this.failConnects > 0) { this.failConnects--; throw new Error('connection refused'); }
    const c = new FakeClient(this);
    this.clients.push(c);
    return c;
  }
}

class FakeClient implements WatchClient {
  closed = false;
  readonly #listeners = new Map<string, ((data?: unknown) => void)[]>();
  readonly box: Mailbox;
  constructor(box: Mailbox) { this.box = box; }
  on(event: string, listener: (data: never) => void): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener as (data?: unknown) => void]);
    return this;
  }
  emit(event: string, data?: unknown): void { for (const l of this.#listeners.get(event) ?? []) l(data); }
  async mailboxOpen() {
    return { uidValidity: this.box.validity, uidNext: Math.max(0, ...this.box.uids) + 1 };
  }
  async search(query: { uid: string }) {
    const from = Number(query.uid.split(':')[0]);
    const max = Math.max(...this.box.uids);
    return this.box.uids.filter(u => u >= from || u === max);
  }
  async logout() { this.close(); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

function watch(box: Mailbox, delivered: number[], deliver?: (uid: number) => Promise<void>) {
  const logs: string[] = [];
  const watcher = new FolderWatcher('INBOX', {
    connect: () => box.connect(),
    deliver: deliver ?? (async uid => { delivered.push(uid); }),
    log: m => logs.push(m),
    backoff: { firstMs: 1, maxMs: 4 },
  });
  watcher.start();
  return { watcher, logs };
}

test('reports only mail that arrives after the watch starts, in UID order', async () => {
  const box = new Mailbox();
  const delivered: number[] = [];
  const { watcher } = watch(box, delivered);
  await settle();
  assert.equal(watcher.state.state, 'watching');
  assert.deepEqual(delivered, []);
  box.arrive(5, 4);
  await settle();
  assert.deepEqual(delivered, [4, 5]);
  box.arrive(6);
  await settle();
  assert.deepEqual(delivered, [4, 5, 6]);
  await watcher.stop();
});

test('an arrival during a slow handler is reported once, after it', async () => {
  const box = new Mailbox();
  const delivered: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const { watcher } = watch(box, delivered, async uid => { delivered.push(uid); if (uid === 4) await gate; });
  await settle();
  box.arrive(4);
  await settle();
  box.arrive(5);
  box.arrive(6);
  await settle();
  assert.deepEqual(delivered, [4]);
  release();
  await settle();
  assert.deepEqual(delivered, [4, 5, 6]);
  await watcher.stop();
});

test('a dropped connection reconnects and catches up on what arrived meanwhile', async () => {
  const box = new Mailbox();
  const delivered: number[] = [];
  const { watcher } = watch(box, delivered);
  await settle();
  box.clients[0]!.close();
  box.uids.push(4, 5);   // arrives while nobody is connected
  box.failConnects = 1;
  await settle();
  await settle();
  assert.equal(watcher.state.state, 'watching');
  assert.deepEqual(delivered, [4, 5]);
  assert.equal(box.clients.length, 2);
  await watcher.stop();
});

test('a UIDVALIDITY change resets the mark instead of reporting the renumbered mailbox', async () => {
  const box = new Mailbox();
  const delivered: number[] = [];
  const { watcher, logs } = watch(box, delivered);
  await settle();
  box.clients[0]!.close();
  box.validity = 2n;
  box.uids = [1, 2, 3, 4, 5, 6, 7, 8];
  await settle();
  assert.deepEqual(delivered, []);
  assert.ok(logs.some(l => l.includes('UIDVALIDITY')));
  box.arrive(9);
  await settle();
  assert.deepEqual(delivered, [9]);
  await watcher.stop();
});

test('a failing handler is reported and the next message still delivered', async () => {
  const box = new Mailbox();
  const delivered: number[] = [];
  const { watcher, logs } = watch(box, delivered, async uid => {
    if (uid === 4) throw new Error('boom');
    delivered.push(uid);
  });
  await settle();
  box.arrive(4, 5);
  await settle();
  assert.deepEqual(delivered, [5]);
  assert.ok(logs.some(l => l.includes('UID 4') && l.includes('boom')));
  await watcher.stop();
});

test('stop closes the connection and nothing reconnects', async () => {
  const box = new Mailbox();
  const delivered: number[] = [];
  const { watcher } = watch(box, delivered);
  await settle();
  await watcher.stop();
  await settle();
  assert.equal(watcher.state.state, 'stopped');
  assert.equal(box.clients.length, 1);
  assert.ok(box.clients[0]!.closed);
});
