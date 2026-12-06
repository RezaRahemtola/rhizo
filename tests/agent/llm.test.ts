import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decide, decideWithEscalation, decideWithFallback, type Completion, type DecideDeps, type DecideInput } from "../../src/agent/llm.js";
import { TEE_TOOL_DEFS, TOOL_DEFS, type ToolDef } from "../../src/agent/actions.js";
import { openDb, type Db } from "../../src/db/index.js";
import { listEntries } from "../../src/db/ledger.js";

const tools: ToolDef[] = [
  { name: "hold", description: "do nothing", parameters: { type: "object", properties: { reason: { type: "string" } } } },
  { name: "swap_hbar_to_usdc", description: "swap", parameters: { type: "object" } },
];

const completion = (message: Record<string, unknown>, spend?: Completion["spend"]): Completion => ({
  status: 200,
  json: { choices: [{ message }], usage: { prompt_tokens: 1000, completion_tokens: 200 } },
  spend,
});

function fake(out: Completion | Error) {
  const calls: any[] = [];
  const complete = async (body: unknown) => {
    calls.push(body);
    if (out instanceof Error) throw out;
    return out;
  };
  return { complete, calls };
}

const toolCall = (name: string, args: string) => ({ id: "c", type: "function", function: { name, arguments: args } });

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

const deps = (complete: DecideDeps["complete"]): DecideDeps => ({ complete, model: "anthropic/claude-haiku-4.5", db, env: "mainnet" });

describe("decide", () => {
  it("maps tool calls to typed actions and sends tools with a bounded max_tokens", async () => {
    const { complete, calls } = fake(
      completion({
        content: "HBAR is low",
        tool_calls: [toolCall("swap_hbar_to_usdc", JSON.stringify({ hbar: 5, reason: "x" })), toolCall("hold", JSON.stringify({ reason: "enough" }))],
      }),
    );
    const r = await decide({ system: "s", state: "st", tools }, deps(complete));
    expect(r.actions).toEqual([
      { type: "swap_hbar_to_usdc", hbar: 5, reason: "x" },
      { type: "hold", reason: "enough" },
    ]);
    expect(r.reasoning).toBe("HBAR is low");
    expect(calls[0].tools[0]).toEqual({ type: "function", function: tools[0] });
    expect(calls[0].max_tokens).toBe(4096);
    expect(calls[0].messages).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "st" },
    ]);
  });

  it("maps unknown tools, bad JSON and wrong shapes to hold", async () => {
    for (const [name, args] of [
      ["rm_rf", "{}"],
      ["swap_hbar_to_usdc", "{nope"],
      ["swap_hbar_to_usdc", JSON.stringify({ hbar: "lots" })],
    ]) {
      const { complete } = fake(completion({ content: null, tool_calls: [toolCall(name!, args!)] }));
      const r = await decide({ system: "s", state: "st", tools }, deps(complete));
      expect(r.actions).toHaveLength(1);
      expect(r.actions[0]!.type).toBe("hold");
    }
  });

  it("maps a malformed response with no message to hold", async () => {
    const { complete } = fake({ status: 200, json: { garbage: true } });
    const r = await decide({ system: "s", state: "st", tools }, deps(complete));
    expect(r.actions).toEqual([{ type: "hold", reason: "no action returned" }]);
  });

  it("records the upstream payment at cost with its Base tx", async () => {
    const { complete } = fake(completion({ content: "x" }, { costAtomic: 7380n, tx: "0xabc", payTo: "0xpay" }));
    const r = await decide({ system: "s", state: "st", tools }, deps(complete));
    expect(r.costUsd).toBeCloseTo(0.00738, 9);
    const rows = listEntries(db, "mainnet", 10, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "agent_inference_cost",
      chain: "base",
      asset: "USDC",
      amount: "-0.007380",
      usdValue: -0.00738,
      txId: "0xabc",
      explorerUrl: "https://basescan.org/tx/0xabc",
      linkStatus: "linked",
      upstreamCost: "0.007380",
    });
  });

  it("leaves a computed cost pending for the upstream linker", async () => {
    const { complete } = fake(completion({ content: "x" }, { costAtomic: 5000n, payTo: "0xPay" }));
    await decide({ system: "s", state: "st", tools }, deps(complete));
    const row = listEntries(db, "mainnet", 10, 0)[0]!;
    expect(row).toMatchObject({ linkStatus: "pending", upstreamLink: "pending", upstreamCost: "0.005000", txId: null });
  });

  it("records the cost when the call throws after payment, then rethrows", async () => {
    const err = Object.assign(new Error("upstream 500"), { spend: { costAtomic: 1000n, payTo: "0xp" } });
    const { complete } = fake(err);
    await expect(decide({ system: "s", state: "st", tools }, deps(complete))).rejects.toThrow("upstream 500");
    expect(listEntries(db, "mainnet", 10, 0)[0]).toMatchObject({ amount: "-0.001000", linkStatus: "pending" });
  });

  it("writes no row when the call fails without a payment", async () => {
    const { complete } = fake(new Error("network down"));
    await expect(decide({ system: "s", state: "st", tools }, deps(complete))).rejects.toThrow("network down");
    expect(listEntries(db, "mainnet", 10, 0)).toHaveLength(0);
  });

  it("throws on a non-2xx answer but still records what was paid", async () => {
    const { complete } = fake({ status: 502, json: { error: { message: "bad" } }, spend: { costAtomic: 2000n, tx: "0x1" } });
    await expect(decide({ system: "s", state: "st", tools }, deps(complete))).rejects.toThrow(/502/);
    expect(listEntries(db, "mainnet", 10, 0)).toHaveLength(1);
  });
});

