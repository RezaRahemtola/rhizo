import { describe, expect, it } from "vitest";
import { allowedBridgeToBase, allowedCreditBuyUsd, allowedSwapHbarToUsdc, allowedSwapUsdcToHbar, checkAction, DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { stateText, systemPrompt } from "../../src/agent/prompt.js";
import { fees, state } from "./fixtures.js";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const check = (a: Parameters<typeof checkAction>[0], s = state(), l = DEFAULT_LIMITS) => checkAction(a, s, l, NOW);
const reason = (r: ReturnType<typeof checkAction>) => (r.ok ? "" : r.reason);

describe("checkAction", () => {
  it("always accepts hold", () => {
    expect(check({ type: "hold", reason: "x" })).toEqual({ ok: true });
  });

  it("accepts a valid swap each way", () => {
    expect(check({ type: "swap_hbar_to_usdc", hbar: 50, reason: "" })).toEqual({ ok: true });
    expect(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" })).toEqual({ ok: true });
  });

  it("keeps the HBAR reserve", () => {
    const r = check({ type: "swap_hbar_to_usdc", hbar: 96, reason: "" });
    expect(reason(r)).toMatch(/would leave 3\.65 HBAR after the fee, reserve is 5 HBAR/);
    expect(check({ type: "swap_hbar_to_usdc", hbar: 94, reason: "" })).toEqual({ ok: true });
  });

  it("rejects when SaucerSwap and Chainlink differ by more than 2%", () => {
    const s = state({ prices: { chainlinkHbarUsd: 0.05, chainlinkUpdatedAt: null, saucerHbarUsd: 0.0515, deviation: 0.03 } });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" }, s))).toMatch(/deviates 3%/);
  });

  it("rejects without a fresh Chainlink price", () => {
    const s = state({ prices: { chainlinkHbarUsd: null, chainlinkUpdatedAt: null, saucerHbarUsd: 0.05, deviation: null } });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" }, s))).toMatch(/Chainlink/);
  });

  it("caps the swap size in USD", () => {
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 25, reason: "" }))).toMatch(/exceeds max 20 USD/);
    const s = state({ hedera: { hbar: 1000, usdc: 0 } });
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 500, reason: "" }, s))).toMatch(/25 USD exceeds/);
  });

  it("rejects a swap whose fee exceeds the share of its value", () => {
    const r = reason(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }));
    expect(r).toMatch(/swap fee ~0\.35 HBAR \(~0\.017 USD\) is 3\.5% of the 0\.5 USD swap, max 2% \(minimum swap ~0\.88 USD\); allowed now for 0\.88 to 20\.00 USDC/);
    expect(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" })).toEqual({ ok: true });
    expect(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }, state(), { ...DEFAULT_LIMITS, maxSwapGasShare: 0.05 })).toEqual({ ok: true });
  });

  it("uses the fee estimate of the swap direction", () => {
    // 2.66 HBAR * 0.05 = 0.133 USD: 2.66% of a 5 USD USDC -> HBAR swap; the HBAR -> USDC side stays at 0.35 HBAR.
    const s = state({ fees: fees({ swap_usdc_to_hbar: 2.66 }) });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 5, reason: "" }, s))).toMatch(/swap fee ~2\.66 HBAR \(~0\.133 USD\) is 2\.7% .* \(minimum swap ~6\.65 USD\)/);
    expect(check({ type: "swap_usdc_to_hbar", usdc: 7, reason: "" }, s)).toEqual({ ok: true });
    expect(check({ type: "swap_hbar_to_usdc", hbar: 20, reason: "" }, s)).toEqual({ ok: true });
  });

  describe("below the HBAR reserve", () => {
    const low = (over = {}) => state({ hedera: { hbar: 3, usdc: 30 }, fees: fees({ swap_usdc_to_hbar: 2.66 }), ...over });

    it("allows USDC -> HBAR whatever its fee share when it nets HBAR", () => {
      // 0.5 USDC buys 10 HBAR at 0.05 USD; the fee is 26.6% of the swap value.
      expect(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }, low())).toEqual({ ok: true });
    });

    it("still requires more HBAR received than the fee", () => {
      expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 0.1, reason: "" }, low()))).toMatch(/would receive ~2 HBAR for a fee of ~2\.66 HBAR/);
    });

    it("still applies the price guard", () => {
      const s = low({ prices: { chainlinkHbarUsd: 0.05, chainlinkUpdatedAt: null, saucerHbarUsd: 0.0515, deviation: 0.03 } });
      expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 0.5, reason: "" }, s))).toMatch(/deviates 3%/);
    });

    it("rejects when the account cannot pay the fee", () => {
      expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" }, low({ hedera: { hbar: 2, usdc: 30 } })))).toMatch(/fee ~2\.66 HBAR exceeds the 2 HBAR/);
    });

    it("keeps the fee share limit for HBAR -> USDC", () => {
      expect(check({ type: "swap_hbar_to_usdc", hbar: 1, reason: "" }, low()).ok).toBe(false);
    });
  });

  it("caps swaps per day", () => {
    const s = state({ counters: { swapsToday: 4, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: null } });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" }, s))).toMatch(/4 swaps today/);
  });

  it("rejects selling more USDC than held and non-positive amounts", () => {
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 19.5, reason: "" }, state({ hedera: { hbar: 100, usdc: 2 } })))).toMatch(/only 2 USDC/);
    expect(check({ type: "swap_usdc_to_hbar", usdc: 0, reason: "" }).ok).toBe(false);
    expect(check({ type: "swap_hbar_to_usdc", hbar: Number.NaN, reason: "" }).ok).toBe(false);
  });

  it("refuses a slippage limit above 1%", () => {
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 1, reason: "" }, state(), { ...DEFAULT_LIMITS, slippage: 0.05 }))).toMatch(/slippage/);
  });

  it("stakes only to a listed node not already staked to, once per day", () => {
    expect(check({ type: "stake_hbar", nodeId: 3, reason: "" })).toEqual({ ok: true });
    expect(reason(check({ type: "stake_hbar", nodeId: 2, reason: "" }))).toMatch(/not in the network node list/);
    const staked = state({ staking: { stakedNodeId: 3, pendingRewardHbar: 0, declineReward: false, stakePeriodStart: null } });
    expect(reason(check({ type: "stake_hbar", nodeId: 3, reason: "" }, staked))).toMatch(/already staked/);
    const recent = state({ counters: { swapsToday: 0, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: "2026-12-04T01:00:00.000Z" } });
    expect(reason(check({ type: "stake_hbar", nodeId: 5, reason: "" }, recent))).toMatch(/once per day/);
    const older = state({ counters: { swapsToday: 0, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: "2026-12-03T11:00:00.000Z" } });
    expect(check({ type: "stake_hbar", nodeId: 5, reason: "" }, older)).toEqual({ ok: true });
  });

  describe("bridge_to_base", () => {
    // Fixture: 100 HBAR, 30 USDC, quote 61.3 HBAR = 3.07 USD, runway 8.3 days.
    const rich = (over = {}) => state({ hedera: { hbar: 200, usdc: 500 }, baseRunwayDays: 1, ...over });
    const bridge = (usdc: number) => ({ type: "bridge_to_base" as const, usdc, reason: "" });

    it("accepts a large bridge with short runway, enough USDC and HBAR for the fee", () => {
      expect(check(bridge(400), rich())).toEqual({ ok: true });
    });

    it("rejects a fee share above 3% counting the Hedera gas, and says the minimum amount", () => {
      // 3.07 USD native + 1 HBAR gas (0.05 USD) = 3.12 USD fixed.
      expect(reason(check(bridge(10), rich()))).toMatch(/fee 61\.3 HBAR \+ ~1 HBAR gas \(~3\.12 USD\) \+ 0\.5% is 31\.7% of 10 USDC, max 3% \(minimum ~124\.8 USDC\); allowed now for 124\.80 to 500\.00 USDC/);
      expect(reason(check(bridge(400), rich({ fees: fees({ bridge_to_base: 200 }), hedera: { hbar: 500, usdc: 500 } })))).toMatch(/max 3%/);
    });

    it("allows at most one bridge per UTC day", () => {
      expect(reason(check(bridge(400), rich({ counters: { swapsToday: 0, bridgesToday: 1, lastStakeAt: null } })))).toMatch(/1 bridge today, max 1 per UTC day/);
    });

    it("mentions in-flight USDC when the runway is long enough", () => {
      expect(reason(check(bridge(400), rich({ baseRunwayDays: 5, bridgeInFlightUsdc: 398 })))).toMatch(/Base runway 5 days \(counting 398 USDC in flight\) >= 3 days/);
    });

    it("rejects when Base runway is long enough or unknown", () => {
      expect(reason(check(bridge(400), rich({ baseRunwayDays: 8.3 })))).toMatch(/Base runway 8\.3 days >= 3 days/);
      expect(reason(check(bridge(400), rich({ baseRunwayDays: null })))).toMatch(/Base runway unknown/);
    });

    it("rejects more USDC than held on Hedera", () => {
      expect(reason(check(bridge(400), rich({ hedera: { hbar: 200, usdc: 300 } })))).toMatch(/only 300 USDC on Hedera/);
    });

    it("keeps the HBAR reserve after the native fee and gas", () => {
      expect(reason(check(bridge(400), rich({ hedera: { hbar: 66, usdc: 500 } })))).toMatch(/fee 61\.3 HBAR \+ ~1 HBAR gas would leave 3\.7 HBAR, reserve is 5 HBAR/);
      expect(check(bridge(400), rich({ hedera: { hbar: 68, usdc: 500 } }))).toEqual({ ok: true });
    });

    it("rejects without a quote or with a bad amount", () => {
      expect(reason(check(bridge(400), rich({ bridge: null })))).toMatch(/no bridge quote/);
      expect(check(bridge(0), rich()).ok).toBe(false);
      expect(check(bridge(Number.NaN), rich()).ok).toBe(false);
    });
  });

  describe("buy_compute_credits", () => {
    const buy = (usd: number) => ({ type: "buy_compute_credits" as const, usd, reason: "" });
    const tee = (over: Parameters<typeof state>[0] = {}) =>
      state({ base: { usdc: 10, eth: null }, compute: { credits: 3_000_000, costPerHour: 41_666, runwayDays: 3 }, ...over });

    it("accepts a buy within the limits", () => {
      expect(check(buy(2), tee())).toEqual({ ok: true });
    });

    it("caps the buy size", () => {
      expect(reason(check(buy(6), tee()))).toMatch(/6 USD exceeds max 5 USD/);
    });

    it("allows one buy per UTC day", () => {
      expect(reason(check(buy(2), tee({ counters: { swapsToday: 0, bridgesToday: 0, creditBuysToday: 1, lastStakeAt: null } })))).toMatch(/1 credit buy today, max 1/);
    });

    it("buys only when runway is short", () => {
      expect(reason(check(buy(2), tee({ compute: { credits: 1e7, costPerHour: 41_666, runwayDays: 10 } })))).toMatch(/runway 10 days >= 7 days/);
    });

    it("rejects when compute runway is unknown", () => {
      expect(reason(check(buy(2), tee({ compute: null })))).toMatch(/compute runway unknown/);
      expect(reason(check(buy(2), tee({ compute: { credits: 0, costPerHour: 0, runwayDays: null } })))).toMatch(/compute runway unknown/);
    });

    it("keeps USDC on Base after the buy", () => {
      expect(reason(check(buy(2.5), tee({ base: { usdc: 3, eth: null } })))).toMatch(/exceeds the 2 USD allowed now \(Base USDC 3\.00 - \$1\.00 floor/);
      expect(reason(check(buy(2), tee({ base: null })))).toMatch(/Base USDC balance unknown/);
    });

    it("rejects a bad amount or one below the endpoint minimum", () => {
      expect(check(buy(0), tee()).ok).toBe(false);
      expect(check(buy(Number.NaN), tee()).ok).toBe(false);
      expect(reason(check(buy(0.001), tee()))).toMatch(/minimum 0\.005 USD/);
    });
  });
});

