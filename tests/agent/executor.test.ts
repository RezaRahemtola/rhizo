import { beforeEach, describe, expect, it } from "vitest";
import { decodeFunctionData, encodeFunctionResult, getAddress } from "viem";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { createTreasuryExecutor, type HederaOps, type TreasuryDeps } from "../../src/agent/tools.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertEntry, listEntries } from "../../src/db/ledger.js";
import { lastGasUsed } from "../../src/db/gas.js";
import { BASE_EID, BRIDGE_ABI, ETA_BRIDGE, ETA_BRIDGE_ID, LZ_OPTIONS } from "../../src/treasury/bridge.js";
import { ROUTER_ABI, SAUCER } from "../../src/treasury/saucerswap.js";

const EVM = "0x00000000000000000000000000000000000000aa";
const RECEIVER = "0x3b537fe24a2dd3312face1357083c02e966bfe6c";
const FEE = 6_130_000_000n; // 61.3 HBAR in tinybars

let db: Db;
let events: string[];
let simBodies: any[];
beforeEach(() => {
  db = openDb(":memory:");
  events = [];
  simBodies = [];
});

const multicallResult = (out: bigint) =>
  encodeFunctionResult({ abi: ROUTER_ABI, functionName: "multicall", result: [encodeFunctionResult({ abi: ROUTER_ABI, functionName: "exactInput", result: out })] });

function setup(opts: { hbar?: number; usdcAtomic?: bigint; simFails?: boolean; executeFails?: boolean; feeTinybar?: bigint; liquidity?: bigint; price?: number } = {}) {
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (String(url).includes("/api/v1/accounts/")) {
      return new Response(
        JSON.stringify({ evm_address: EVM, balance: { balance: (opts.hbar ?? 200) * 1e8, tokens: [{ token_id: SAUCER.usdc, balance: Number(opts.usdcAtomic ?? 500_000_000n) }] } }),
      );
    }
    const body = JSON.parse(String(init?.body));
    if (body.estimate) {
      events.push("estimate");
      return new Response(JSON.stringify({ result: "0x493e0" }));
    }
    events.push("simulate");
    simBodies.push(body);
    if (opts.simFails) return new Response(JSON.stringify({ _status: { messages: [{ message: "CONTRACT_REVERT_EXECUTED" }] } }), { status: 400 });
    return new Response(JSON.stringify({ result: body.to === ETA_BRIDGE ? `0x${"00".repeat(128)}` : multicallResult(19_900_000_000n) }));
  }) as unknown as typeof fetch;
  const ops: HederaOps = {
    stake: async (n) => (events.push(`stake:${n}`), "0.0.1@1.1"),
    approveToken: async (token, spender, amount) => (events.push(`approve:${token}:${spender}:${amount}`), "0.0.1@2.2"),
    contractExecute: async (p) => {
      events.push(`execute:${p.contractId}:${p.payableTinybar ?? "-"}`);
      if (opts.executeFails) throw new Error("CONTRACT_REVERT_EXECUTED");
      return { txId: "0.0.1@3.3", result: p.contractId === SAUCER.router ? multicallResult(19_950_000_000n) : undefined, gasUsed: p.contractId === SAUCER.router ? 898_204 : 318_908 };
    },
  };
  const deps: TreasuryDeps = {
    db,
    env: "mainnet",
    ops,
    account: "0.0.1",
    chainlink: async () => ({ price: opts.price ?? 0.05, updatedAt: 0 }),
    limits: DEFAULT_LIMITS,
    mirror: { fetchImpl },
    quote: async (dir, amountIn) => {
      events.push("quote");
      // 0.05 USD per HBAR either way.
      return { amountIn, amountOut: dir === "usdc_to_hbar" ? amountIn * 2000n : amountIn / 2000n, source: "pool" };
    },
    baseReceiver: RECEIVER,
    quoteBridgeFee: async () => (events.push("bridge-quote"), opts.feeTinybar ?? FEE),
    bridgeLiquidity: async () => opts.liquidity ?? 10_000_000_000n,
    log: () => {},
  };
  return createTreasuryExecutor(deps);
}

const routerApprove = (amount: bigint) => `approve:${SAUCER.usdc}:${SAUCER.router}:${amount}`;
const bridgeApprove = (amount: bigint) => `approve:${SAUCER.usdc}:${ETA_BRIDGE_ID}:${amount}`;

