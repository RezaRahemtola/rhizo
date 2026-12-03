import type OpenAI from "openai";
import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import type { Usage } from "../gateway/pricing.js";
import type { Payment } from "../base/x402client.js";
import { ACTION_ARGS, type Action, type ToolDef } from "./actions.js";

/** USD per token as the upstream bills them. */
export type TokenPrices = { inPrice: number; outPrice: number; cachedPrice?: number };

export type DecideDeps = {
  client: OpenAI;
  model: string;
  db: Db;
  env: Env;
  /** Fallback for `costUsd` when no settled payment is available. */
  prices?: TokenPrices;
  /** Returns the payment settled for the call just made (see `PaidFetch.takePayment`). */
  takePayment?: () => Payment | undefined;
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

function usageCostUsd(usage: Usage, p: TokenPrices): number {
  const cached = Math.min(usage.prompt_tokens_details?.cached_tokens ?? 0, usage.prompt_tokens);
  return (
    (usage.prompt_tokens - cached) * p.inPrice +
    cached * (p.cachedPrice ?? p.inPrice) +
    usage.completion_tokens * p.outPrice
  );
}

export async function decide(
  input: { system: string; state: string; tools: ToolDef[] },
  deps: DecideDeps,
): Promise<DecideResult> {
  deps.takePayment?.();
  let res: OpenAI.Chat.ChatCompletion | undefined;
  let failure: unknown;
  try {
    res = await deps.client.chat.completions.create({
      model: deps.model,
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: input.state },
      ],
      tools: input.tools.map((t) => ({ type: "function" as const, function: t })),
      tool_choice: "auto",
    });
  } catch (e) {
    failure = e;
  }
  const usage: Usage = {
    prompt_tokens: res?.usage?.prompt_tokens ?? 0,
    completion_tokens: res?.usage?.completion_tokens ?? 0,
    prompt_tokens_details: { cached_tokens: res?.usage?.prompt_tokens_details?.cached_tokens ?? 0 },
  };

  // A payment can settle even when the completion then fails: the cost row is written either way.
  const payment = deps.takePayment?.();
  let costUsd = 0;
  if (payment) costUsd = Number(payment.amountAtomic) / 1e6;
  else if (deps.prices && !failure) costUsd = usageCostUsd(usage, deps.prices);
  else if (!failure) console.warn(`decide: no payment or prices for ${deps.model}, recording zero cost`);
  if (payment || !failure) {
    const atomic = payment?.amountAtomic ?? BigInt(Math.round(costUsd * 1e6));
    insertEntry(deps.db, {
      env: deps.env,
      kind: "agent_inference_cost",
      chain: "base",
      asset: "USDC",
      amount: formatUsdc(-atomic),
      usdValue: -costUsd,
      txId: payment?.transaction,
      explorerUrl: payment?.transaction ? basescanTx(payment.transaction) : undefined,
      linkStatus: "pending",
      note: deps.model,
    });
  }
  if (failure) throw failure;

  const message = res?.choices[0]?.message;
  const text = message?.content ?? "";
  const calls = (message?.tool_calls ?? []).flatMap((c) => (c.type === "function" ? [c.function] : []));
  const offered = new Set(input.tools.map((t) => t.name));
  const actions =
    calls.length > 0 ? calls.map((c) => toAction(c.name, c.arguments, offered)) : [hold(text || "no action returned")];
  return { actions, reasoning: text, usage, costUsd };
}
