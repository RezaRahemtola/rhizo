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
