import { afterEach, describe, expect, it, vi } from "vitest";
import { createHollowChecker } from "../../src/gateway/hollow.js";

describe("hollow checker cache", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("evicts the oldest entry past 1000 accounts", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ key: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const isHollow = createHollowChecker(() => 0);
    await isHollow("testnet", "0.0.1");
    for (let i = 2; i <= 1001; i++) await isHollow("testnet", `0.0.${i}`);
    expect(fetchMock).toHaveBeenCalledTimes(1001);
    await isHollow("testnet", "0.0.1001");
    expect(fetchMock).toHaveBeenCalledTimes(1001);
    await isHollow("testnet", "0.0.1");
    expect(fetchMock).toHaveBeenCalledTimes(1002);
  });

  it("skips the mirror for malformed account ids", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const isHollow = createHollowChecker();
    expect(await isHollow("testnet", `0.0.${"9".repeat(20)}`)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
