import { beforeEach, describe, expect, it, vi } from "vitest";

const upstream = vi.hoisted(() => ({ call: vi.fn(), probe: vi.fn() }));
vi.mock("../../src/gateway/upstream.js", async (orig) => ({
  ...(await orig<typeof import("../../src/gateway/upstream.js")>()),
  callUpstream: upstream.call,
  probeUpstreamPrice: upstream.probe,
}));

import { toolsFor } from "../../src/agent/actions.js";
import { runCycle } from "../../src/agent/loop.js";
import { stateText, systemPrompt } from "../../src/agent/prompt.js";
import { createAgentRuntime, runtimeUpkeep } from "../../src/agent/runtime.js";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { loadConfig } from "../../src/config.js";
import { listDecisions } from "../../src/db/decisions.js";
import { listEntries } from "../../src/db/ledger.js";
import type { PaidFetch } from "../../src/base/x402client.js";
import type { BaseBalanceReader } from "../../src/base/balance.js";
import { openDb, type Db } from "../../src/db/index.js";
import { state } from "./fixtures.js";

const base = {
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HEDERA_MAINNET_ACCOUNT: "0.0.5678",
  AGENT_MODEL: "nvidia/nemotron-3-super-120b",
  AGENT_ESCALATION_MODEL: "deepseek/deepseek-reasoner",
};

let db: Db;
const closers: (() => void)[] = [];
beforeEach(() => {
  db = openDb(":memory:");
  upstream.call.mockReset();
  upstream.probe.mockReset();
  for (const c of closers.splice(0)) c();
});

function runtime(env: "testnet" | "mainnet", over: Record<string, string> = {}) {
  const r = createAgentRuntime(loadConfig({ ...base, ...over }), db, env, { publish: async (id) => id, dryRun: true });
  closers.push(r.close);
  return r;
}

const testnetState = () =>
  state({ env: "testnet", account: "0.0.1234", base: null, bridge: null, prices: { chainlinkHbarUsd: 0.05, chainlinkUpdatedAt: null, saucerHbarUsd: null, deviation: null } });

