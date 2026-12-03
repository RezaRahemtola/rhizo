import { beforeEach, describe, expect, it } from "vitest";
import type OpenAI from "openai";
import { decide, type DecideDeps } from "../../src/agent/llm.js";
import type { ToolDef } from "../../src/agent/actions.js";
import { openDb, type Db } from "../../src/db/index.js";
import { listEntries } from "../../src/db/ledger.js";

const tools: ToolDef[] = [
  { name: "hold", description: "do nothing", parameters: { type: "object", properties: { reason: { type: "string" } } } },
  { name: "open_position", description: "open", parameters: { type: "object" } },
];

function fakeClient(message: Record<string, unknown>, usage: Record<string, unknown> = { prompt_tokens: 1000, completion_tokens: 200 }) {
  const calls: unknown[] = [];
  const client = {
    chat: { completions: { create: async (body: unknown) => (calls.push(body), { choices: [{ message }], usage }) } },
  } as unknown as OpenAI;
  return { client, calls };
}

const toolCall = (name: string, args: string) => ({ id: "c", type: "function", function: { name, arguments: args } });

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

const deps = (client: OpenAI, extra: Partial<DecideDeps> = {}): DecideDeps => ({
  client,
  model: "test/model",
  db,
  env: "testnet",
  prices: { inPrice: 1e-6, outPrice: 4e-6 },
  ...extra,
});

describe("decide", () => {
  it("maps tool calls to typed actions", async () => {
    const { client, calls } = fakeClient({
      content: "going long",
      tool_calls: [
        toolCall("open_position", JSON.stringify({ coin: "#10", asset: 10, side: "yes", shares: 5, limitPx: 0.42 })),
        toolCall("hold", JSON.stringify({ reason: "enough" })),
      ],
    });
    const r = await decide({ system: "s", state: "st", tools }, deps(client));
    expect(r.actions).toEqual([
      { type: "open_position", coin: "#10", asset: 10, side: "yes", shares: 5, limitPx: 0.42 },
      { type: "hold", reason: "enough" },
    ]);
    expect(r.reasoning).toBe("going long");
    expect(r.usage.prompt_tokens).toBe(1000);
    const body = calls[0] as any;
    expect(body.model).toBe("test/model");
    expect(body.tools[0]).toEqual({ type: "function", function: tools[0] });
    expect(body.messages).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "st" },
    ]);
  });

  it("maps an unknown tool to hold", async () => {
    const { client } = fakeClient({ content: null, tool_calls: [toolCall("rm_rf", "{}")] });
    const r = await decide({ system: "s", state: "st", tools }, deps(client));
    expect(r.actions).toEqual([{ type: "hold", reason: "invalid tool: rm_rf" }]);
  });

  it("maps invalid JSON arguments to hold with the parse error", async () => {
    const { client } = fakeClient({ content: null, tool_calls: [toolCall("open_position", "{nope")] });
    const r = await decide({ system: "s", state: "st", tools }, deps(client));
    expect(r.actions).toHaveLength(1);
    const a = r.actions[0]!;
    expect(a.type).toBe("hold");
    expect(a.type === "hold" && a.reason).toMatch(/^invalid arguments for open_position: /);
  });

  it("maps arguments of the wrong shape to hold", async () => {
    const { client } = fakeClient({ content: null, tool_calls: [toolCall("open_position", JSON.stringify({ coin: "#1" }))] });
    const r = await decide({ system: "s", state: "st", tools }, deps(client));
    expect(r.actions[0]).toMatchObject({ type: "hold" });
  });

  it("maps no tool call to hold with the message text", async () => {
    const { client } = fakeClient({ content: "I would wait." });
    const r = await decide({ system: "s", state: "st", tools }, deps(client));
    expect(r.actions).toEqual([{ type: "hold", reason: "I would wait." }]);
  });

  it("costs from usage and prices and records a pending base ledger row", async () => {
    const { client } = fakeClient({ content: "x" });
    const r = await decide({ system: "s", state: "st", tools }, deps(client));
    expect(r.costUsd).toBeCloseTo(0.0018, 9);
    const rows = listEntries(db, "testnet", 10, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "agent_inference_cost",
      chain: "base",
      asset: "USDC",
      amount: "-0.001800",
      usdValue: -0.0018,
      linkStatus: "pending",
      note: "test/model",
    });
  });

  it("prefers the amount actually paid and records its transaction", async () => {
    const { client } = fakeClient({ content: "x" });
    const r = await decide(
      { system: "s", state: "st", tools },
      deps(client, { takePayment: () => ({ amountAtomic: 2500n, transaction: "0xabc" }) }),
    );
    expect(r.costUsd).toBeCloseTo(0.0025, 9);
    const row = listEntries(db, "testnet", 10, 0)[0]!;
    expect(row.amount).toBe("-0.002500");
    expect(row.txId).toBe("0xabc");
    expect(row.explorerUrl).toBe("https://basescan.org/tx/0xabc");
    expect(row.linkStatus).toBe("pending");
  });

  it("discounts cached prompt tokens", async () => {
    const { client } = fakeClient(
      { content: "x" },
      { prompt_tokens: 1000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 500 } },
    );
    const r = await decide(
      { system: "s", state: "st", tools },
      deps(client, { prices: { inPrice: 1e-6, outPrice: 4e-6, cachedPrice: 1e-7 } }),
    );
    expect(r.costUsd).toBeCloseTo(500e-6 + 500e-7, 9);
  });
});

describe("decide failure and tool filtering", () => {
  it("records the cost row when the call throws after payment, then rethrows", async () => {
    const client = {
      chat: { completions: { create: async () => { throw new Error("upstream 500"); } } },
    } as unknown as OpenAI;
    await expect(
      decide(
        { system: "s", state: "st", tools },
        deps(client, { takePayment: () => ({ amountAtomic: 1000n, transaction: "0xdead" }) }),
      ),
    ).rejects.toThrow("upstream 500");
    const rows = listEntries(db, "testnet", 10, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: "-0.001000", txId: "0xdead", linkStatus: "pending" });
  });

  it("writes no row when the call throws without a payment", async () => {
    const client = {
      chat: { completions: { create: async () => { throw new Error("network down"); } } },
    } as unknown as OpenAI;
    await expect(decide({ system: "s", state: "st", tools }, deps(client))).rejects.toThrow("network down");
    expect(listEntries(db, "testnet", 10, 0)).toHaveLength(0);
  });

  it("discards a stale payment from before the call", async () => {
    const { client } = fakeClient({ content: "x" });
    let pending: { amountAtomic: bigint } | undefined = { amountAtomic: 999999n };
    const takePayment = () => {
      const p = pending;
      pending = undefined;
      return p;
    };
    const r = await decide({ system: "s", state: "st", tools }, deps(client, { takePayment }));
    expect(r.costUsd).toBeCloseTo(0.0018, 9);
  });

  it("maps a tool that was not offered to hold", async () => {
    const { client } = fakeClient({
      content: null,
      tool_calls: [toolCall("fund_hyperliquid", JSON.stringify({ usd: 100 }))],
    });
    const r = await decide({ system: "s", state: "st", tools }, deps(client));
    expect(r.actions).toEqual([{ type: "hold", reason: "invalid tool: fund_hyperliquid" }]);
  });
});