describe("decideWithEscalation", () => {
  const FREE = "nvidia/nemotron-3-super-120b";
  const STRONG = "deepseek/deepseek-reasoner";
  const input: DecideInput = { system: "s", state: "st", tools };

  // Each pass goes through `decide` with its own scripted completion, so cost rows are real.
  function passes(first: Completion | Error, second: Completion | Error = completion({ content: "strong says hold", tool_calls: [toolCall("hold", '{"reason":"fine"}')] })) {
    const f = fake(first);
    const s = fake(second);
    const run = () =>
      decideWithEscalation(input, {
        firstModel: FREE,
        secondModel: STRONG,
        first: (i) => decide(i, { complete: f.complete, model: FREE, db, env: "mainnet" }),
        second: (i) => decide(i, { complete: s.complete, model: STRONG, db, env: "mainnet" }),
      });
    return { run, first: f.calls, second: s.calls, firstComplete: f.complete, secondComplete: s.complete };
  }

  it("uses only the free model when it does not escalate, with no cost row", async () => {
    const p = passes(completion({ content: "all calm", tool_calls: [toolCall("hold", '{"reason":"calm"}')] }));
    const r = await p.run();
    expect(p.first).toHaveLength(1);
    expect(p.second).toHaveLength(0);
    expect(p.first[0].tools.map((t: any) => t.function.name)).toContain("escalate");
    expect(r).toMatchObject({ model: FREE, actions: [{ type: "hold", reason: "calm" }] });
    expect(r.escalation).toBeUndefined();
    expect(listEntries(db, "mainnet", 10, 0)).toHaveLength(0);
  });

  it("on escalate, discards the first pass's actions and asks the strong model without the escalate tool", async () => {
    const p = passes(
      completion({
        content: "deviation is borderline",
        tool_calls: [toolCall("hold", '{"reason":"x"}'), toolCall("escalate", '{"reason":"deviation near limit"}')],
      }),
      completion(
        { content: "stake is fine", tool_calls: [toolCall("swap_hbar_to_usdc", '{"hbar":3,"reason":"r"}')] },
        { costAtomic: 1200n, tx: "0xt", payTo: "0xp" },
      ),
    );
    const r = await p.run();
    expect(p.second).toHaveLength(1);
    expect(p.second[0].tools.map((t: any) => t.function.name)).not.toContain("escalate");
    const prompt = p.second[0].messages[1].content as string;
    expect(prompt).toContain("deviation is borderline");
    expect(prompt).toContain("deviation near limit");
    expect(r.model).toBe(STRONG);
    expect(r.actions).toEqual([{ type: "swap_hbar_to_usdc", hbar: 3, reason: "r" }]);
    expect(r.escalation).toEqual({ reason: "deviation near limit", firstModel: FREE, firstReasoning: "deviation is borderline" });
    const rows = listEntries(db, "mainnet", 10, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "agent_inference_cost", amount: "-0.001200", note: `Agent reasoning: ${STRONG}` });
  });

  it("forces an escalation when the first pass proposes a swap", async () => {
    const p = passes(completion({ content: "sell some", tool_calls: [toolCall("swap_hbar_to_usdc", '{"hbar":5,"reason":"r"}')] }));
    const r = await p.run();
    expect(p.second).toHaveLength(1);
    expect(p.second[0].messages[1].content).toContain('"swap_hbar_to_usdc"');
    expect(r.escalation?.reason).toMatch(/proposed swap_hbar_to_usdc/);
    expect(r.actions).toEqual([{ type: "hold", reason: "fine" }]);
    expect(r.model).toBe(STRONG);
  });

  it("forces an escalation for a bridge and passes the step history to both passes", async () => {
    const p = passes(completion({ content: "bridge now", tool_calls: [toolCall("bridge_to_base", '{"usdc":400,"reason":"r"}')] }));
    const bridgeTools: ToolDef[] = [...tools, { name: "bridge_to_base", description: "bridge", parameters: { type: "object" } }];
    const history = [
      { role: "user" as const, content: "step 1 state" },
      { role: "assistant" as const, content: "swapped" },
    ];
    const r = await decideWithEscalation(
      { ...input, tools: bridgeTools, history },
      {
        firstModel: FREE,
        secondModel: STRONG,
        first: (i) => decide(i, { complete: p.firstComplete, model: FREE, db, env: "mainnet" }),
        second: (i) => decide(i, { complete: p.secondComplete, model: STRONG, db, env: "mainnet" }),
      },
    );
    expect(r.escalation?.reason).toMatch(/proposed bridge_to_base; only the stronger model may move funds/);
    for (const c of [p.first[0], p.second[0]]) expect(c.messages.slice(1, 3)).toEqual(history);
  });

  it.each([
    ["aave_supply", '{"usd":10,"reason":"r"}'],
    ["aave_withdraw", '{"usd":5,"reason":"r"}'],
    ["swap_usdc_to_eth", '{"usd":1,"reason":"r"}'],
    ["saucerswap_add_liquidity", '{"usd":40,"reason":"r"}'],
    ["saucerswap_remove_liquidity", '{"share":0.5,"reason":"r"}'],
    ["buy_compute_credits", '{"usd":2,"reason":"r"}'],
  ])("forces an escalation when the first pass proposes %s", async (name, args) => {
    const p = passes(completion({ content: "move funds", tool_calls: [toolCall(name, args)] }));
    const r = await decideWithEscalation(
      { ...input, tools: [...TOOL_DEFS, ...TEE_TOOL_DEFS.filter((t) => t.name === "buy_compute_credits")] },
      {
        firstModel: FREE,
        secondModel: STRONG,
        first: (i) => decide(i, { complete: p.firstComplete, model: FREE, db, env: "mainnet" }),
        second: (i) => decide(i, { complete: p.secondComplete, model: STRONG, db, env: "mainnet" }),
      },
    );
    expect(p.second).toHaveLength(1);
    expect(r.escalation?.reason).toMatch(new RegExp(`proposed ${name}; only the stronger model may move funds`));
    expect(r.model).toBe(STRONG);
  });

  it("escalates when the free model fails or returns unusable output", async () => {
    for (const bad of [new Error("upstream 503"), completion({ content: "" }), completion({ content: null, tool_calls: [toolCall("hold", "{nope")] })]) {
      const p = passes(bad);
      const r = await p.run();
      expect(p.second).toHaveLength(1);
      expect(r.model).toBe(STRONG);
      expect(r.escalation?.reason).toMatch(/first pass (failed|output unusable)/);
    }
  });

  it("holds and keeps the escalation when the strong model fails", async () => {
    const p = passes(completion({ content: "", tool_calls: [toolCall("escalate", "{}")] }), new Error("down"));
    const r = await p.run();
    expect(r.actions).toEqual([{ type: "hold", reason: `escalation to ${STRONG} failed: down` }]);
    expect(r.escalation?.reason).toBe("no reason given");
  });
});

