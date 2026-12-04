import { beforeEach, describe, expect, it } from "vitest";
import type { Action } from "../../src/agent/actions.js";
import { decide } from "../../src/agent/llm.js";
import { runCycle, type LoopDeps } from "../../src/agent/loop.js";
import { stateText } from "../../src/agent/prompt.js";
import { openDb, type Db } from "../../src/db/index.js";
import { listDecisions } from "../../src/db/decisions.js";
import { createHash } from "node:crypto";
import { encodeDecision } from "../../src/hcs/encode.js";
import { state } from "./fixtures.js";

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
    now: () => NOW,
    log: () => {},
    ...over,
  };
}

const rows = () => listDecisions(db, "mainnet", 50).reverse();

describe("runCycle", () => {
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
});
