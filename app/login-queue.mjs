import { setTimeout as sleep } from "node:timers/promises";

// Space out failed verifications, including parallel arrivals. Never decide
// that the next password is invalid just because other clients share a proxy.
export class LoginQueue {
  #clients = new Map();
  #pending = 0;
  #verifier = Promise.resolve();
  constructor(now = Date.now, wait = sleep) {
    this.now = now;
    this.wait = wait;
  }
  expire() {
    for (const [key, c] of this.#clients)
      if (!c.pending && c.until <= this.now()) this.#clients.delete(key);
  }
  async run(key, verify) {
    this.expire();
    const c = this.#clients.get(key) ?? {
      pending: 0, failures: 0, next: 0, until: 0, tail: Promise.resolve(),
    };
    if (this.#pending >= 16 || c.pending >= 3 ||
        (this.#clients.size >= 1024 && !this.#clients.has(key))) return null;
    this.#clients.set(key, c);
    c.pending++;
    this.#pending++;
    const prior = c.tail;
    let release;
    c.tail = new Promise(resolve => { release = resolve; });
    try {
      await prior;
      const delay = c.next - this.now();
      if (delay > 0) await this.wait(delay);
      // Serialize expensive password checks without letting one client's
      // backoff occupy the shared verifier.
      const attempt = this.#verifier.then(verify);
      this.#verifier = attempt.catch(() => {});
      const valid = await attempt;
      if (valid === null) return null;
      c.failures = valid ? 0 : Math.min(c.failures + 1, 10);
      const backoff = c.failures < 3 ? 0 : Math.min(6000, 125 * 2 ** (c.failures - 3));
      c.next = this.now() + backoff;
      c.until = this.now() + 60000;
      return valid;
    } finally {
      this.#pending--;
      c.pending--;
      release();
    }
  }
}
