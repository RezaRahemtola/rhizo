import { beforeEach, describe, expect, it } from "vitest";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getAddress } from "viem";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { createTreasuryExecutor, runBaseDefi, type BaseDefi, type HederaOps, type TreasuryDeps } from "../../src/agent/tools.js";
import { lpBasisUsd } from "../../src/db/defi.js";
import { longZero, MIRROR_BASE } from "../../src/treasury/mirror.js";
import { ROUTER_V1_ABI, SAUCER_V1 } from "../../src/treasury/saucerswap-v1.js";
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
    associateToken: async (t) => (events.push(`associate:${t}`), "0.0.1@4.4"),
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

describe("SaucerSwap V1 LP", () => {
  const V1 = SAUCER_V1.mainnet;
  const word = (n: bigint | number) => encodeAbiParameters([{ type: "uint256" }], [BigInt(n)]).slice(2);
  const addr = (id: string) => `0x${longZero(id).slice(2).padStart(64, "0")}`;
  // 1000 USDC / 20000 HBAR: 0.05 USD per HBAR; 1e9 LP tokens.
  const RES_USDC = 1_000_000_000n;
  const RES_TINYBAR = 2_000_000_000_000n;
  const SUPPLY = 1_000_000_000n;

  function lpSetup(o: { lpHeld?: bigint; price?: number; executeFails?: boolean; hbar?: number; env?: "mainnet" | "testnet"; urls?: string[] } = {}) {
    const env = o.env ?? "mainnet";
    const V1 = SAUCER_V1[env];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      o.urls?.push(u);
      const json = (b: unknown) => new Response(JSON.stringify(b));
      if (u.endsWith("/api/v1/contracts/call")) {
        const body = JSON.parse(String(init?.body));
        if (body.to === longZero(V1.pair)) {
          if (body.data.startsWith("0x0902f1ac")) return json({ result: `0x${word(RES_USDC)}${word(RES_TINYBAR)}${word(1)}` });
          if (body.data.startsWith("0x0dfe1681")) return json({ result: addr(V1.usdc) });
          if (body.data.startsWith("0x5fcbd285")) return json({ result: addr(V1.lpToken) });
        }
        if (body.estimate) return (events.push("estimate"), json({ result: "0x493e0" }));
        events.push("simulate");
        simBodies.push(body);
        return json({ result: "0x" });
      }
      if (u.includes(`/api/v1/tokens/${V1.lpToken}`)) return json({ total_supply: SUPPLY.toString() });
      if (u.includes("/api/v1/accounts/0.0.1/tokens")) {
        return json({ tokens: o.lpHeld === undefined ? [] : [{ token_id: V1.lpToken, balance: Number(o.lpHeld) }] });
      }
      if (u.includes("/api/v1/accounts/0.0.1")) {
        return json({ evm_address: EVM, balance: { balance: (o.hbar ?? 500) * 1e8, tokens: [{ token_id: V1.usdc, balance: 50_000_000 }] } });
      }
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const ops: HederaOps = {
      stake: async () => "x",
      associateToken: async (t) => (events.push(`associate:${t}`), "0.0.1@4.4"),
      approveToken: async (token, spender, amount) => (events.push(`approve:${token}:${spender}:${amount}`), "0.0.1@2.2"),
      contractExecute: async (p) => {
        events.push(`execute:${p.contractId}:${p.payableTinybar ?? "-"}`);
        if (o.executeFails) throw new Error("CONTRACT_REVERT_EXECUTED");
        const fn = decodeFunctionData({ abi: ROUTER_V1_ABI, data: p.data }).functionName;
        const result =
          fn === "addLiquidityETH"
            ? encodeFunctionResult({ abi: ROUTER_V1_ABI, functionName: "addLiquidityETH", result: [10_000_000n, 20_000_000_000n, 10_000_000n] })
            : encodeFunctionResult({ abi: ROUTER_V1_ABI, functionName: "removeLiquidityETH", result: [5_100_000n, 10_000_000_000n] });
        return { txId: "0.0.1@3.3", result, gasUsed: fn === "addLiquidityETH" ? 230_000 : 280_000 };
      },
    };
    return createTreasuryExecutor({
      db,
      env,
      ops,
      account: "0.0.1",
      chainlink: async () => ({ price: o.price ?? 0.05, updatedAt: 0 }),
      limits: DEFAULT_LIMITS,
      mirror: { fetchImpl },
      log: () => {},
    });
  }
  const rows = () => listEntries(db, "mainnet", 20, 0).reverse();

  it("lpAdd approves exact USDC, pays ratio-matched HBAR, books two transfers", async () => {
    const out = await lpSetup()({ type: "saucerswap_add_liquidity", usd: 10, reason: "" }, { decisionId: 4 });
    expect(events).toEqual([`associate:${V1.lpToken}`, `approve:${V1.usdc}:${V1.router}:10000000`, "simulate", "estimate", `execute:${V1.router}:20000000000`]);
    expect(simBodies[0]).toMatchObject({ from: EVM, to: longZero(V1.router), value: 20_000_000_000 });
    const call = decodeFunctionData({ abi: ROUTER_V1_ABI, data: simBodies[0].data });
    expect(call.functionName).toBe("addLiquidityETH");
    expect(call.args.slice(1, 4)).toEqual([10_000_000n, 9_900_000n, 19_800_000_000n]);
    const [usdc, hbar] = rows();
    expect(usdc).toMatchObject({ kind: "transfer", chain: "hedera", asset: "USDC", amount: "-10.000000", usdValue: -10, counterparty: V1.pair, decisionId: 4 });
    expect(hbar).toMatchObject({ kind: "transfer", chain: "hedera", asset: "HBAR", amount: "-200.00000000", counterparty: V1.pair });
    expect(hbar!.usdValue).toBeCloseTo(-10, 6);
    expect(usdc!.note).toMatch(/10000000 LP/);
    expect(lpBasisUsd(db, "mainnet", V1.pair)).toBeCloseTo(20, 6);
    expect(lastGasUsed(db, "lp_add")).toBe(230_000);
    expect(out).toMatch(/0\.0\.1@3\.3/);
  });

  it("lpAdd skips the association when the LP token is already associated", async () => {
    await lpSetup({ lpHeld: 0n })({ type: "saucerswap_add_liquidity", usd: 10, reason: "" }, { decisionId: 4 });
    expect(events.filter((e) => e.startsWith("associate"))).toEqual([]);
  });

  it("lpAdd keeps the HBAR reserve after association, approve and gas fees", async () => {
    // 200 HBAR goes in; at 0.05 USD/HBAR: association ~1 HBAR, approve ~1.06 HBAR, gas ~0.52 HBAR.
    const add = (o: { lpHeld?: bigint; hbar: number }) => lpSetup(o)({ type: "saucerswap_add_liquidity", usd: 10, reason: "" }, { decisionId: 1 });
    await expect(add({ hbar: 206 })).rejects.toThrow(/reserve is 5 HBAR/);
    await expect(add({ hbar: 207 })).rejects.toThrow(/reserve is 5 HBAR/);
    await expect(add({ lpHeld: 0n, hbar: 206 })).rejects.toThrow(/reserve is 5 HBAR/);
    expect(events).toEqual([]);
    await add({ lpHeld: 0n, hbar: 207 });
    expect(events.at(-1)).toMatch(/^execute:/);
  });

  it("lpAdd on testnet reads only the testnet mirror", async () => {
    const urls: string[] = [];
    await lpSetup({ env: "testnet", urls })({ type: "saucerswap_add_liquidity", usd: 10, reason: "" }, { decisionId: 1 });
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.startsWith(MIRROR_BASE.testnet))).toBe(true);
  });

  it("lpAdd refuses when pair price deviates >2% from Chainlink", async () => {
    await expect(lpSetup({ price: 0.052 })({ type: "saucerswap_add_liquidity", usd: 10, reason: "" }, { decisionId: 1 })).rejects.toThrow(/deviates/);
    expect(events).toEqual([]);
  });

  it("lpAdd revokes the USDC allowance when the call fails", async () => {
    await expect(lpSetup({ lpHeld: 0n, executeFails: true })({ type: "saucerswap_add_liquidity", usd: 10, reason: "" }, { decisionId: 1 })).rejects.toThrow();
    expect(events.at(-1)).toBe(`approve:${V1.usdc}:${V1.router}:0`);
    expect(rows()).toHaveLength(0);
  });

  it("lpRemove approves exact LP, books transfers at basis and signed yield", async () => {
    const basis = (asset: string, amount: string) =>
      insertEntry(db, { env: "mainnet", kind: "transfer", chain: "hedera", asset, amount, usdValue: -10, counterparty: V1.pair });
    basis("USDC", "-10.000000");
    basis("HBAR", "-200.00000000");
    // 1% of the pair: 10 USDC + 200 HBAR; half of it is 5 USDC + 100 HBAR.
    await lpSetup({ lpHeld: 10_000_000n })({ type: "saucerswap_remove_liquidity", share: 0.5, reason: "" }, { decisionId: 5 });
    expect(events).toEqual([`approve:${V1.lpToken}:${V1.router}:5000000`, "simulate", "estimate", `execute:${V1.router}:-`]);
    const call = decodeFunctionData({ abi: ROUTER_V1_ABI, data: simBodies[0].data });
    expect(call.functionName).toBe("removeLiquidityETH");
    expect(call.args.slice(1, 4)).toEqual([5_000_000n, 4_950_000n, 9_900_000_000n]);
    const added = rows().slice(2);
    const transfers = added.filter((r) => r.kind === "transfer");
    expect(transfers.map((r) => [r.asset, r.amount])).toEqual([
      ["USDC", "5.100000"],
      ["HBAR", "100.00000000"],
    ]);
    expect(transfers.reduce((t, r) => t + r.usdValue, 0)).toBeCloseTo(10, 6);
    const y = added.find((r) => r.kind === "yield")!;
    expect(y).toMatchObject({ chain: "hedera", counterparty: V1.pair, decisionId: 5 });
    expect(y.usdValue).toBeCloseTo(0.1, 6);
    expect(lpBasisUsd(db, "mainnet", V1.pair)).toBeCloseTo(10, 6);
    expect(lastGasUsed(db, "lp_remove")).toBe(280_000);
  });

  it("lpRemove books a negative yield when the position lost value", async () => {
    insertEntry(db, { env: "mainnet", kind: "transfer", chain: "hedera", asset: "USDC", amount: "-30.000000", usdValue: -30, counterparty: V1.pair });
    await lpSetup({ lpHeld: 10_000_000n })({ type: "saucerswap_remove_liquidity", share: 1, reason: "" }, { decisionId: 5 });
    expect(events[0]).toBe(`approve:${V1.lpToken}:${V1.router}:10000000`);
    // Out 5.1 USDC + 100 HBAR = 10.1 USD against a 30 USD basis.
    expect(rows().find((r) => r.kind === "yield")!.usdValue).toBeCloseTo(-19.9, 6);
    expect(lpBasisUsd(db, "mainnet", V1.pair)).toBeCloseTo(0, 6);
  });

  it("lpRemove revokes the LP allowance on failure and refuses without a position", async () => {
    await expect(lpSetup({ lpHeld: 10_000_000n, executeFails: true })({ type: "saucerswap_remove_liquidity", share: 1, reason: "" }, { decisionId: 1 })).rejects.toThrow();
    expect(events.at(-1)).toBe(`approve:${V1.lpToken}:${V1.router}:0`);
    events = [];
    await expect(lpSetup({ lpHeld: 0n })({ type: "saucerswap_remove_liquidity", share: 1, reason: "" }, { decisionId: 1 })).rejects.toThrow(/no LP/);
    expect(events).toEqual([]);
  });
});