describe("USDC -> HBAR swap", () => {
  it("checks the quote first, approves exactly the amount, simulates, then executes; no revoke after success", async () => {
    const out = await setup()({ type: "swap_usdc_to_hbar", usdc: 10, reason: "" }, { decisionId: 7 });
    expect(events).toEqual(["quote", routerApprove(10_000_000n), "simulate", "estimate", `execute:${SAUCER.router}:-`]);
    expect(out).toMatch(/10 USDC -> 199\.5 HBAR, tx 0\.0\.1@3\.3/);
    expect(listEntries(db, "mainnet", 10, 0)[0]).toMatchObject({ kind: "swap", asset: "HBAR", decisionId: 7 });
    expect(lastGasUsed(db, "swap_usdc_to_hbar")).toBe(898_204);
  });

  it("revokes the allowance when the simulation fails and never executes", async () => {
    await expect(setup({ simFails: true })({ type: "swap_usdc_to_hbar", usdc: 10, reason: "" }, { decisionId: 1 })).rejects.toThrow(/CONTRACT_REVERT_EXECUTED/);
    expect(events).toEqual(["quote", routerApprove(10_000_000n), "simulate", routerApprove(0n)]);
    expect(listEntries(db, "mainnet", 10, 0)).toHaveLength(0);
  });

  it("revokes the allowance when the swap transaction fails", async () => {
    await expect(setup({ executeFails: true })({ type: "swap_usdc_to_hbar", usdc: 10, reason: "" }, { decisionId: 1 })).rejects.toThrow();
    expect(events.at(-1)).toBe(routerApprove(0n));
  });

  it("approves nothing when a pre-check fails", async () => {
    await expect(setup({ price: 0.06 })({ type: "swap_usdc_to_hbar", usdc: 10, reason: "" }, { decisionId: 1 })).rejects.toThrow(/deviates/);
    await expect(setup({ usdcAtomic: 5_000_000n })({ type: "swap_usdc_to_hbar", usdc: 10, reason: "" }, { decisionId: 1 })).rejects.toThrow(/only 5\.000000 USDC/);
    expect(events.filter((e) => e.startsWith("approve"))).toEqual([]);
  });

  it("sends no allowance for HBAR -> USDC", async () => {
    await setup()({ type: "swap_hbar_to_usdc", hbar: 20, reason: "" }, { decisionId: 1 }).catch(() => undefined);
    expect(events.filter((e) => e.startsWith("approve"))).toEqual([]);
  });
});

describe("bridge to Base", () => {
  const bridge = { type: "bridge_to_base" as const, usdc: 400, reason: "" };

  it("approves exactly the amount to the bridge, simulates with the fee as value, then executes payable", async () => {
    const out = await setup()(bridge, { decisionId: 9 });
    expect(events).toEqual(["bridge-quote", bridgeApprove(400_000_000n), "simulate", "estimate", `execute:${ETA_BRIDGE_ID}:${FEE}`]);
    const sim = simBodies[0];
    expect(sim).toMatchObject({ from: EVM, to: ETA_BRIDGE, value: Number(FEE) });
    const call = decodeFunctionData({ abi: BRIDGE_ABI, data: sim.data });
    expect(call.functionName).toBe("bridgeTokens");
    expect(call.args).toEqual(["USDC", 400_000_000n, getAddress(RECEIVER), BASE_EID, LZ_OPTIONS]);
    expect(out).toMatch(/bridged 400\.000000 USDC to Base 0x3b53.*fee 61\.30 HBAR/);
    const row = listEntries(db, "mainnet", 10, 0)[0]!;
    // 61.3 HBAR * 0.05 + 0.5% of 400
    expect(row).toMatchObject({ kind: "bridge", chain: "hedera", asset: "USDC", amount: "-400.000000", counterparty: RECEIVER, txId: "0.0.1@3.3", decisionId: 9 });
    expect(row.usdValue).toBeCloseTo(-5.065, 6);
    expect(row.note).toMatch(/61\.3000 HBAR/);
    expect(lastGasUsed(db, "bridge_to_base")).toBe(318_908);
  });

  it("refuses a second bridge on the same UTC day before any approval", async () => {
    insertEntry(db, { env: "mainnet", kind: "bridge", chain: "hedera", asset: "USDC", amount: "-400.000000", usdValue: -5 });
    await expect(setup()(bridge, { decisionId: 1 })).rejects.toThrow(/1 bridge already ran today, max 1 per UTC day/);
    expect(events.filter((e) => e.startsWith("approve") || e.startsWith("execute"))).toEqual([]);
  });

  it("revokes the allowance when the simulation fails", async () => {
    await expect(setup({ simFails: true })(bridge, { decisionId: 1 })).rejects.toThrow();
    expect(events).toEqual(["bridge-quote", bridgeApprove(400_000_000n), "simulate", bridgeApprove(0n)]);
  });

  it("refuses before any approval on a fresh fee share over 3%, thin liquidity, low HBAR or missing USDC", async () => {
    await expect(setup({ feeTinybar: 30_000_000_000n })(bridge, { decisionId: 1 })).rejects.toThrow(/fee share .* > 3%/);
    await expect(setup({ liquidity: 100_000_000n })(bridge, { decisionId: 1 })).rejects.toThrow(/Base side of the bridge holds only 100\.000000 USDC/);
    await expect(setup({ hbar: 66 })(bridge, { decisionId: 1 })).rejects.toThrow(/reserve is 5 HBAR/);
    await expect(setup({ usdcAtomic: 1_000_000n })(bridge, { decisionId: 1 })).rejects.toThrow(/only 1\.000000 USDC/);
    expect(events.filter((e) => e.startsWith("approve") || e.startsWith("execute"))).toEqual([]);
  });
});