describe("decideWithFallback", () => {
  const input = { system: "s", state: "x", tools: [] } as DecideInput;
  const ok = (model: string) => ({ actions: [{ type: "hold" as const, reason: model }], reasoning: "", usage: { prompt_tokens: 0, completion_tokens: 0 }, costUsd: 0, model });

  it("falls through saturated free models to the first that answers", async () => {
    const tried: string[] = [];
    const r = await decideWithFallback(input, ["a", "b", "c"], async (m) => {
      tried.push(m);
      if (m !== "b") throw new Error("inference failed with 429: Free model capacity exhausted");
      return ok(m);
    });
    expect(tried).toEqual(["a", "b"]);
    expect(r.model).toBe("b");
  });

  it("throws the last error when every model fails", async () => {
    await expect(decideWithFallback(input, ["a", "b"], async (m) => { throw new Error(`down ${m}`); })).rejects.toThrow("down b");
  });

  describe("every model rate limited", () => {
    const limited = (retryAfterSec?: number) => Object.assign(new Error("inference failed with 429"), { status: 429, retryAfterSec });
    afterEach(() => vi.useRealTimers());

    it("waits for Retry-After once, then runs the chain again", async () => {
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const tried: string[] = [];
      const p = decideWithFallback(input, ["a", "b"], async (m) => {
        tried.push(m);
        if (tried.length <= 2) throw limited(m === "a" ? 5 : 12);
        return ok(m);
      });
      await vi.advanceTimersByTimeAsync(11_999);
      expect(tried).toEqual(["a", "b"]);
      await vi.advanceTimersByTimeAsync(1);
      expect((await p).model).toBe("a");
    });

    it("defaults to 30 s and caps at 60 s", async () => {
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      for (const [hint, wait] of [[undefined, 30_000], [600, 60_000]] as const) {
        let calls = 0;
        const p = decideWithFallback(input, ["a"], async (m) => {
          if (++calls === 1) throw limited(hint);
          return ok(m);
        });
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(calls).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await p;
        expect(calls).toBe(2);
      }
    });

    it("waits only once per step", async () => {
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let calls = 0;
      const p = decideWithFallback(input, ["a"], async () => {
        calls++;
        throw limited(1);
      });
      const settled = expect(p).rejects.toMatchObject({ status: 429 });
      await vi.advanceTimersByTimeAsync(120_000);
      await settled;
      expect(calls).toBe(2);
    });

    it("does not wait when any failure was not a 429", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let calls = 0;
      await expect(
        decideWithFallback(input, ["a", "b"], async (m) => {
          calls++;
          throw m === "a" ? limited(5) : new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(calls).toBe(2);
    });
  });
});
