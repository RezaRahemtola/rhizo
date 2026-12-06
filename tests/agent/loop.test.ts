import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Action } from "../../src/agent/actions.js";
import { decide, type DecideInput } from "../../src/agent/llm.js";
import { runCycle, startLoop, type LoopDeps } from "../../src/agent/loop.js";
import { stateText, systemPrompt } from "../../src/agent/prompt.js";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { bridgedSince, decisionCounters } from "../../src/agent/observe.js";
import { insertEntry } from "../../src/db/ledger.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertDecision, listDecisions } from "../../src/db/decisions.js";
import { createHash } from "node:crypto";
import { encodeDecision } from "../../src/hcs/encode.js";
import { aave, state } from "./fixtures.js";

let db: Db;
let calls: string[];
beforeEach(() => {
  db = openDb(":memory:");
  calls = [];
});

const NOW = Date.parse("2026-12-04T12:00:00.000Z");

function deps(actions: Action[] | Error, over: Partial<LoopDeps> = {}): LoopDeps {
  let seq = 0;
  return {
    db,
    env: "mainnet",
    observe: async () => state(),
    decide: async () => {
      if (actions instanceof Error) throw actions;
      return { actions, reasoning: "because", usage: { prompt_tokens: 0, completion_tokens: 0 }, costUsd: 0, model: "m" };
    },
    publish: async (id) => {
      calls.push(`publish:${id}`);
      return ++seq;
    },
    execute: async (a, ctx) => {
      calls.push(`execute:${ctx.decisionId}:${a.type}`);
      return "ok tx";
    },
    dryRun: false,
    maxSteps: 1,
    sleep: async () => {},
    now: () => NOW,
    log: () => {},
    ...over,
  };
}

const rows = () => listDecisions(db, "mainnet", 50).reverse();

