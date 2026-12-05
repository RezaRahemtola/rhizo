/** Runs calls one at a time in call order; a rejected call does not block the next. */
export type BaseTxQueue = <T>(fn: () => Promise<T>) => Promise<T>;

/** One queue per Base key: executors sharing it never send concurrently, so their nonces never clash. */
export function createBaseTxQueue(): BaseTxQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** Runs one send with the account's next nonce; must be called inside the key's tx queue. */
export type BaseNonces = <T>(send: (nonce: number) => Promise<T>) => Promise<T>;

/**
 * Nonces kept locally per Base key: the load-balanced RPC can serve a node that has not seen the last tx yet.
 * `read` (pending nonce) runs once, then after any failed send, since a failed send may or may not have used its nonce.
 */
export function createBaseNonces(read: () => Promise<number>): BaseNonces {
  let next: number | null = null;
  return async <T>(send: (nonce: number) => Promise<T>): Promise<T> => {
    const nonce = next ?? (await read());
    try {
      const out = await send(nonce);
      next = nonce + 1;
      return out;
    } catch (e) {
      next = null;
      throw e;
    }
  };
}
