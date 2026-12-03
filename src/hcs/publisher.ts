import type { Env } from "../config.js";
import { getDecision, type DecisionRow } from "../db/decisions.js";
import type { Db } from "../db/index.js";
import { setHcsSeq, unpublished, type LedgerRow } from "../db/ledger.js";
import { encodeDecision, encodeLedger } from "./encode.js";

export type Topics = Partial<Record<Env, { ledgerTopic: string; decisionsTopic: string }>>;

export type PublisherDeps = {
  db: Db;
  /** Submits one message and resolves to its topic sequence number. */
  submit: (topic: string, msg: string) => Promise<number>;
  topics: Topics;
  intervalMs: number;
};

const BATCH = 50;

type Active = { deps: PublisherDeps; run: <T>(job: () => Promise<T>) => Promise<T> };
let active: Active | null = null;

// Every publish goes through one promise chain, so the poller and publishDecisionNow never submit the
// same row twice and messages reach each topic in row id order.
export function startPublisher(deps: PublisherDeps): () => void {
  let chain: Promise<unknown> = Promise.resolve();
  const run = <T>(job: () => Promise<T>): Promise<T> => {
    const result = chain.then(job);
    chain = result.catch(() => undefined);
    return result;
  };
  const self: Active = { deps, run };
  active = self;

  let queued = false;
  const tick = () => {
    if (queued) return;
    queued = true;
    void run(async () => {
      queued = false;
      await publishPending(deps);
    });
  };
  tick();
  const timer = setInterval(tick, deps.intervalMs);
  return () => {
    clearInterval(timer);
    if (active === self) active = null;
  };
}

async function publishRow(
  deps: PublisherDeps,
  table: "ledger_entries" | "decisions",
  row: LedgerRow | DecisionRow,
  topic: string,
): Promise<number> {
  const msg = table === "ledger_entries" ? encodeLedger(row as LedgerRow) : encodeDecision(row as DecisionRow);
  const seq = await deps.submit(topic, msg);
  setHcsSeq(deps.db, table, row.id, topic, seq);
  return seq;
}

// A failed row blocks later rows of the same env and table until the next tick, keeping topic order.
async function publishPending(deps: PublisherDeps): Promise<void> {
  for (const table of ["ledger_entries", "decisions"] as const) {
    const rows: (LedgerRow | DecisionRow)[] = unpublished(deps.db, table as "ledger_entries", BATCH);
    const blocked = new Set<Env>();
    for (const row of rows) {
      const t = deps.topics[row.env];
      if (!t || blocked.has(row.env)) continue;
      try {
        await publishRow(deps, table, row, table === "ledger_entries" ? t.ledgerTopic : t.decisionsTopic);
      } catch (err) {
        blocked.add(row.env);
        console.error(`[hcs] submit failed table=${table} id=${row.id}: ${errorMessage(err)}`);
      }
    }
  }
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200);

// Resolves with the decision's topic sequence number; rejects if it (or an earlier decision of the same
// env) could not be submitted.
export function publishDecisionNow(decisionId: number): Promise<number> {
  if (!active) return Promise.reject(new Error("publisher not started"));
  const { deps, run } = active;
  return run(async () => {
    const target = getDecision(deps.db, decisionId);
    if (!target) throw new Error(`decision ${decisionId} not found`);
    if (target.hcsSeq !== null) return target.hcsSeq;
    const topic = deps.topics[target.env]?.decisionsTopic;
    if (!topic) throw new Error(`no decisions topic for ${target.env}`);
    for (;;) {
      const next = unpublished(deps.db, "decisions", BATCH).find((r) => r.env === target.env && r.id <= decisionId);
      if (!next) break;
      const seq = await publishRow(deps, "decisions", next, topic);
      if (next.id === decisionId) return seq;
    }
    throw new Error(`decision ${decisionId} was not published`);
  });
}