describe("createAgentRuntime", () => {
  it("wires each network's own env and tools", () => {
    const t = runtime("testnet");
    expect(t.deps.env).toBe("testnet");
    expect(t.deps.tools!.map((x) => x.name)).toEqual(["stake_hbar", "hold"]);
    const m = runtime("mainnet");
    expect(m.deps.env).toBe("mainnet");
    expect(toolsFor(m.deps.env).map((x) => x.name)).toEqual([
      "stake_hbar",
      "swap_hbar_to_usdc",
      "swap_usdc_to_hbar",
      "bridge_to_base",
      "aave_supply",
      "aave_withdraw",
      "swap_usdc_to_eth",
      "saucerswap_add_liquidity",
      "saucerswap_remove_liquidity",
      "hold",
    ]);
  });

  it("tee runtime offers stake, compute credits and hold on mainnet; others never get buy_compute_credits", () => {
    const tee = createAgentRuntime(
      loadConfig({ ...base, TEE_MODE: "true", ENABLED_NETWORKS: "mainnet", ALEPH_CREDITS_OWNER: `0x${"cd".repeat(20)}` }),
      db,
      "mainnet",
      { publish: async (id) => id, dryRun: true },
    );
    closers.push(tee.close);
    expect(tee.deps.env).toBe("mainnet");
    expect(tee.deps.tools!.map((t) => t.name)).toEqual(["stake_hbar", "buy_compute_credits", "aave_supply", "aave_withdraw", "swap_usdc_to_eth", "hold"]);
    expect(toolsFor("mainnet").map((t) => t.name)).not.toContain("buy_compute_credits");
    expect(toolsFor("testnet").map((t) => t.name)).not.toContain("buy_compute_credits");
    expect(systemPrompt(DEFAULT_LIMITS, 1, "tee")).toContain("buy_compute_credits");
  });

  it("tee executor buys credits through a paid fetch capped at the requested amount", async () => {
    const OWNER = `0x${"cd".repeat(20)}`;
    const ceilings: bigint[] = [];
    const posted: { url: string; body: unknown }[] = [];
    const tee = createAgentRuntime(loadConfig({ ...base, TEE_MODE: "true", ENABLED_NETWORKS: "mainnet", ALEPH_CREDITS_OWNER: OWNER }), db, "mainnet", {
      publish: async (id) => id,
      dryRun: true,
      creditsFetch: (maxAtomic) => {
        ceilings.push(maxAtomic);
        let paid = false;
        const f = (async (url: string, init: RequestInit) => {
          posted.push({ url, body: JSON.parse(String(init.body)) });
          paid = true;
          return new Response(JSON.stringify({ item_hash: "h1" }), { status: 200 });
        }) as unknown as PaidFetch;
        f.takePayment = () => (paid ? { amountAtomic: maxAtomic, transaction: "0xtx" } : undefined);
        f.signedPayTo = () => undefined;
        return f;
      },
    });
    closers.push(tee.close);
    expect(await tee.deps.execute({ type: "buy_compute_credits", usd: 1.5, reason: "" }, { decisionId: 1 })).toMatch(/h1/);
    expect(ceilings).toEqual([1_500_000n]);
    expect(posted).toEqual([{ url: "https://api.libertai.io/libertai/aleph-credits", body: { address: OWNER, amount: 1.5 } }]);
    expect(listEntries(db, "mainnet", 10, 0)).toMatchObject([{ kind: "compute_cost", amount: "-1.500000", txId: "0xtx" }]);
  });

  it("tee and mainnet executors route Base DeFi actions to the runtime's baseDefi", async () => {
    const calls: string[] = [];
    const baseDefi = {
      aave: { supply: async (usd: number, id?: number) => (calls.push(`supply ${usd} ${id}`), "supplied"), withdraw: async (usd: number | "all") => (calls.push(`withdraw ${usd}`), "withdrew") },
      ethSwap: { swap: async (usd: number) => (calls.push(`eth ${usd}`), "swapped") },
    };
    const tee = createAgentRuntime(loadConfig({ ...base, TEE_MODE: "true", ENABLED_NETWORKS: "mainnet", ALEPH_CREDITS_OWNER: `0x${"cd".repeat(20)}` }), db, "mainnet", {
      publish: async (id) => id,
      dryRun: true,
      baseDefi,
    });
    closers.push(tee.close);
    expect(tee.baseDefi).toBe(baseDefi);
    expect(await tee.deps.execute({ type: "aave_supply", usd: 10, reason: "" }, { decisionId: 7 })).toBe("supplied");
    expect(await tee.deps.execute({ type: "aave_withdraw", usd: 2, reason: "" }, { decisionId: 8 })).toBe("withdrew");
    expect(await tee.deps.execute({ type: "swap_usdc_to_eth", usd: 1, reason: "" }, { decisionId: 9 })).toBe("swapped");
    await expect(tee.deps.execute({ type: "saucerswap_add_liquidity", usd: 1, reason: "" }, { decisionId: 10 })).rejects.toThrow(/not available in the TEE/);
    const m = createAgentRuntime(loadConfig(base), db, "mainnet", { publish: async (id) => id, dryRun: true, baseDefi });
    closers.push(m.close);
    expect(m.baseDefi).toBe(baseDefi);
    expect(await m.deps.execute({ type: "aave_supply", usd: 3, reason: "" }, { decisionId: 11 })).toBe("supplied");
    expect(calls).toEqual(["supply 10 7", "withdraw 2", "eth 1", "supply 3 11"]);
  });

  it("builds a real baseDefi for mainnet and the tee, none for testnet", () => {
    expect(runtime("mainnet").baseDefi).toBeDefined();
    expect(runtime("testnet").baseDefi).toBeUndefined();
  });

  it("has a Base upkeep on mainnet and the tee when the Base balance is read, none on testnet", () => {
    const baseBalance = { get: async () => ({ address: "0x0", usdc: "1", eth: "1", explorerUrl: "" }) };
    const mk = (over: Record<string, string>, env: "mainnet" | "testnet") => {
      const r = createAgentRuntime(loadConfig({ ...base, ...over }), db, env, { publish: async (id) => id, dryRun: true, baseBalance });
      closers.push(r.close);
      return r;
    };
    expect(mk({}, "mainnet").upkeep).toBeDefined();
    expect(mk({ TEE_MODE: "true", ENABLED_NETWORKS: "mainnet", ALEPH_CREDITS_OWNER: `0x${"cd".repeat(20)}` }, "mainnet").upkeep).toBeDefined();
    expect(mk({}, "testnet").upkeep).toBeUndefined();
    expect(runtime("mainnet").upkeep).toBeUndefined();
  });

  it("runtimeUpkeep withdraws and buys through the runtime's baseDefi as auto moves and invalidates the balance", async () => {
    const calls: string[] = [];
    const baseDefi = {
      aave: { supply: async () => "no", withdraw: async (usd: number | "all", o?: { auto?: boolean }) => (calls.push(`withdraw ${usd} auto=${o?.auto}`), "withdrew") },
      ethSwap: { swap: async (usd: number, o?: { auto?: boolean }) => (calls.push(`eth ${usd} auto=${o?.auto}`), "swapped") },
    };
    const balance = { usdc: "2.5", eth: "0.00002" };
    const invalidate = vi.fn(() => void (balance.usdc = "1.5"));
    const baseBalance = { get: async () => ({ address: "0x0", ...balance, explorerUrl: "" }), stale: () => false, invalidate };
    const u = runtimeUpkeep({
      db,
      env: "mainnet",
      limits: DEFAULT_LIMITS,
      baseDefi,
      baseBalance,
      reads: { readATokenUsd: async () => 20, ethUsd: async () => 2500, gasUsd: async () => ({ withdraw: 0.004, swap: 0.007 }) },
      log: () => {},
    });
    await u.tick();
    expect(calls).toEqual(["eth 1 auto=true", "withdraw 2.5 auto=true"]);
    expect(invalidate).toHaveBeenCalled();
  });

  it("runtimeUpkeep treats a stale Base balance as unknown", async () => {
    const baseDefi = { aave: { supply: vi.fn(), withdraw: vi.fn() }, ethSwap: { swap: vi.fn() } };
    const u = runtimeUpkeep({
      db,
      env: "mainnet",
      limits: DEFAULT_LIMITS,
      baseDefi: baseDefi as never,
      baseBalance: { get: async () => ({ address: "0x0", usdc: "1", eth: "0", explorerUrl: "" }), stale: () => true },
      reads: { readATokenUsd: async () => 20, ethUsd: async () => 2500, gasUsd: async () => ({ withdraw: 0.004, swap: 0.007 }) },
      log: () => {},
    });
    await u.tick();
    expect(baseDefi.aave.withdraw).not.toHaveBeenCalled();
    expect(baseDefi.ethSwap.swap).not.toHaveBeenCalled();
  });

  it("needs the network's account", () => {
    expect(() => createAgentRuntime(loadConfig({ ...base, HEDERA_TESTNET_ACCOUNT: "" }), db, "testnet", { publish: async (id) => id })).toThrow(/HEDERA_TESTNET_ACCOUNT/);
  });

  describe("tee escalation", () => {
    const ENCLAVE_KEY = `0x${"22".repeat(32)}` as const;
    const teeRuntime = (baseBalance?: BaseBalanceReader) => {
      const r = createAgentRuntime(
        loadConfig({ ...base, AGENT_PRIVATE_KEY: ENCLAVE_KEY, TEE_MODE: "true", ENABLED_NETWORKS: "mainnet", ALEPH_CREDITS_OWNER: `0x${"cd".repeat(20)}` }),
        db,
        "mainnet",
        { publish: async (id) => id, dryRun: true, baseBalance },
      );
      closers.push(r.close);
      return r;
    };
    const teeState = () => state({ compute: { credits: 20_000_000, costPerHour: 57_000, runwayDays: 14.6 } });
    const reply = (name: string, args: string, content = "") => ({
      status: 200,
      json: { choices: [{ message: { content, tool_calls: [{ type: "function", function: { name, arguments: args } }] } }] },
    });
    const paid = { scheme: "exact", authorizedAtomic: 7000n, settledAtomic: 7000n, transaction: `0x${"ab".repeat(32)}`, payTo: "0xp" };

    it("free first pass offered escalate; on escalate the reasoning model is paid by the enclave wallet and booked", async () => {
      const t = teeRuntime();
      upstream.call.mockResolvedValueOnce(reply("escalate", '{"reason":"runway borderline"}', "unsure")).mockResolvedValueOnce({
        ...reply("hold", '{"reason":"fine"}', "holding"),
        payment: paid,
      });
      upstream.probe.mockResolvedValue(7000n);
      await runCycle({ ...t.deps, maxSteps: 1, observe: async () => teeState(), log: () => {} });

      expect(upstream.call).toHaveBeenCalledTimes(2);
      const [firstCfg, , firstBody, firstOpts] = upstream.call.mock.calls[0]!;
      expect(firstBody.model).toBe("nvidia/nemotron-3-super-120b");
      expect(firstBody.tools.map((x: any) => x.function.name)).toContain("escalate");
      expect(firstBody.messages[0].content).toContain("call escalate");
      expect(firstOpts.maxPaymentAtomic).toBeUndefined();
      expect(firstCfg.agentKey).toBe(ENCLAVE_KEY);

      const [secondCfg, , secondBody, secondOpts] = upstream.call.mock.calls[1]!;
      expect(secondBody.model).toBe("deepseek/deepseek-reasoner");
      expect(secondBody.tools.map((x: any) => x.function.name)).not.toContain("escalate");
      expect(secondOpts.maxPaymentAtomic).toBe(7000n);
      expect(secondCfg.agentKey).toBe(ENCLAVE_KEY);
      expect(upstream.probe).toHaveBeenCalledTimes(1);

      expect(listDecisions(db, "mainnet", 10)).toMatchObject([
        { action: "hold", model: "deepseek/deepseek-reasoner", escalation: "runway borderline", firstModel: "nvidia/nemotron-3-super-120b", firstReasoning: "unsure" },
      ]);
      expect(listEntries(db, "mainnet", 10, 0)).toMatchObject([{ kind: "agent_inference_cost", amount: "-0.007000", txId: paid.transaction }]);
    });

    it("a fund move proposed by the free first pass escalates", async () => {
      const t = teeRuntime();
      upstream.call
        .mockResolvedValueOnce(reply("aave_supply", '{"usd":10,"reason":"idle"}'))
        .mockResolvedValueOnce(reply("hold", '{"reason":"no"}'));
      upstream.probe.mockResolvedValue(7000n);
      await runCycle({ ...t.deps, maxSteps: 1, observe: async () => teeState(), log: () => {} });
      expect(upstream.call).toHaveBeenCalledTimes(2);
      expect(upstream.call.mock.calls[1]![2].model).toBe("deepseek/deepseek-reasoner");
      expect(listDecisions(db, "mainnet", 10)[0]).toMatchObject({ action: "hold", escalation: expect.stringMatching(/aave_supply.*only the stronger model may move funds/) });
    });

    it.each([
      ["tee", true],
      ["mainnet", false],
    ])("%s skips the paid pass when Base USDC minus its cap would go below the 1 USD reserve", async (_name, tee) => {
      const balance = (usdc: string | null, stale = false): BaseBalanceReader => ({
        get: async () => ({ address: "0x0", usdc, eth: "0.001", explorerUrl: "" }),
        stale: () => stale,
      });
      const mk = (b: BaseBalanceReader) => {
        if (tee) return teeRuntime(b);
        const r = createAgentRuntime(loadConfig(base), db, "mainnet", { publish: async (id) => id, dryRun: true, baseBalance: b });
        closers.push(r.close);
        return r;
      };
      upstream.probe.mockResolvedValue(7000n);
      for (const [b, why] of [
        [balance("1.005"), /Base USDC 1\.005000 minus the escalation cap 0\.007000 would leave less than the \$1 reserve/],
        [balance(null), /Base USDC balance unknown/],
        [balance("50", true), /Base USDC balance unknown/],
      ] as const) {
        upstream.call.mockReset();
        upstream.call.mockResolvedValueOnce(reply("escalate", '{"reason":"x"}'));
        const r = await runCycle({ ...mk(b).deps, maxSteps: 1, observe: async () => (tee ? teeState() : state()), log: () => {} });
        expect(upstream.call).toHaveBeenCalledTimes(1);
        expect(r.decisions[0]!.action).toMatchObject({ type: "hold", reason: expect.stringMatching(why) });
      }
      upstream.call.mockReset();
      upstream.call.mockResolvedValueOnce(reply("escalate", '{"reason":"x"}')).mockResolvedValueOnce(reply("hold", '{"reason":"ok"}'));
      await runCycle({ ...mk(balance("1.007")).deps, maxSteps: 1, observe: async () => (tee ? teeState() : state()), log: () => {} });
      expect(upstream.call).toHaveBeenCalledTimes(2);
    });

    it("a failed escalation holds", async () => {
      const t = teeRuntime();
      upstream.call.mockResolvedValueOnce(reply("escalate", '{"reason":"x"}')).mockRejectedValueOnce(new Error("payment refused"));
      upstream.probe.mockResolvedValue(7000n);
      const r = await runCycle({ ...t.deps, maxSteps: 1, observe: async () => teeState(), log: () => {} });
      expect(r.decisions.map((d) => d.action)).toEqual([{ type: "hold", reason: "escalation to deepseek/deepseek-reasoner failed: payment refused" }]);
      expect(listDecisions(db, "mainnet", 10)[0]).toMatchObject({ action: "hold", escalation: "x" });
    });
  });

  it("testnet offers stake_hbar and hold only, without escalate", async () => {
    const t = runtime("testnet");
    upstream.call.mockResolvedValue({ status: 200, json: { choices: [{ message: { content: "ok", tool_calls: [{ type: "function", function: { name: "hold", arguments: '{"reason":"fine"}' } }] } }] } });
    await runCycle({ ...t.deps, observe: async () => testnetState(), log: () => {} });
    const body = upstream.call.mock.calls[0]![2];
    expect(body.model).toBe("nvidia/nemotron-3-super-120b");
    expect(body.tools.map((x: any) => x.function.name)).toEqual(["stake_hbar", "hold"]);
    expect(listDecisions(db, "testnet", 10)).toMatchObject([{ env: "testnet", action: "hold", outcome: "held" }]);
  });

  it("testnet makes no paid call when the free model fails: the cycle holds with the error", async () => {
    const t = runtime("testnet");
    upstream.call.mockRejectedValue(new Error("upstream timeout"));
    const r = await runCycle({ ...t.deps, observe: async () => testnetState(), log: () => {} });
    expect(upstream.call).toHaveBeenCalledTimes(1);
    expect(upstream.call.mock.calls[0]![2].model).toBe("nvidia/nemotron-3-super-120b");
    expect(upstream.probe).not.toHaveBeenCalled();
    expect(r.decisions.map((d) => d.action)).toEqual([{ type: "hold", reason: "decide failed: upstream timeout" }]);
    expect(listDecisions(db, "testnet", 10)[0]).toMatchObject({ env: "testnet", action: "hold", escalation: null });
    expect(listDecisions(db, "mainnet", 10)).toEqual([]);
  });

  it("testnet refuses a paid AGENT_MODEL without calling it", async () => {
    const t = runtime("testnet", { AGENT_MODEL: "deepseek/deepseek-reasoner" });
    const r = await runCycle({ ...t.deps, observe: async () => testnetState(), log: () => {} });
    expect(upstream.call).not.toHaveBeenCalled();
    expect(upstream.probe).not.toHaveBeenCalled();
    expect(r.decisions[0]!.action).toMatchObject({ type: "hold", reason: expect.stringMatching(/is paid/) });
  });

  it("testnet executor runs stake_hbar only", async () => {
    const t = runtime("testnet");
    await expect(t.deps.execute({ type: "swap_hbar_to_usdc", hbar: 1, reason: "" }, { decisionId: 1 })).rejects.toThrow(/not available on testnet/);
    await expect(t.deps.execute({ type: "hold", reason: "" }, { decisionId: 1 })).resolves.toBe("held");
  });
});

describe("testnet prompt", () => {
  it("shows staking facts without Base, SaucerSwap or the bridge", () => {
    const text = stateText(testnetState());
    expect(text).toContain("Hedera account 0.0.1234 (testnet)");
    expect(text).toContain("Chainlink, mainnet feed");
    expect(text).not.toMatch(/Base|SaucerSwap|Bridge|swap/i);
    const sys = systemPrompt({} as never, 3, "testnet");
    expect(sys).toContain("stake_hbar and hold");
    expect(sys).not.toMatch(/escalate|bridge_to_base|swap_/);
  });
});
