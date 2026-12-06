import { describe, expect, it, vi } from "vitest";
import { createBaseUpkeep, startBaseUpkeeps, type BaseUpkeep } from "../../src/base/upkeep.js";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const ETH_USD = 2000;

type World = { usdc: number | null; eth: number | null; aToken: number; spend: number; lastTopUpAt: string | null; gas: { withdraw: number; swap: number } };

function setup(
  w: Partial<World> = {},
  over: { withdraw?: (usd: number | "all") => Promise<string>; buyEth?: () => Promise<string>; readATokenUsd?: () => Promise<number>; now?: () => number } = {},
) {
  const world: World = { usdc: 10, eth: 1 / ETH_USD, aToken: 0, spend: 0, lastTopUpAt: null, gas: { withdraw: 0.004, swap: 0.007 }, ...w };
  const logs: string[] = [];
  const withdraw = vi.fn(
    over.withdraw ??
      (async (usd: number | "all") => {
        const v = usd === "all" ? world.aToken : usd;
        world.aToken -= v;
        world.usdc = (world.usdc ?? 0) + v;
        return `withdrew ${v}`;
      }),
  );
  const buyEth = vi.fn(
    over.buyEth ??
      (async (usd: number) => {
        world.usdc = (world.usdc ?? 0) - usd;
        world.eth = (world.eth ?? 0) + usd / ETH_USD;
        return `bought ${usd}`;
      }),
  );
  const afterChange = vi.fn();
  const upkeep = createBaseUpkeep({
    readWallet: async () => ({ usdc: world.usdc, eth: world.eth }),
    readATokenUsd: over.readATokenUsd ?? (async () => world.aToken),
    ethUsd: async () => ETH_USD,
    gasUsd: async () => world.gas,
    spendPerDayUsd: () => world.spend,
    lastTopUpAt: () => world.lastTopUpAt,
    withdraw,
    buyEth,
    afterChange,
    limits: DEFAULT_LIMITS,
    log: (l) => logs.push(l),
    now: over.now ?? (() => NOW),
  });
  return { upkeep, world, withdraw, buyEth, afterChange, logs };
}

