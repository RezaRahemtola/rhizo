import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import type { ChatBody, Usage } from "../gateway/pricing.js";
import { ACTION_ARGS, ESCALATE_TOOL, type Action, type ToolDef } from "./actions.js";
import { log } from "../log.js";

/** What the upstream took for one call, at cost. */
export type InferenceSpend = { costAtomic: bigint; tx?: string; payTo?: string };

export type Completion = { status: number; json: any; spend?: InferenceSpend; retryAfterSec?: number };

/** One chat completion through the gateway's upstream routing. A thrown error may carry `spend`. */
export type CompleteFn = (body: ChatBody) => Promise<Completion>;

export type DecideDeps = {
  complete: CompleteFn;
  model: string;
  db: Db;
  env: Env;
  maxTokens?: number;
};

export type DecideResult = {
  actions: Action[];
  reasoning: string;
  usage: Usage;
  costUsd: number;
  model: string;
  /** Set when the model called the offered `escalate` tool; its other calls are still in `actions`. */
  escalate?: string;
  /** Set when the output had no tool call or an invalid one (mapped to hold in `actions`). */
  issue?: string;
};

export type Escalation = { reason: string; firstModel: string; firstReasoning: string };
export type AgentDecision = DecideResult & { escalation?: Escalation };
export type ChatTurn = { role: "user" | "assistant"; content: string };
/** `history` holds the earlier steps of the cycle; `state` is the latest user message. */
export type DecideInput = { system: string; state: string; tools: ToolDef[]; history?: ChatTurn[] };

const hold = (reason: string): Action => ({ type: "hold", reason });
const errMsg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0]! : String(e)).slice(0, 300);

