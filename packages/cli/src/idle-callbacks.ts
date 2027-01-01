export function installIdleCallbacks(
  target: Record<string, unknown>,
  now: () => number = () => performance.now(),
  budget: () => number = () => 16,
): void {
  const schedule = target["setTimeout"] as (task: () => void, delay: number) => unknown;
  const cancel = target["clearTimeout"] as (handle: unknown) => void;
  const pending = new Map<number, unknown>();
  const key = Symbol();
  let serial = 0;
  class IdleDeadline {
    readonly #expired: boolean;
    readonly #deadline: number;
    readonly #wall: number;
    constructor(token: symbol, expired: boolean, remaining: number) {
      if (token !== key) throw new TypeError("Illegal constructor");
      this.#expired = expired;
      this.#deadline = now() + remaining;
      this.#wall = performance.now() + remaining;
    }
    get didTimeout(): boolean { return this.#expired; }
    timeRemaining(): number {
      return this.#expired ? 0 : Math.max(0, Math.min(this.#deadline - now(), this.#wall - performance.now()));
    }
    get [Symbol.toStringTag](): string { return "IdleDeadline"; }
  }
  target["IdleDeadline"] = IdleDeadline;
  target["requestIdleCallback"] = (callback: unknown, options?: { timeout?: unknown } | null): number => {
    if (typeof callback !== "function") throw new TypeError("Expected an idle callback");
    const delay = Number(options?.timeout ?? 0) >>> 0;
    const expires = delay ? now() + delay : Infinity;
    const id = ++serial;
    const deliver = () => {
      if (!pending.has(id)) return;
      const left = expires - now();
      const available = budget();
      if (left > 0 && available <= 0) {
        pending.set(id, schedule(deliver, Math.min(left, available < 0 ? 1000 : 16)));
        return;
      }
      pending.delete(id);
      callback(new IdleDeadline(key, left <= 0, Math.min(50, Math.max(0, available))));
    };
    pending.set(id, schedule(deliver, 1));
    return id;
  };
  target["cancelIdleCallback"] = (value: unknown): void => {
    const id = Number(value) >>> 0;
    const handle = pending.get(id);
    if (pending.delete(id)) cancel(handle);
  };
}
