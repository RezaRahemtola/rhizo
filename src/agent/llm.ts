import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import type { ChatBody, Usage } from "../gateway/pricing.js";
import { ACTION_ARGS, type Action, type ToolDef } from "./actions.js";

/** What the upstream took for one call, at cost. */
export type InferenceSpend = { costAtomic: bigint; tx?: string; payTo?: string };

export type Completion = { status: number; json: any; spend?: InferenceSpend };

/** One chat completion through the gateway's upstream routing. A thrown error may carry `spend`. */
export type CompleteFn = (body: ChatBody) => Promise<Completion>;

export type DecideDeps = {
  complete: CompleteFn;
  model: string;
  db: Db;
  env: Env;
  maxTokens?: number;
};

export type DecideResult = { actions: Action[]; reasoning: string; usage: Usage; costUsd: number };

const hold = (reason: string): Action => ({ type: "hold", reason });

function toAction(name: string, rawArgs: string, offered: Set<string>): Action {
  if (!offered.has(name) || !Object.hasOwn(ACTION_ARGS, name)) return hold(`invalid tool: ${name}`);
  const schema = ACTION_ARGS[name as Action["type"]];
  try {
    return { type: name, ...schema.parse(JSON.parse(rawArgs || "{}")) } as Action;
  } catch (e) {
    return hold(`invalid arguments for ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Records the agent's own inference as `agent_inference_cost` at cost (no markup). Without a Base tx
 * the row stays pending with its pay-to, so the upstream linker can attach the transfer later.
 */
export function recordInferenceCost(db: Db, env: Env, model: string, spend: InferenceSpend): number {
  const id = insertEntry(db, {
    env,
    kind: "agent_inference_cost",
    chain: "base",
    asset: "USDC",
    amount: formatUsdc(-spend.costAtomic),
    usdValue: -Number(spend.costAtomic) / 1e6,
    txId: spend.tx,
    explorerUrl: spend.tx ? basescanTx(spend.tx) : undefined,
    linkStatus: spend.tx ? "linked" : "pending",
    note: `Agent reasoning: ${model}`,
  });
  db.prepare(
    `UPDATE ledger_entries SET upstream_cost = ?, upstream_pay_to = ?, upstream_tx = ?, upstream_explorer_url = ?, upstream_link = ? WHERE id = ?`,
  ).run(
    formatUsdc(spend.costAtomic),
    spend.payTo ?? null,
    spend.tx ?? null,
    spend.tx ? basescanTx(spend.tx) : null,
    spend.tx ? "linked" : "pending",
    id,
  );
  return id;
}

export async function decide(input: { system: string; state: string; tools: ToolDef[] }, deps: DecideDeps): Promise<DecideResult> {
  const body: ChatBody = {
    model: deps.model,
    messages: [
      { role: "system", content: input.system },
      { role: "user", content: input.state },
    ],
    tools: input.tools.map((t) => ({ type: "function" as const, function: t })),
    tool_choice: "auto",
    max_tokens: deps.maxTokens ?? 1024,
  };
  let out: Completion;
  try {
    out = await deps.complete(body);
  } catch (err) {
    // A payment can settle even when the completion then fails: the cost row is written either way.
    const spend = (err as { spend?: InferenceSpend } | null)?.spend;
    if (spend && spend.costAtomic > 0n) recordInferenceCost(deps.db, deps.env, deps.model, spend);
    throw err;
  }
  if (out.spend && out.spend.costAtomic > 0n) recordInferenceCost(deps.db, deps.env, deps.model, out.spend);
  const costUsd = Number(out.spend?.costAtomic ?? 0n) / 1e6;
  if (out.status < 200 || out.status >= 300) {
    throw new Error(`inference failed with ${out.status}: ${String(out.json?.error?.message ?? "").slice(0, 200)}`);
  }

  const u = out.json?.usage;
  const usage: Usage = {
    prompt_tokens: u?.prompt_tokens ?? 0,
    completion_tokens: u?.completion_tokens ?? 0,
    prompt_tokens_details: { cached_tokens: u?.prompt_tokens_details?.cached_tokens ?? 0 },
  };
  const message = out.json?.choices?.[0]?.message;
  const text = typeof message?.content === "string" ? message.content : "";
  const rawCalls: any[] = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  const calls = rawCalls.flatMap((c) => (c?.type === "function" && c.function ? [c.function as { name: string; arguments: string }] : []));
  const offered = new Set(input.tools.map((t) => t.name));
  const actions =
    calls.length > 0 ? calls.map((c) => toAction(String(c.name), String(c.arguments ?? ""), offered)) : [hold(text || "no action returned")];
  return { actions, reasoning: text, usage, costUsd };
}