describe("Base DeFi routing", () => {
  const fakeDefi = (): BaseDefi =>
    ({
      aave: {
        supply: async (usd: number, id?: number) => (events.push(`supply:${usd}:${id}`), "supplied"),
        withdraw: async (usd: number | "all", o?: { decisionId?: number }) => (events.push(`withdraw:${usd}:${o?.decisionId}`), "withdrew"),
      },
      ethSwap: { swap: async (usd: number, o?: { decisionId?: number }) => (events.push(`eth:${usd}:${o?.decisionId}`), "swapped") },
    }) as BaseDefi;

  it("runBaseDefi routes the three Base actions and ignores the rest", async () => {
    const d = fakeDefi();
    expect(await runBaseDefi({ type: "aave_supply", usd: 10, reason: "" }, d, 1)).toBe("supplied");
    expect(await runBaseDefi({ type: "aave_withdraw", usd: 2, reason: "" }, d, 2)).toBe("withdrew");
    expect(await runBaseDefi({ type: "swap_usdc_to_eth", usd: 1, reason: "" }, d, 3)).toBe("swapped");
    expect(runBaseDefi({ type: "hold", reason: "" }, d, 4)).toBeUndefined();
    expect(events).toEqual(["supply:10:1", "withdraw:2:2", "eth:1:3"]);
  });

  it("the treasury executor routes Base actions to baseDefi", async () => {
    const exec = createTreasuryExecutor({ db, env: "mainnet", ops: {} as HederaOps, account: "0.0.1", chainlink: async () => ({ price: 0.05, updatedAt: 0 }), limits: DEFAULT_LIMITS, baseDefi: fakeDefi(), log: () => {} });
    expect(await exec({ type: "aave_supply", usd: 10, reason: "" }, { decisionId: 8 })).toBe("supplied");
  });

  it("Base actions throw when baseDefi is absent", async () => {
    const exec = setup();
    for (const a of [
      { type: "aave_supply" as const, usd: 10, reason: "" },
      { type: "aave_withdraw" as const, usd: 10, reason: "" },
      { type: "swap_usdc_to_eth" as const, usd: 1, reason: "" },
    ]) {
      await expect(exec(a, { decisionId: 1 })).rejects.toThrow(/Base DeFi is not configured/);
    }
  });
});