describe("allowedCreditBuyUsd", () => {
  const tee = (over: Parameters<typeof state>[0] = {}) =>
    state({ base: { usdc: 1.1, eth: null }, compute: { credits: 3_000_000, costPerHour: 56_000, runwayDays: 2.2 }, ...over });
  const counters = (creditBuysToday: number) => ({ swapsToday: 0, bridgesToday: 0, creditBuysToday, lastStakeAt: null });

  it("allows what the Base floor leaves", () => {
    expect(allowedCreditBuyUsd(tee())).toMatchObject({ maxUsd: 0.1 });
    expect(allowedCreditBuyUsd(tee({ base: { usdc: 50, eth: null } }))).toMatchObject({ maxUsd: 5 });
  });

  it("is not allowed with enough runway, after a buy today, or with dust above the floor", () => {
    expect(allowedCreditBuyUsd(tee({ compute: { credits: 1e7, costPerHour: 41_666, runwayDays: 7 } }))).toHaveProperty("reason", expect.stringMatching(/runway 7 days >= 7/));
    expect(allowedCreditBuyUsd(tee({ counters: counters(1) }))).toHaveProperty("reason", expect.stringMatching(/credit buy today/));
    expect(allowedCreditBuyUsd(tee({ base: { usdc: 1.003, eth: null } }))).toHaveProperty("reason");
  });

  it("is not allowed with unknown compute or Base balance", () => {
    expect(allowedCreditBuyUsd(tee({ compute: null }))).toHaveProperty("reason", "compute runway unknown");
    expect(allowedCreditBuyUsd(tee({ base: null }))).toHaveProperty("reason", "Base USDC balance unknown");
  });

  it("the tee state text states the maximum, or why no buy is allowed", () => {
    expect(stateText(tee(), DEFAULT_LIMITS, true)).toContain("below the 7-day threshold: buy credits now, up to $0.10 (Base USDC 1.10 - $1.00 floor, max $5 per buy)");
    expect(stateText(tee({ counters: counters(1) }), DEFAULT_LIMITS, true)).toContain("credit buy not allowed now: 1 credit buy today");
  });

  it("the guard rejects above the allowed amount and accepts it", () => {
    const buy = (usd: number) => ({ type: "buy_compute_credits" as const, usd, reason: "" });
    expect(reason(check(buy(5), tee()))).toMatch(/exceeds the 0\.1 USD allowed now/);
    expect(check(buy(0.1), tee())).toEqual({ ok: true });
  });
});

