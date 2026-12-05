import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createBaseBalanceReader } from "../../src/base/balance.js";
import { loadConfig } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import { createApp } from "../../src/gateway/app.js";

const ADDR = "0x1111111111111111111111111111111111111111";

function client(usdc: bigint, eth: bigint) {
  return { readContract: vi.fn(async () => usdc), getBalance: vi.fn(async () => eth) } as never;
}

describe("base balance reader", () => {
  it("formats balances and caches for the TTL", async () => {
    let now = 0;
    const pc = client(2_500_000n, 1_234_567_000_000_000n);
    const r = createBaseBalanceReader({ address: ADDR, publicClient: pc, now: () => now });
    expect(await r.get()).toEqual({ address: ADDR, usdc: "2.5", eth: "0.001234567", explorerUrl: `https://basescan.org/address/${ADDR}` });
    now = 30_000;
    await r.get();
    expect((pc as { getBalance: ReturnType<typeof vi.fn> }).getBalance).toHaveBeenCalledTimes(1);
    now = 61_000;
    await r.get();
    expect((pc as { getBalance: ReturnType<typeof vi.fn> }).getBalance).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good value on failure and returns null fields before any success", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 0;
    const getBalance = vi.fn().mockResolvedValueOnce(10n ** 18n).mockRejectedValue(new Error("rpc down"));
    const pc = { readContract: vi.fn(async () => 1_000_000n), getBalance } as never;
    const r = createBaseBalanceReader({ address: ADDR, publicClient: pc, now: () => now });
    expect((await r.get()).eth).toBe("1");
    now = 61_000;
    expect(await r.get()).toMatchObject({ usdc: "1", eth: "1" });

    const broken = createBaseBalanceReader({ address: ADDR, publicClient: { readContract: vi.fn().mockRejectedValue(new Error("x")), getBalance } as never });
    expect(await broken.get()).toMatchObject({ address: ADDR, usdc: null, eth: null });
    err.mockRestore();
  });

  it("re-reads on the next get after invalidate", async () => {
    const readContract = vi.fn().mockResolvedValueOnce(1_000_000n).mockResolvedValueOnce(6_000_000n);
    const r = createBaseBalanceReader({ address: ADDR, publicClient: { readContract, getBalance: vi.fn(async () => 0n) } as never, now: () => 0 });
    expect((await r.get()).usdc).toBe("1");
    expect((await r.get()).usdc).toBe("1");
    r.invalidate!();
    expect((await r.get()).usdc).toBe("6");
  });

  it("re-reads after invalidate even when a read was already in flight", async () => {
    let release!: (v: bigint) => void;
    const readContract = vi
      .fn()
      .mockImplementationOnce(() => new Promise<bigint>((r) => (release = r)))
      .mockResolvedValueOnce(6_000_000n);
    const r = createBaseBalanceReader({ address: ADDR, publicClient: { readContract, getBalance: vi.fn(async () => 0n) } as never, now: () => 0 });
    const first = r.get();
    await new Promise((res) => setTimeout(res, 0));
    r.invalidate!();
    const second = r.get();
    release(1_000_000n);
    expect((await first).usdc).not.toBeNull();
    expect((await second).usdc).toBe("6");
    expect(readContract).toHaveBeenCalledTimes(2);
  });

  it("is stale once no read succeeded for twice the TTL", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 0;
    const readContract = vi.fn().mockResolvedValueOnce(1_000_000n).mockRejectedValue(new Error("rpc down"));
    const r = createBaseBalanceReader({ address: ADDR, publicClient: { readContract, getBalance: vi.fn(async () => 0n) } as never, now: () => now });
    expect(r.stale!()).toBe(true);
    await r.get();
    expect(r.stale!()).toBe(false);
    now = 61_000;
    await r.get();
    expect(r.stale!()).toBe(false);
    now = 121_000;
    await r.get();
    expect(r.stale!()).toBe(true);
    err.mockRestore();
  });
});

describe("/api/balances", () => {
  const cfg = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, ENABLED_NETWORKS: "testnet,mainnet", HEDERA_TESTNET_ACCOUNT: "0.0.1234", HEDERA_MAINNET_ACCOUNT: "0.0.5678" });
  const app = createApp({
    cfg,
    db: openDb(":memory:"),
    upstream: vi.fn(),
    payment: (_q, _r, next) => next(),
    onSettled: () => {},
    baseBalance: createBaseBalanceReader({ address: ADDR, publicClient: client(1_000_000n, 0n) }),
  });

  it("returns base on mainnet and null on testnet", async () => {
    expect((await request(app).get("/api/balances?env=mainnet")).body.base).toMatchObject({ address: ADDR, usdc: "1", eth: "0" });
    expect((await request(app).get("/api/balances?env=testnet")).body).toEqual({ base: null });
  });
});