describe("base upkeep", () => {
  it("withdraws up to 30 days of spend when the wallet is under the $2 floor", async () => {
    const { upkeep, withdraw, buyEth, afterChange } = setup({ usdc: 1.5, aToken: 20, spend: 0.5 });
    await upkeep.tick();
    expect(withdraw).toHaveBeenCalledExactlyOnceWith(30 * 0.5 - 1.5);
    expect(buyEth).not.toHaveBeenCalled();
    expect(afterChange).toHaveBeenCalled();
  });

  it("does nothing at or above the floor", async () => {
    for (const usdc of [2, 3]) {
      const { upkeep, withdraw, buyEth } = setup({ usdc, aToken: 20, spend: 0.1 });
      await upkeep.tick();
      expect(withdraw).not.toHaveBeenCalled();
      expect(buyEth).not.toHaveBeenCalled();
    }
  });

  it("withdraws to the floor plus the buffer when there is no spend", async () => {
    const { upkeep, withdraw } = setup({ usdc: 1.5, aToken: 20, spend: 0 });
    await upkeep.tick();
    expect(withdraw).toHaveBeenCalledExactlyOnceWith(2.5);
  });

  it("small spend: a sale after a deposit triggers no withdraw; under the floor it refills to floor + buffer", async () => {
    // spend 0.01/day: 30 d = 0.3 USD; a deposit leaves 4 USD on Base, a 0.05 USD sale cost takes it to 3.95.
    const above = setup({ usdc: 3.95, aToken: 12, spend: 0.01 });
    await above.upkeep.tick();
    expect(above.withdraw).not.toHaveBeenCalled();
    const below = setup({ usdc: 1.95, aToken: 12, spend: 0.01 });
    await below.upkeep.tick();
    expect(below.withdraw).toHaveBeenCalledOnce();
    expect(below.world.usdc).toBeGreaterThanOrEqual(4);
  });

  it("withdraws the whole aToken balance when less than a cent would remain", async () => {
    const { upkeep, withdraw } = setup({ usdc: 1.5, aToken: 2.505, spend: 0 });
    await upkeep.tick();
    expect(withdraw).toHaveBeenCalledExactlyOnceWith("all");
  });

  it("caps the withdraw at the aToken balance", async () => {
    const { upkeep, withdraw } = setup({ usdc: 1, aToken: 3, spend: 0.1 });
    await upkeep.tick();
    expect(withdraw).toHaveBeenCalledExactlyOnceWith("all");
  });

  it("buys $1 of ETH below $0.10 of ETH, then needs no withdraw", async () => {
    const { upkeep, withdraw, buyEth, afterChange } = setup({ usdc: 10, eth: 0.05 / ETH_USD, aToken: 20 });
    await upkeep.tick();
    expect(buyEth).toHaveBeenCalledExactlyOnceWith(1);
    expect(withdraw).not.toHaveBeenCalled();
    expect(afterChange).toHaveBeenCalled();
  });

  it("re-reads the wallet after the ETH buy before the withdraw check", async () => {
    const { upkeep, withdraw, buyEth } = setup({ usdc: 2.5, eth: 0.05 / ETH_USD, aToken: 20, spend: 0 });
    await upkeep.tick();
    expect(buyEth).toHaveBeenCalledOnce();
    expect(withdraw).toHaveBeenCalledExactlyOnceWith(2.5);
  });

  it("buys no ETH within 24 h of the last auto top-up", async () => {
    const { upkeep, buyEth } = setup({ eth: 0.05 / ETH_USD, lastTopUpAt: new Date(NOW - 3 * 3600_000).toISOString() });
    await upkeep.tick();
    expect(buyEth).not.toHaveBeenCalled();
  });

  it("buys ETH again 24 h after the last auto top-up", async () => {
    const { upkeep, buyEth } = setup({ eth: 0.05 / ETH_USD, lastTopUpAt: new Date(NOW - 25 * 3600_000).toISOString() });
    await upkeep.tick();
    expect(buyEth).toHaveBeenCalledOnce();
  });

  it("buys no ETH with under $1 of wallet USDC", async () => {
    const { upkeep, buyEth } = setup({ usdc: 0.9, eth: 0.05 / ETH_USD });
    await upkeep.tick();
    expect(buyEth).not.toHaveBeenCalled();
  });

  it("warns and calls nothing when ETH cannot pay the swap gas", async () => {
    const { upkeep, withdraw, buyEth, logs } = setup({ usdc: 1.5, aToken: 20, eth: 0.005 / ETH_USD, gas: { withdraw: 0.004, swap: 0.007 } });
    const out = await upkeep.tick();
    expect(buyEth).not.toHaveBeenCalled();
    expect(withdraw).not.toHaveBeenCalled();
    expect(logs.join("\n")).toMatch(/WARN.*cannot pay gas for the ETH top-up/);
    expect(out.join("\n")).toMatch(/cannot pay gas for the ETH top-up/);
  });

  it("warns and skips the withdraw when ETH is under twice its gas", async () => {
    const { upkeep, withdraw, logs } = setup({ usdc: 1.5, aToken: 20, eth: 0.15 / ETH_USD, gas: { withdraw: 0.1, swap: 0.007 } });
    await upkeep.tick();
    expect(withdraw).not.toHaveBeenCalled();
    expect(logs.join("\n")).toMatch(/WARN.*withdraw/);
  });

  it("runs one withdraw for two concurrent ticks", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { upkeep, withdraw } = setup({ usdc: 1.5, aToken: 20, spend: 0.1 }, { withdraw: async () => (await gate, "ok") });
    const a = upkeep.tick();
    const b = upkeep.tick();
    release();
    await Promise.all([a, b]);
    expect(withdraw).toHaveBeenCalledOnce();
  });

  it("resolves and logs an ALERT when the withdraw throws", async () => {
    const { upkeep, logs } = setup({ usdc: 1.5, aToken: 20 }, { withdraw: async () => Promise.reject(new Error("reverted")) });
    await expect(upkeep.tick()).resolves.toBeInstanceOf(Array);
    expect(logs.join("\n")).toMatch(/ALERT.*reverted/);
  });

  it("resolves and logs an ALERT when the ETH buy throws", async () => {
    const { upkeep, logs } = setup({ eth: 0.05 / ETH_USD }, { buyEth: async () => Promise.reject(new Error("quote deviates")) });
    await expect(upkeep.tick()).resolves.toBeInstanceOf(Array);
    expect(logs.join("\n")).toMatch(/ALERT.*quote deviates/);
  });

  it("backs off 30 min after a failed withdraw", async () => {
    let t = NOW;
    const { upkeep, withdraw, logs } = setup({ usdc: 1.5, aToken: 20 }, { withdraw: async () => Promise.reject(new Error("reverted")), now: () => t });
    await upkeep.tick();
    t += 29 * 60_000;
    await upkeep.tick();
    expect(withdraw).toHaveBeenCalledOnce();
    expect(logs.join("\n")).toMatch(/withdraw failed .*retry after/);
    t += 2 * 60_000;
    await upkeep.tick();
    expect(withdraw).toHaveBeenCalledTimes(2);
  });

  it("backs off 30 min after a failed ETH buy, and still runs the withdraw check", async () => {
    let t = NOW;
    const { upkeep, buyEth, withdraw } = setup(
      { usdc: 1.5, aToken: 20, eth: 0.05 / ETH_USD },
      { buyEth: async () => Promise.reject(new Error("quote deviates")), withdraw: async () => "ok", now: () => t },
    );
    await upkeep.tick();
    t += 10 * 60_000;
    await upkeep.tick();
    expect(buyEth).toHaveBeenCalledOnce();
    expect(withdraw).toHaveBeenCalledTimes(2);
    t += 21 * 60_000;
    await upkeep.tick();
    expect(buyEth).toHaveBeenCalledTimes(2);
  });

  it("logs the cannot-pay-gas WARN at most once per hour", async () => {
    let t = NOW;
    const { upkeep, logs } = setup({ eth: 0.005 / ETH_USD }, { now: () => t });
    const warns = () => logs.filter((l) => /cannot pay gas for the ETH top-up/.test(l)).length;
    await upkeep.tick();
    t += 30 * 60_000;
    await upkeep.tick();
    expect(warns()).toBe(1);
    t += 31 * 60_000;
    await upkeep.tick();
    expect(warns()).toBe(2);
  });

  it("calls nothing when a read fails or the wallet balance is unknown", async () => {
    const failing = setup({ usdc: 1.5, aToken: 20, eth: 0.05 / ETH_USD }, { readATokenUsd: async () => Promise.reject(new Error("rpc down")) });
    await expect(failing.upkeep.tick()).resolves.toBeInstanceOf(Array);
    expect(failing.withdraw).not.toHaveBeenCalled();
    expect(failing.buyEth).not.toHaveBeenCalled();
    const unknown = setup({ usdc: null, aToken: 20, eth: 0.05 / ETH_USD });
    await unknown.upkeep.tick();
    expect(unknown.withdraw).not.toHaveBeenCalled();
    expect(unknown.buyEth).not.toHaveBeenCalled();
  });

  it("withdraws what a need above the wallet requires, plus a margin, even above the floor", async () => {
    const { upkeep, withdraw, world } = setup({ usdc: 3, aToken: 10, spend: 0 });
    await upkeep.tick({ needUsd: 6 });
    expect(withdraw).toHaveBeenCalledExactlyOnceWith(3.1);
    expect(world.usdc).toBeGreaterThanOrEqual(6);
  });

  it("withdraws the larger of the need and the floor refill", async () => {
    const { upkeep, withdraw } = setup({ usdc: 1.5, aToken: 20, spend: 0.5 });
    await upkeep.tick({ needUsd: 3 });
    expect(withdraw).toHaveBeenCalledExactlyOnceWith(13.5);
  });

  it("needs no withdraw when the wallet covers the need", async () => {
    const { upkeep, withdraw } = setup({ usdc: 6, aToken: 10, spend: 0 });
    await upkeep.tick({ needUsd: 6 });
    expect(withdraw).not.toHaveBeenCalled();
  });

  it("withdraws all when the need leaves less than a cent in Aave", async () => {
    const { upkeep, withdraw } = setup({ usdc: 3, aToken: 3.105, spend: 0 });
    await upkeep.tick({ needUsd: 6 });
    expect(withdraw).toHaveBeenCalledExactlyOnceWith("all");
  });

  it("ignores a need that wallet + Aave cannot cover, and keeps the floor rule", async () => {
    const above = setup({ usdc: 3, aToken: 10, spend: 0 });
    await above.upkeep.tick({ needUsd: 13.5 });
    expect(above.withdraw).not.toHaveBeenCalled();
    const below = setup({ usdc: 1.5, aToken: 10, spend: 0 });
    await below.upkeep.tick({ needUsd: 1000 });
    expect(below.withdraw).toHaveBeenCalledExactlyOnceWith(2.5);
  });

  it("a need-driven withdraw honours the gas skip and the failure backoff", async () => {
    const gasless = setup({ usdc: 3, aToken: 10, eth: 0.15 / ETH_USD, gas: { withdraw: 0.1, swap: 0.007 } });
    await gasless.upkeep.tick({ needUsd: 6 });
    expect(gasless.withdraw).not.toHaveBeenCalled();
    const failing = setup({ usdc: 3, aToken: 10 }, { withdraw: async () => Promise.reject(new Error("reverted")) });
    await failing.upkeep.tick({ needUsd: 6 });
    await failing.upkeep.tick({ needUsd: 6 });
    expect(failing.withdraw).toHaveBeenCalledOnce();
  });

  it("a need arriving during a floor-only run gets a run of its own after it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { upkeep, withdraw, world } = setup({ usdc: 3, aToken: 10, spend: 0 }, {
      withdraw: async (usd) => {
        await gate;
        world.aToken -= usd as number;
        world.usdc! += usd as number;
        return "ok";
      },
    });
    const timer = upkeep.tick();
    const a = upkeep.tick({ needUsd: 5 });
    const b = upkeep.tick({ needUsd: 6 });
    release();
    await Promise.all([timer, a, b]);
    expect(withdraw).toHaveBeenCalledExactlyOnceWith(3.1);
  });

  it("start ticks on the interval until stopped", async () => {
    vi.useFakeTimers();
    try {
      const { upkeep, withdraw } = setup({ usdc: 1.5, aToken: 1000, spend: 0 }, { withdraw: async () => "ok" });
      const stop = upkeep.start(1000);
      await vi.advanceTimersByTimeAsync(0);
      expect(withdraw).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(withdraw).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(withdraw).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startBaseUpkeeps", () => {
  const fake = () => {
    const stop = vi.fn();
    const u: BaseUpkeep = { tick: vi.fn(async () => []), start: vi.fn(() => stop) };
    return { u, stop };
  };

  it("starts every runtime upkeep when not in dry run, agent enabled or not, and returns the tick", () => {
    const a = fake();
    const r = startBaseUpkeeps([{ env: "mainnet", runtime: { upkeep: a.u } }, { env: "testnet", runtime: {} }], { dryRun: false }, () => {});
    expect(a.u.start).toHaveBeenCalledOnce();
    expect(r.tick).toBe(a.u.tick);
    r.stop();
    expect(a.stop).toHaveBeenCalledOnce();
  });

  it("starts nothing and offers no tick in dry run", () => {
    const a = fake();
    const r = startBaseUpkeeps([{ env: "mainnet", runtime: { upkeep: a.u } }], { dryRun: true }, () => {});
    expect(a.u.start).not.toHaveBeenCalled();
    expect(r.tick).toBeUndefined();
  });
});
