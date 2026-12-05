import { log } from "../log.js";
export type MirrorFn = (path: string) => Promise<Response>;

const POLL_MS = 15_000;

/** Resolves the Hedera account id behind an EVM alias, polling until the alias is funded. Never rejects on mirror errors. */
export async function waitForAccount(evm: string, deps: { mirror: MirrorFn; sleep: (ms: number) => Promise<void> }): Promise<string> {
  for (;;) {
    try {
      const res = await deps.mirror(`/api/v1/accounts/${evm}`);
      if (res.status === 200) {
        const body = (await res.json()) as { account?: unknown };
        if (typeof body.account === "string") return body.account;
      }
    } catch (err) {
      log.warn(`[tee] mirror lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await deps.sleep(POLL_MS);
  }
}
