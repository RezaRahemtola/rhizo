import { describe, expect, it } from "vitest";
import { createTransferScanner, type LinkerClient } from "../../src/base/upstream-linker.js";

function client(failAt: Set<number>) {
  const spans: number[] = [];
  let n = 0;
  const c = {
    getBlockNumber: async () => 0n,
    getBlock: async () => ({ timestamp: 0n }),
    getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) => {
      spans.push(Number(a.toBlock - a.fromBlock) + 1);
      if (failAt.has(n++)) throw new Error("rate limited");
      return [];
    },
  } as unknown as LinkerClient;
  return { c, spans };
}

const opts = (from: number, maxRequests: number) => ({ filters: [{}], from, head: 1_000_000, maxRequests, onChunk: () => {} });

describe("transfer scanner", () => {
  it("halves the range on each failure, down to 50", async () => {
    const { c, spans } = client(new Set([0, 1, 2, 3, 4, 5]));
    const scan = createTransferScanner(c, 1000);
    for (let i = 0; i < 6; i++) await expect(scan(opts(0, 1))).rejects.toThrow();
    expect(spans).toEqual([1000, 500, 250, 125, 62, 50]);
  });

  it("doubles the range after 3 consecutive successes, up to the max", async () => {
    const { c, spans } = client(new Set([0, 1, 2]));
    const scan = createTransferScanner(c, 1000);
    for (let i = 0; i < 3; i++) await expect(scan(opts(0, 1))).rejects.toThrow();
    spans.length = 0;
    await scan(opts(0, 13));
    expect(spans).toEqual([125, 125, 125, 250, 250, 250, 500, 500, 500, 1000, 1000, 1000, 1000]);
  });

  it("restarts the success count after a failure", async () => {
    const { c, spans } = client(new Set([0, 3]));
    const scan = createTransferScanner(c, 1000);
    await expect(scan(opts(0, 1))).rejects.toThrow();
    await expect(scan(opts(0, 5))).rejects.toThrow();
    spans.length = 0;
    await scan(opts(0, 4));
    // 500 -> 2 successes, fail -> 250; 3 more successes before doubling.
    expect(spans).toEqual([250, 250, 250, 500]);
  });

  it("keeps the max range when nothing fails", async () => {
    const { c, spans } = client(new Set());
    await createTransferScanner(c, 1000)(opts(0, 5));
    expect(spans).toEqual([1000, 1000, 1000, 1000, 1000]);
  });
});