describe("swap and bridge allowances", () => {
  // Mainnet first cycle: 25.4276 HBAR, no USDC, swap fee 0.408 HBAR, Base runway 156 days.
  const live = (over: Parameters<typeof state>[0] = {}) =>
    state({ hedera: { hbar: 25.4276, usdc: 0 }, fees: fees({ swap_hbar_to_usdc: 0.408 }), baseRunwayDays: 156, ...over });

  it("live case: HBAR -> USDC is not worth it, the bridge is not needed", () => {
    expect(allowedSwapHbarToUsdc(live())).toEqual({ reason: "fee share 2.04% > 2% even at the full 20.01 HBAR spendable", verdict: "not worth it" });
    expect(allowedBridgeToBase(live())).toEqual({ reason: "Base runway 156 days >= 3 days", verdict: "not needed" });
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 20, reason: "" }, live()))).toBe("fee share 2.04% > 2% even at the full 20.01 HBAR spendable");
  });

  it("states the HBAR -> USDC range when allowed and the guard accepts exactly it", () => {
    const s = live({ hedera: { hbar: 40, usdc: 0 } });
    expect(allowedSwapHbarToUsdc(s)).toMatchObject({ min: 20.4, max: 34.59 });
    expect(check({ type: "swap_hbar_to_usdc", hbar: 20.4, reason: "" }, s)).toEqual({ ok: true });
    expect(check({ type: "swap_hbar_to_usdc", hbar: 34.59, reason: "" }, s)).toEqual({ ok: true });
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 20, reason: "" }, s))).toMatch(/is 2\.04% of the 20 HBAR swap, max 2%; allowed now for 20\.40 to 34\.59 HBAR \(fee ~0\.408 HBAR/);
    expect(reason(check({ type: "swap_hbar_to_usdc", hbar: 35, reason: "" }, s))).toMatch(/would leave 4\.59 HBAR after the fee, reserve is 5 HBAR; allowed now for 20\.40 to 34\.59 HBAR/);
    expect(allowedSwapHbarToUsdc(state({ hedera: { hbar: 1000, usdc: 0 } }))).toMatchObject({ min: 17.5, max: 400 });
  });

  it("USDC -> HBAR: fee share range, and below the reserve only requires netting HBAR", () => {
    expect(allowedSwapUsdcToHbar(state())).toMatchObject({ min: 0.88, max: 20 });
    const low = state({ hedera: { hbar: 3, usdc: 30 }, fees: fees({ swap_usdc_to_hbar: 2.66 }) });
    const a = allowedSwapUsdcToHbar(low);
    expect(a).toMatchObject({ min: 0.14, max: 20, basis: expect.stringMatching(/below the 5 HBAR reserve/) });
    expect(check({ type: "swap_usdc_to_hbar", usdc: 0.14, reason: "" }, low)).toEqual({ ok: true });
    expect(reason(check({ type: "swap_usdc_to_hbar", usdc: 0.13, reason: "" }, low))).toMatch(/would receive ~2\.6 HBAR for a fee of ~2\.66 HBAR; allowed now for 0\.14 to 20\.00 USDC/);
    expect(allowedSwapUsdcToHbar(state({ hedera: { hbar: 100, usdc: 0 } }))).toEqual({ reason: "no USDC on Hedera", verdict: "not allowed" });
  });

  it("is not allowed with an unknown price or after the daily swap count", () => {
    const noPx = state({ prices: { chainlinkHbarUsd: null, chainlinkUpdatedAt: null, saucerHbarUsd: 0.05, deviation: null } });
    expect(allowedSwapHbarToUsdc(noPx)).toHaveProperty("reason", "no fresh Chainlink HBAR/USD price");
    expect(allowedSwapUsdcToHbar(noPx)).toHaveProperty("reason", "no fresh Chainlink HBAR/USD price");
    const busy = state({ counters: { swapsToday: 4, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: null } });
    expect(allowedSwapHbarToUsdc(busy)).toHaveProperty("reason", "4 swaps today, max 4");
  });

  it("bridge: range from the native fee, not worth it when Hedera USDC is below the minimum", () => {
    const rich = state({ hedera: { hbar: 200, usdc: 500 }, baseRunwayDays: 1 });
    expect(allowedBridgeToBase(rich)).toMatchObject({ min: 124.8, max: 500 });
    const poor = state({ hedera: { hbar: 200, usdc: 100 }, baseRunwayDays: 1 });
    expect(allowedBridgeToBase(poor)).toMatchObject({ verdict: "not worth it", reason: expect.stringMatching(/3\.6% of the full 100 USDC on Hedera, max 3% \(minimum ~124\.8 USDC\)/) });
  });

  it("the mainnet state text has one line per action and no minimum amount phrasing", () => {
    const text = stateText(live());
    expect(text).toContain("Swap HBAR->USDC: not worth it now: fee share 2.04% > 2% even at the full 20.01 HBAR spendable");
    expect(text).toContain("Swap USDC->HBAR: not allowed now: no USDC on Hedera");
    expect(text).toContain("Bridge to Base: not needed now: Base runway 156 days >= 3 days");
    expect(text).toContain("Bridge Hedera->Base native fee (quoted 2026-12-04T12:00:00.000Z): 61.3 HBAR, plus gas and 0.5% of the amount");
    expect(text).not.toMatch(/needs at least/);
    expect(stateText(state({ hedera: { hbar: 40, usdc: 0 } }))).toMatch(/^Swap HBAR->USDC: allowed now for 17\.50 to 34\.65 HBAR \(fee ~0\.35 HBAR ≤ 2%, reserve 5 HBAR, max \$20 per swap\)$/m);
    expect(systemPrompt(DEFAULT_LIMITS)).toContain("Only call a swap or bridge tool when the state says it is allowed now, with an amount inside the stated range; otherwise do not consider it.");
  });
});
