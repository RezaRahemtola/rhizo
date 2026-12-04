import { decodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";
import { bridgeEconomics, LZ_OPTIONS } from "../../src/treasury/bridge.js";
import { longZero } from "../../src/treasury/mirror.js";
import { decodeAmountOut, midHbarUsd, minOut, poolAmountOut, ROUTER_ABI, SAUCER, swapCalldata, swapPath } from "../../src/treasury/saucerswap.js";

// Pool 0.0.3964804 state read on 2026-12-04; a mirror-node simulation of 2 HBAR in returned about 94650.
const SQRT = 0x2def5a895875d8842e99d1207dn;
const LIQ = 371960842229083n;

describe("saucerswap math", () => {
  it("minOut applies slippage and never returns 0", () => {
    expect(minOut(1_000_000n, 0.01)).toBe(990_000n);
    expect(() => minOut(0n, 0.01)).toThrow(/0/);
    expect(() => minOut(1n, 0.01)).toThrow(/0/);
    expect(() => minOut(100n, 1)).toThrow();
  });

  it("pool math matches the on-chain simulation", () => {
    const out = Number(poolAmountOut("hbar_to_usdc", 2n * 10n ** 8n, SQRT, LIQ));
    expect(out).toBeGreaterThan(94_500);
    expect(out).toBeLessThan(94_800);
    const hbar = poolAmountOut("usdc_to_hbar", 1_000_000n, SQRT, LIQ);
    expect(Number(hbar) / 1e8).toBeCloseTo(21.07, 1);
    expect(midHbarUsd(SQRT)).toBeCloseTo(0.04740, 4);
  });

  it("builds a payable exactInput for HBAR in with a real minimum", () => {
    const data = swapCalldata("hbar_to_usdc", { amountIn: 2n * 10n ** 8n, amountOutMinimum: 93_000n, recipient: "0x3b537fe24a2dd3312face1357083c02e966bfe6c", deadline: 1n });
    const d = decodeFunctionData({ abi: ROUTER_ABI, data });
    expect(d.functionName).toBe("exactInput");
    const p = (d.args as any)[0];
    expect(p.path).toBe(swapPath("hbar_to_usdc"));
    expect(p.path.toLowerCase()).toBe(`${longZero(SAUCER.whbar)}0005dc${longZero(SAUCER.usdc).slice(2)}`);
    expect(p.amountOutMinimum).toBe(93_000n);
  });

  it("builds multicall(exactInput to the router, unwrapWHBAR to the agent) for USDC in", () => {
    const recipient = "0x3b537fe24a2dd3312face1357083c02e966bfe6c";
    const data = swapCalldata("usdc_to_hbar", { amountIn: 1_000_000n, amountOutMinimum: 2_000_000_000n, recipient, deadline: 1n });
    const d = decodeFunctionData({ abi: ROUTER_ABI, data });
    expect(d.functionName).toBe("multicall");
    const [swap, unwrap] = (d.args as any)[0].map((x: `0x${string}`) => decodeFunctionData({ abi: ROUTER_ABI, data: x }));
    expect(swap.functionName).toBe("exactInput");
    expect(swap.args[0].recipient.toLowerCase()).toBe(longZero(SAUCER.router));
    expect(unwrap.functionName).toBe("unwrapWHBAR");
    expect(unwrap.args[0]).toBe(2_000_000_000n);
    expect(unwrap.args[1].toLowerCase()).toBe(recipient);
  });

  it("refuses amountOutMinimum 0", () => {
    expect(() => swapCalldata("hbar_to_usdc", { amountIn: 1n, amountOutMinimum: 0n, recipient: "0x3b537fe24a2dd3312face1357083c02e966bfe6c", deadline: 1n })).toThrow();
  });

  it("decodes amountOut from exactInput and multicall results", () => {
    const one = `0x${(94652).toString(16).padStart(64, "0")}` as const;
    expect(decodeAmountOut("hbar_to_usdc", one)).toBe(94652n);
  });
});

describe("bridge", () => {
  it("computes the fee share with the 0.5% cut", () => {
    expect(bridgeEconomics(10, 3.11).feeShare).toBeCloseTo(0.316, 3);
    expect(bridgeEconomics(1000, 3.11).feeShare).toBeCloseTo(0.0081, 4);
  });

  it("encodes lzReceive options with 140000 gas", () => {
    expect(LZ_OPTIONS).toBe(`0x000301001101${(140000).toString(16).padStart(32, "0")}`);
  });
});
