// One folder held open on its own connection, reporting each message that arrives in it. No plugin-api
// values, so a test can drive it with a fake client.
//
// imapflow does the waiting: with a mailbox selected and nothing else running it IDLEs on its own (or
// polls with NOOP on a server without IDLE) and emits `exists` when the count goes up. What it does not
// do is reconnect, so a dropped connection is this class's to notice and recover from.

/** The part of an ImapFlow the watcher uses, narrow enough for a test to stand one up. */
export interface WatchClient {
  on(event: 'exists', listener: (data: { count: number; prevCount: number }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  mailboxOpen(path: string, options: { readOnly: boolean }): Promise<{ uidValidity: bigint; uidNext: number }>;
  search(query: { uid: string }, options: { uid: true }): Promise<number[] | false>;
  logout(): Promise<void>;
  close(): void;
}

export type WatchState =
  | { state: 'connecting' }
  | { state: 'watching'; since: string }
  | { state: 'retrying'; error: string; retryAt: string }
  | { state: 'stopped' };

export interface FolderWatcherDeps {
  /** A connected client, with an `error` listener already attached (an EventEmitter with none throws). */
  connect(): Promise<WatchClient>;
  /** Report one new message. A throw is logged; the message is not offered again. */
  deliver(uid: number, signal: AbortSignal): Promise<void>;
  log(message: string): void;
  backoff?: { firstMs: number; maxMs: number };
}

const DEFAULT_BACKOFF = { firstMs: 2_000, maxMs: 5 * 60_000 };

function message(e: unknown): string { return e instanceof Error ? e.message : String(e); }

export class FolderWatcher {
  #state: WatchState = { state: 'connecting' };
  #client: WatchClient | undefined;
  // Each connection attempt is a generation, so an event from a connection already given up on (its
  // `close` arriving after the failure that abandoned it) cannot tear down its replacement.
  #gen = 0;
  #validity: bigint | undefined;
  #last: number | undefined;
  #failures = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #draining: Promise<void> | undefined;
  #again = false;
  readonly #stop = new AbortController();

  readonly folder: string;
  readonly #deps: FolderWatcherDeps;

  constructor(folder: string, deps: FolderWatcherDeps) {
    this.folder = folder;
    this.#deps = deps;
  }

  get state(): WatchState { return this.#state; }

  start(): void { void this.#open(); }

  async stop(): Promise<void> {
    this.#stop.abort(new Error('the watch was stopped'));
    this.#gen++;
    clearTimeout(this.#timer);
    this.#state = { state: 'stopped' };
    const client = this.#client;
    this.#client = undefined;
    if (client) await client.logout().catch(() => client.close());
  }

  async #open(): Promise<void> {
    if (this.#stop.signal.aborted) return;
    const gen = ++this.#gen;
    this.#state = { state: 'connecting' };
    let client: WatchClient | undefined;
    try {
      client = await this.#deps.connect();
      if (gen !== this.#gen) { client.close(); return; }
      client.on('close', () => this.#lost(gen, client, 'the connection closed'));
      client.on('exists', ev => { if (gen === this.#gen && ev.count > ev.prevCount) this.#check(); });
      const box = await client.mailboxOpen(this.folder, { readOnly: true });
      if (gen !== this.#gen) { client.close(); return; }
      // Only mail arriving from now on is new. On a reconnect the high-water mark carries over, so what
      // arrived while the connection was down is caught up below — unless the server bumped UIDVALIDITY,
      // which says every UID held means something else now, so there is nothing to compare against.
      if (this.#validity !== box.uidValidity || this.#last === undefined) {
        if (this.#validity !== undefined) this.#deps.log(`UIDVALIDITY changed; anything that arrived while disconnected is not reported`);
        this.#validity = box.uidValidity;
        this.#last = box.uidNext > 0 ? box.uidNext - 1 : Math.max(0, ...((await client.search({ uid: '*' }, { uid: true })) || []));
      }
      this.#client = client;
      this.#failures = 0;
      this.#state = { state: 'watching', since: new Date().toISOString() };
      this.#check();
    } catch (e) {
      this.#lost(gen, client, message(e));
    }
  }

  #lost(gen: number, client: WatchClient | undefined, why: string): void {
    if (gen !== this.#gen || this.#stop.signal.aborted) return;
    this.#gen++;
    if (this.#client === client) this.#client = undefined;
    client?.close();
    const { firstMs, maxMs } = this.#deps.backoff ?? DEFAULT_BACKOFF;
    const delay = Math.min(maxMs, firstMs * 2 ** this.#failures++);
    this.#state = { state: 'retrying', error: why, retryAt: new Date(Date.now() + delay).toISOString() };
    this.#deps.log(`${why}; reconnecting in ${Math.round(delay / 1000)}s`);
    this.#timer = setTimeout(() => void this.#open(), delay);
  }

  // One drain at a time: an `exists` arriving mid-drain asks for another pass rather than a second
  // concurrent one, which would read the same high-water mark and report a message twice.
  #check(): void {
    if (this.#draining) { this.#again = true; return; }
    this.#draining = this.#drain().finally(() => {
      this.#draining = undefined;
      if (this.#again) { this.#again = false; this.#check(); }
    });
  }

  async #drain(): Promise<void> {
    const client = this.#client;
    const validity = this.#validity;
    if (!client || this.#last === undefined) return;
    let uids: number[] | false;
    try {
      uids = await client.search({ uid: `${this.#last + 1}:*` }, { uid: true });
    } catch (e) {
      // A dead connection says so through `close`; this pass is just abandoned.
      this.#deps.log(`searching for new mail failed: ${message(e)}`);
      return;
    }
    // `n:*` always matches the highest UID, even one below n, so the range alone does not mean "new".
    const fresh = (uids || []).filter(uid => uid > this.#last!).sort((a, b) => a - b);
    for (const uid of fresh) {
      if (this.#stop.signal.aborted || this.#validity !== validity) return;
      // Advanced BEFORE delivery: a handler that fails is reported, not called again for the same message.
      this.#last = uid;
      try {
        await this.#deps.deliver(uid, this.#stop.signal);
      } catch (e) {
        this.#deps.log(`handling UID ${uid} failed: ${message(e)}`);
      }
    }
  }
}