function toAction(name: string, rawArgs: string, offered: Set<string>): { action: Action; invalid?: string } {
  const invalid = (why: string) => ({ action: hold(why), invalid: why });
  if (!offered.has(name) || !Object.hasOwn(ACTION_ARGS, name)) return invalid(`invalid tool: ${name}`);
  const schema = ACTION_ARGS[name as Action["type"]];
  try {
    return { action: { type: name, ...schema.parse(JSON.parse(rawArgs || "{}")) } as Action };
  } catch (e) {
    return invalid(`invalid arguments for ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function escalateReason(rawArgs: string): string {
  try {
    const r = (JSON.parse(rawArgs || "{}") as { reason?: unknown } | null)?.reason;
    if (typeof r === "string" && r.trim()) return r.trim();
  } catch {
    // an escalation stands even with unreadable arguments
  }
  return "no reason given";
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

/** Default completion budget: the free reasoning models spend most of it thinking before their tool calls. */
export const DECIDE_MAX_TOKENS = 4096;

export async function decide(input: DecideInput, deps: DecideDeps): Promise<DecideResult> {
  const body: ChatBody = {
    model: deps.model,
    messages: [
      { role: "system", content: input.system },
      ...(input.history ?? []),
      { role: "user", content: input.state },
    ],
    tools: input.tools.map((t) => ({ type: "function" as const, function: t })),
    tool_choice: "auto",
    max_tokens: deps.maxTokens ?? DECIDE_MAX_TOKENS,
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
    throw Object.assign(new Error(`inference failed with ${out.status}: ${String(out.json?.error?.message ?? "").slice(0, 200)}`), {
      status: out.status,
      retryAfterSec: out.retryAfterSec,
    });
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
  let escalate: string | undefined;
  let issue: string | undefined = calls.length === 0 ? "no tool call" : undefined;
  const actions: Action[] = [];
  for (const c of calls) {
    const name = String(c.name);
    if (name === ESCALATE_TOOL.name && offered.has(name)) {
      escalate ??= escalateReason(String(c.arguments ?? ""));
      continue;
    }
    const r = toAction(name, String(c.arguments ?? ""), offered);
    issue ??= r.invalid;
    actions.push(r.action);
  }
  if (calls.length === 0) actions.push(hold(text || "no action returned"));
  return { actions, reasoning: text, usage, costUsd, model: deps.model, escalate, issue };
}

const RATE_LIMIT_WAIT_DEFAULT_SEC = 30;
const RATE_LIMIT_WAIT_MAX_SEC = 60;

/** Seconds to wait when every error is a 429; undefined when any failure was something else. */
function rateLimitWaitSec(errors: unknown[]): number | undefined {
  if (errors.length === 0 || !errors.every((e) => (e as { status?: unknown } | null)?.status === 429)) return undefined;
  const hints = errors.map((e) => (e as { retryAfterSec?: unknown }).retryAfterSec).filter((s): s is number => typeof s === "number");
  return Math.min(hints.length > 0 ? Math.max(...hints) : RATE_LIMIT_WAIT_DEFAULT_SEC, RATE_LIMIT_WAIT_MAX_SEC);
}

/**
 * Tries each model in order and returns the first that answers; a saturated free model (429, 5xx, error) falls through.
 * When every model answered 429, waits once for the upstream's Retry-After (default 30 s, capped at 60 s) and runs the chain again.
 */
export async function decideWithFallback(
  input: DecideInput,
  models: readonly string[],
  run: (model: string, input: DecideInput) => Promise<DecideResult>,
): Promise<DecideResult> {
  let last: unknown = new Error("no model configured");
  for (let pass = 0; pass < 2; pass++) {
    const errors: unknown[] = [];
    for (const model of models) {
      try {
        return await run(model, input);
      } catch (e) {
        last = e;
        errors.push(e);
        log.warn(`[agent] ${model} failed, trying the next free model: ${errMsg(e)}`);
      }
    }
    const waitSec = pass === 0 ? rateLimitWaitSec(errors) : undefined;
    if (waitSec === undefined) break;
    log.warn(`[agent] every free model is rate limited, retrying the chain in ${waitSec}s`);
    await new Promise((r) => setTimeout(r, waitSec * 1000));
  }
  throw last;
}

export type EscalatingDeps = {
  /** Free model, offered the escalate tool. */
  first: (input: DecideInput) => Promise<DecideResult>;
  /** Stronger model, never offered the escalate tool. */
  second: (input: DecideInput) => Promise<DecideResult>;
  firstModel: string;
  secondModel: string;
};

const FIRST_PASS_NOTE =
  "If you are unsure, the numbers are borderline, or you would move funds (swap, bridge, Aave, liquidity, compute credits), call escalate instead of acting: a stronger model then decides. Fund moves you propose are never executed without it.";

const FUND_MOVES = new Set<Action["type"]>([
  "swap_hbar_to_usdc",
  "swap_usdc_to_hbar",
  "bridge_to_base",
  "aave_supply",
  "aave_withdraw",
  "swap_usdc_to_eth",
  "saucerswap_add_liquidity",
  "saucerswap_remove_liquidity",
  "buy_compute_credits",
]);
const movesFunds = (a: Action) => FUND_MOVES.has(a.type);

/**
 * Free first pass; a second pass with the stronger model when the first escalates, proposes a fund move (swap, bridge, Aave, LP, compute credits), fails or
 * returns unusable output. On escalation the first pass's actions are discarded. Never throws.
 */
export async function decideWithEscalation(input: DecideInput, deps: EscalatingDeps): Promise<AgentDecision> {
  let first: DecideResult | undefined;
  let reason: string | undefined;
  try {
    first = await deps.first({ ...input, system: `${input.system}\n${FIRST_PASS_NOTE}`, tools: [...input.tools, ESCALATE_TOOL] });
    const swaps = first.actions.filter(movesFunds);
    if (first.escalate !== undefined) reason = first.escalate;
    else if (first.issue) reason = `first pass output unusable: ${first.issue}`;
    else if (swaps.length > 0) reason = `first pass proposed ${swaps.map((a) => a.type).join(", ")}; only the stronger model may move funds`;
  } catch (e) {
    reason = `first pass failed: ${errMsg(e)}`;
  }
  if (first && reason === undefined) return first;

  const escalation: Escalation = { reason: reason!, firstModel: first?.model ?? deps.firstModel, firstReasoning: first?.reasoning.trim() ?? "" };
  const proposed = first?.actions.filter((a) => a.type !== "hold") ?? [];
  const state = [
    input.state,
    "",
    `A first-pass model (${escalation.firstModel}) escalated this cycle to you; its actions were discarded and you decide.`,
    `Its reasoning: ${escalation.firstReasoning || "(none)"}`,
    ...(proposed.length > 0 ? [`It proposed: ${proposed.map((a) => JSON.stringify(a)).join("; ")}`] : []),
    `Escalation reason: ${escalation.reason}`,
  ].join("\n");
  try {
    const second = await deps.second({ ...input, state, tools: input.tools.filter((t) => t.name !== ESCALATE_TOOL.name) });
    return { ...second, escalation };
  } catch (e) {
    return {
      actions: [hold(`escalation to ${deps.secondModel} failed: ${errMsg(e)}`)],
      reasoning: "",
      usage: { prompt_tokens: 0, completion_tokens: 0 },
      costUsd: 0,
      model: deps.secondModel,
      escalation,
    };
  }
}
