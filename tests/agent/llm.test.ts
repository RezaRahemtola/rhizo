import { beforeEach, describe, expect, it } from "vitest";
import { decide, type Completion, type DecideDeps } from "../../src/agent/llm.js";
import type { ToolDef } from "../../src/agent/actions.js";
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
    expect(calls[0].max_tokens).toBe(1024);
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