describe("runCycle", () => {
  it("guards a second credit buy in the same cycle against the first", async () => {
    const s = state({ base: { usdc: 10, eth: null }, compute: { credits: 3_000_000, costPerHour: 41_666, runwayDays: 3 } });
    const buy = { type: "buy_compute_credits" as const, usd: 2, reason: "" };
    await runCycle(deps([buy, buy], { tee: true, observe: async () => s }));
    expect(rows().map((r) => r.guardResult)).toEqual(["ok", expect.stringMatching(/1 credit buy today/)]);
  });

  it("counts a failed credit buy against the daily cap within the cycle", async () => {
    const s = state({ base: { usdc: 10, eth: null }, compute: { credits: 3_000_000, costPerHour: 41_666, runwayDays: 3 } });
    const buy = { type: "buy_compute_credits" as const, usd: 2, reason: "" };
    let n = 0;
    await runCycle(
      deps([buy, buy], {
        tee: true,
        observe: async () => s,
        execute: async () => {
          n++;
          throw new Error("credits endpoint answered 500");
        },
      }),
    );
    expect(n).toBe(1);
    expect(rows().map((r) => r.guardResult)).toEqual(["ok", expect.stringMatching(/1 credit buy today/)]);
    expect(rows()[0]!.outcome).toMatch(/^failed/);
  });

  it("gives the tee agent its own system prompt and state text", async () => {
    const inputs: DecideInput[] = [];
    const s = state({ compute: { credits: 20_000_000, costPerHour: 57_000, runwayDays: 14.6 } });
    await runCycle(
      deps([], {
        tee: true,
        observe: async () => s,
        decide: async (input) => {
          inputs.push(input);
          return { actions: [{ type: "hold", reason: "ok" }], reasoning: "", usage: { prompt_tokens: 0, completion_tokens: 0 }, costUsd: 0, model: "m" };
        },
      }),
    );
    expect(inputs[0]!.system).toBe(systemPrompt(DEFAULT_LIMITS, 1, "tee"));
    expect(inputs[0]!.state).toBe(stateText(s, DEFAULT_LIMITS, true));
    expect(inputs[0]!.state).toMatch(/Compute \(Aleph credits\)/);
    expect(inputs[0]!.tools.map((t) => t.name)).toEqual(["stake_hbar", "buy_compute_credits", "aave_supply", "aave_withdraw", "swap_usdc_to_eth", "hold"]);
  });

  it("publishes each decision before executing it", async () => {
    const r = await runCycle(deps([{ type: "swap_usdc_to_hbar", usdc: 5, reason: "low HBAR" }, { type: "stake_hbar", nodeId: 3, reason: "yield" }]));
    expect(calls).toEqual(["publish:1", "execute:1:swap_usdc_to_hbar", "publish:2", "execute:2:stake_hbar"]);
    const [a, b] = rows();
    expect(a).toMatchObject({ action: "swap_usdc_to_hbar", guardResult: "ok", outcome: "executed: ok tx" });
    expect(JSON.parse(a!.params!)).toEqual({ usdc: 5, reason: "low HBAR" });
    expect(a!.reasoning).toContain("because");
    expect(a!.inputsDigest).toBe(createHash("sha256").update(stateText(state())).digest("hex"));
    expect(b).toMatchObject({ action: "stake_hbar", outcome: "executed: ok tx" });
    expect(r.decisions).toHaveLength(2);
  });

  it("records and publishes a guard-rejected action but never executes it", async () => {
    await runCycle(deps([{ type: "swap_usdc_to_hbar", usdc: 50, reason: "" }]));
    expect(calls).toEqual(["publish:1"]);
    expect(rows()[0]).toMatchObject({ outcome: "rejected by guard" });
    expect(rows()[0]!.guardResult).toMatch(/^rejected: .*exceeds max 20 USD/);
  });

  it("never executes in dry run", async () => {
    await runCycle(deps([{ type: "stake_hbar", nodeId: 3, reason: "" }], { dryRun: true }));
    expect(calls).toEqual(["publish:1"]);
    expect(rows()[0]).toMatchObject({ guardResult: "ok", outcome: "dry run: not executed" });
    expect(JSON.parse(rows()[0]!.params!)).toMatchObject({ dry_run: true });
    expect(rows()[0]!.dry).toBe(true);
  });

  it("marks live decisions as not dry", async () => {
    await runCycle(deps([{ type: "stake_hbar", nodeId: 3, reason: "" }]));
    expect(rows()[0]!.dry).toBe(false);
  });

  it("does not execute when publishing fails", async () => {
    await runCycle(
      deps([{ type: "stake_hbar", nodeId: 3, reason: "" }], {
        publish: async () => {
          throw new Error("hcs down");
        },
      }),
    );
    expect(calls).toEqual([]);
    expect(rows()[0]!.outcome).toMatch(/^not executed: publish failed: hcs down/);
    expect(JSON.parse(encodeDecision(rows()[0]!))).toMatchObject({ out: expect.stringMatching(/^not executed: publish failed/) });
  });

  it("records a hold for a hold-only cycle and publishes it", async () => {
    await runCycle(deps([{ type: "hold", reason: "nothing to do" }]));
    expect(calls).toEqual(["publish:1"]);
    expect(rows()[0]).toMatchObject({ action: "hold", outcome: "held", reasoning: "because" });
  });

  it("records a hold when the model output is malformed", async () => {
    const d = deps([], {
      decide: (input) =>
        decide(input, { complete: async () => ({ status: 200, json: { choices: [{ message: { content: null, tool_calls: [{ type: "function", function: { name: "stake_hbar", arguments: "{oops" } }] } }] } }), model: "m", db, env: "mainnet" }),
    });
    await runCycle(d);
    expect(rows()[0]!.action).toBe("hold");
    expect(rows()[0]!.reasoning).toMatch(/invalid arguments for stake_hbar/);
    expect(calls).toEqual(["publish:1"]);
  });

  it("records the deciding model and the escalation on each decision", async () => {
    await runCycle(
      deps([], {
        decide: async () => ({
          actions: [{ type: "hold", reason: "wait" }],
          reasoning: "strong view",
          usage: { prompt_tokens: 0, completion_tokens: 0 },
          costUsd: 0,
          model: "strong",
          escalation: { reason: "unsure", firstModel: "free", firstReasoning: "hmm" },
        }),
      }),
    );
    expect(rows()[0]).toMatchObject({ model: "strong", escalation: "unsure", firstModel: "free", firstReasoning: "hmm" });
  });

  it("records a hold when decide throws", async () => {
    await runCycle(deps(new Error("upstream down")));
    expect(rows()[0]).toMatchObject({ action: "hold", outcome: "held" });
    expect(rows()[0]!.reasoning).toMatch(/decide failed: upstream down/);
  });

  it("records an executor exception and completes the cycle", async () => {
    let n = 0;
    await runCycle(
      deps([{ type: "swap_usdc_to_hbar", usdc: 5, reason: "" }, { type: "stake_hbar", nodeId: 3, reason: "" }], {
        execute: async () => {
          if (n++ === 0) throw new Error("CONTRACT_REVERT_EXECUTED");
          return "staked";
        },
      }),
    );
    expect(rows().map((r) => r.outcome)).toEqual(["failed: CONTRACT_REVERT_EXECUTED", "executed: staked"]);
  });

  it("guards later actions against earlier ones in the same cycle", async () => {
    await runCycle(deps([{ type: "stake_hbar", nodeId: 3, reason: "" }, { type: "stake_hbar", nodeId: 5, reason: "" }]));
    expect(rows().map((r) => r.outcome)).toEqual(["executed: ok tx", "rejected by guard"]);
  });

  it("records a hold when observation fails", async () => {
    await runCycle(
      deps([{ type: "stake_hbar", nodeId: 3, reason: "" }], {
        observe: async () => {
          throw new Error("mirror down");
        },
      }),
    );
    expect(rows()[0]).toMatchObject({ action: "hold" });
    expect(rows()[0]!.reasoning).toMatch(/observation failed: mirror down/);
  });

  describe("multi-step", () => {
    const answer = (actions: Action[], reasoning = "r") => ({ actions, reasoning, usage: { prompt_tokens: 0, completion_tokens: 0 }, costUsd: 0, model: "m" });
    // Step i gets script[i]; the inputs are kept for assertions.
    function scripted(script: Action[][], over: Partial<LoopDeps> = {}) {
      const inputs: DecideInput[] = [];
      let observed = 0;
      const sleeps: number[] = [];
      const d = deps([], {
        maxSteps: 3,
        observe: async () => {
          observed++;
          return state({ hedera: { hbar: 200, usdc: 30 + (observed - 1) * 400 }, baseRunwayDays: 1 });
        },
        decide: async (input) => {
          inputs.push(input);
          return answer(script[inputs.length - 1] ?? [{ type: "hold", reason: "done" }], `reasoning ${inputs.length}`);
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        settleMs: 1234,
        ...over,
      });
      return { d, inputs, observed: () => observed, sleeps };
    }

    it("step 2 sees step 1's results and a fresh observation, and publishes before executing", async () => {
      const t = scripted([[{ type: "swap_hbar_to_usdc", hbar: 50, reason: "need USDC" }], [{ type: "bridge_to_base", usdc: 400, reason: "runway short" }]]);
      const r = await runCycle(t.d);
      expect(calls).toEqual(["publish:1", "execute:1:swap_hbar_to_usdc", "publish:2", "execute:2:bridge_to_base", "publish:3"]);
      expect(t.inputs).toHaveLength(3);
      expect(t.observed()).toBe(3);
      expect(t.sleeps).toEqual([1234, 1234]);
      const second = t.inputs[1]!;
      expect(second.state).toMatch(/^Results of step 1:\n- swap_hbar_to_usdc \{"hbar":50,"reason":"need USDC"\}: guard ok; executed: ok tx/);
      expect(second.state).toMatch(/Updated state:\n.*430 USDC/s);
      expect(second.state).toMatch(/Step 2 of 3\./);
      expect(second.history).toEqual([
        { role: "user", content: t.inputs[0]!.state },
        { role: "assistant", content: 'reasoning 1\nCalled: swap_hbar_to_usdc {"hbar":50,"reason":"need USDC"}' },
      ]);
      expect(t.inputs[0]!.state).toMatch(/Step 1 of 3\./);
      expect(t.inputs[0]!.system).toMatch(/up to 3 steps/);
      const rs = rows();
      expect(rs.map((x) => [x.step, x.action])).toEqual([
        [1, "swap_hbar_to_usdc"],
        [2, "bridge_to_base"],
        [3, "hold"],
      ]);
      expect(new Set(rs.map((x) => x.cycleId)).size).toBe(1);
      expect(rs[1]!.reasoning).toContain("reasoning 2");
      expect(r.steps.map((x) => x.step)).toEqual([1, 2, 3]);
    });

    it("stops after maxSteps even when the model keeps acting", async () => {
      const swap = (i: number): Action[] => [{ type: "swap_usdc_to_hbar", usdc: 1 + i, reason: "" }];
      const t = scripted([swap(0), swap(1), swap(2), swap(3)]);
      await runCycle(t.d);
      expect(t.inputs).toHaveLength(3);
      expect(t.inputs[2]!.state).toMatch(/Step 3 of 3 \(last/);
      expect(rows().map((x) => x.step)).toEqual([1, 2, 3]);
    });

    it("ends the cycle on a hold, even next to other actions", async () => {
      const t = scripted([[{ type: "stake_hbar", nodeId: 3, reason: "" }, { type: "hold", reason: "done" }]]);
      await runCycle(t.d);
      expect(t.inputs).toHaveLength(1);
      expect(t.observed()).toBe(1);
      expect(calls).toEqual(["publish:1", "execute:1:stake_hbar", "publish:2"]);
    });

    it("shows a guard rejection of step 1 to step 2", async () => {
      const t = scripted([[{ type: "swap_usdc_to_hbar", usdc: 25, reason: "" }]]);
      await runCycle(t.d);
      expect(calls).toEqual(["publish:1", "publish:2"]);
      expect(t.inputs[1]!.state).toMatch(/swap_usdc_to_hbar \{"usdc":25,"reason":""\}: guard rejected: swap of 25 USD exceeds max 20 USD; allowed now for [\d.]+ to 20\.00 USDC \(.*\); rejected by guard/);
      expect(t.sleeps).toEqual([]);
    });

    it("in dry run, continues on the estimated state without re-observing", async () => {
      const t = scripted([[{ type: "swap_hbar_to_usdc", hbar: 100, reason: "" }]], { dryRun: true });
      await runCycle(t.d);
      expect(t.observed()).toBe(1);
      expect(t.inputs[1]!.state).toMatch(/Dry run: nothing was executed/);
      expect(t.inputs[1]!.state).toMatch(/Hedera balances: 99\.65 HBAR, 35 USDC/);
    });

    it("in dry run, a second bridge in the cycle is rejected and the first shows as in flight", async () => {
      const b: Action = { type: "bridge_to_base", usdc: 400, reason: "" };
      const t = scripted([[b], [b]], { dryRun: true, observe: async () => state({ hedera: { hbar: 200, usdc: 830 }, baseRunwayDays: 1 }) });
      await runCycle(t.d);
      expect(rows().map((r) => r.outcome)).toEqual(["dry run: not executed", "rejected by guard", "held"]);
      expect(rows()[1]!.guardResult).toMatch(/1 bridge today, max 1 per UTC day/);
      expect(t.inputs[1]!.state).toMatch(/in flight to Base: 398 USDC/);
    });

    it("in dry run, a second Aave supply or ETH swap in the cycle is rejected on the estimated state", async () => {
      const sup: Action = { type: "aave_supply", usd: 10, reason: "" };
      const eth: Action = { type: "swap_usdc_to_eth", usd: 1, reason: "" };
      const s = () => state({ base: { usdc: 40, eth: 0.00005 }, baseSpendPerDayUsd: 0, aave: aave() });
      const t = scripted([[sup, eth], [sup, eth]], { dryRun: true, observe: async () => s() });
      await runCycle(t.d);
      expect(rows().slice(0, 4).map((r) => r.outcome)).toEqual(["dry run: not executed", "dry run: not executed", "rejected by guard", "rejected by guard"]);
      expect(rows()[2]!.guardResult).toMatch(/Aave supply at .*at most one per 24 h/);
      // 0.15 USD of ETH plus the 1 USD bought.
      expect(rows()[3]!.guardResult).toMatch(/Base ETH worth \$1\.15 >= \$0\.25/);
    });

    it("live, a re-observation counts the executed bridge as in flight and today's bridge", async () => {
      const b: Action = { type: "bridge_to_base", usdc: 400, reason: "" };
      const since = new Date(NOW - 6 * 3600_000).toISOString();
      const t = scripted([[b], [b]], {
        observe: async () => {
          const inFlight = bridgedSince(db, "mainnet", since);
          return state({ hedera: { hbar: 200, usdc: 830 }, baseRunwayDays: 1, bridgeInFlightUsdc: inFlight, counters: decisionCounters(db, "mainnet", NOW) });
        },
        execute: async (a, ctx) => {
          calls.push(`execute:${ctx.decisionId}:${a.type}`);
          insertEntry(db, { env: "mainnet", kind: "bridge", chain: "hedera", asset: "USDC", amount: "-400.000000", usdValue: -5, ts: new Date(NOW).toISOString() });
          return "ok tx";
        },
      });
      await runCycle(t.d);
      expect(calls.filter((c) => c.startsWith("execute"))).toEqual(["execute:1:bridge_to_base"]);
      expect(rows()[1]!.guardResult).toMatch(/1 bridge today/);
      expect(t.inputs[1]!.state).toMatch(/in flight to Base: 398 USDC/);
    });

    it("a single-step cycle has no step lines", async () => {
      const t = scripted([[{ type: "hold", reason: "x" }]], { maxSteps: 1 });
      await runCycle(t.d);
      expect(t.inputs[0]!.state).not.toMatch(/Step 1/);
      expect(t.inputs[0]!.system).not.toMatch(/steps/);
    });
  });
});

describe("startLoop scheduling", () => {
  const INTERVAL = 4 * 3600_000;
  const T0 = Date.parse("2026-12-04T00:00:00.000Z");
  const seed = (env: "testnet" | "mainnet", ts: number) =>
    insertDecision(db, { cycleId: `c-${env}-${ts}`, env, action: "hold", ts: new Date(ts).toISOString() });
  const loopDeps = (env: "testnet" | "mainnet", cycles: string[]): LoopDeps => ({
    ...deps([{ type: "hold", reason: "r" }], { env }),
    maxSteps: 1,
    now: () => Date.now(),
    log: () => {},
    observe: async () => {
      cycles.push(env);
      return state();
    },
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 3600_000);
  });
  afterEach(() => vi.useRealTimers());

  it("waits for the remainder of the interval after a restart", async () => {
    seed("testnet", T0);
    const cycles: string[] = [];
    const logs: string[] = [];
    const stop = startLoop({ ...loopDeps("testnet", cycles), log: (l) => logs.push(l) }, INTERVAL);
    expect(logs[0]).toBe(`testnet next cycle at ${new Date(T0 + INTERVAL).toISOString()} (last ${new Date(T0).toISOString()})`);
    await vi.advanceTimersByTimeAsync(3 * 3600_000 - 1);
    expect(cycles).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(cycles).toEqual(["testnet"]);
    stop();
  });

  it("runs now when the last cycle is older than the interval", async () => {
    vi.setSystemTime(T0 + 5 * 3600_000);
    seed("testnet", T0);
    const cycles: string[] = [];
    const stop = startLoop(loopDeps("testnet", cycles), INTERVAL);
    await vi.advanceTimersByTimeAsync(0);
    expect(cycles).toEqual(["testnet"]);
    stop();
  });

  it("runs now without a previous cycle, then keeps the cadence from the recorded cycle", async () => {
    const cycles: string[] = [];
    const stop = startLoop(loopDeps("testnet", cycles), INTERVAL);
    await vi.advanceTimersByTimeAsync(0);
    expect(cycles).toEqual(["testnet"]);
    await vi.advanceTimersByTimeAsync(INTERVAL - 1000);
    expect(cycles).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cycles).toHaveLength(2);
    stop();
  });

  it("schedules each env from its own last cycle", async () => {
    seed("testnet", T0);
    seed("mainnet", T0 - 5 * 3600_000);
    const cycles: string[] = [];
    const stops = [startLoop(loopDeps("testnet", cycles), INTERVAL), startLoop(loopDeps("mainnet", cycles), INTERVAL)];
    await vi.advanceTimersByTimeAsync(0);
    expect(cycles).toEqual(["mainnet"]);
    await vi.advanceTimersByTimeAsync(3 * 3600_000);
    expect(cycles).toEqual(["mainnet", "testnet"]);
    stops.forEach((s) => s());
  });

  it("logs process and system memory after each cycle in TEE mode only", async () => {
    const lines: string[] = [];
    const memory = (l: string) => /^mainnet memory: rss \d+ MiB, system free \d+ of \d+ MiB$/.test(l);
    const stops = [
      startLoop({ ...loopDeps("mainnet", []), tee: true, log: (l) => lines.push(l) }, INTERVAL),
      startLoop({ ...loopDeps("testnet", []), log: (l) => lines.push(l) }, INTERVAL),
    ];
    await vi.advanceTimersByTimeAsync(0);
    expect(lines.filter(memory)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(lines.filter(memory)).toHaveLength(2);
    expect(lines.filter((l) => l.includes("memory"))).toHaveLength(2);
    stops.forEach((s) => s());
  });
});
