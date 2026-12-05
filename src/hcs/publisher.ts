import type { Env } from "../config.js";
import { getDecision, type DecisionRow } from "../db/decisions.js";
import type { Db } from "../db/index.js";
import { setHcsError, setHcsSeq, unpublished, type LedgerRow } from "../db/ledger.js";
import { encodeDecision, encodeLedger } from "./encode.js";
import { log } from "../log.js";

export type Topics = Partial<Record<Env, { ledgerTopic: string; decisionsTopic: string }>>;

export type PublisherDeps = {
  db: Db;
  /** Submits one message and resolves to its topic sequence number, with the submit transaction id when known. */
  submit: (topic: string, msg: string) => Promise<number | { seq: number; txId?: string }>;
  topics: Topics;
  intervalMs: number;
  /** Defaults to 30 s. A timeout counts as a failed attempt. */
  submitTimeoutMs?: number;
};

const BATCH = 50;
const MAX_PERMANENT_FAILURES = 5;
// Only row-specific errors give up. Config errors (bad key or topic) are systemic and retry forever.
const PERMANENT = /MESSAGE_SIZE_TOO_LARGE|TRANSACTION_OVERSIZE/i;
const LOG_INTERVAL_MS = 60_000;

type Table = "ledger_entries" | "decisions";
type Active = { deps: PublisherDeps; run: <T>(job: () => Promise<T>) => Promise<T> };
let active: Active | null = null;

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 200);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`submit timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

// Every publish goes through one promise chain, so the poller and publishDecisionNow never submit the
// same row twice. Messages reach each topic in row id order, except sales: a sale is skipped while
// pending and published once final, so it can land after rows inserted later.
export function startPublisher(deps: PublisherDeps): () => void {
  let chain: Promise<unknown> = Promise.resolve();
  let stopped = false;
  const run = <T>(job: () => Promise<T>): Promise<T> => {
    const result = chain.then(() => {
      if (stopped) throw new Error("publisher stopped");
      return job();
    });
    chain = result.catch(() => undefined);
    return result;
  };
  const self: Active = { deps, run };
  active = self;

  let queued = false;
  const tick = () => {
    if (queued) return;
    queued = true;
    run(async () => {
      queued = false;
      await publishPending(deps);
    }).catch((err) => log.error(`[hcs] publish pass failed: ${errorMessage(err)}`));
  };
  tick();
  const timer = setInterval(tick, deps.intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
    if (active === self) active = null;
  };
}

// Consecutive permanent failures per row; a row that reaches the limit is marked hcs_error and skipped.
const lastLogs = new WeakMap<PublisherDeps, Map<Env, number>>();
const failureCounts = new WeakMap<PublisherDeps, Map<string, number>>();

async function publishRow(deps: PublisherDeps, table: Table, row: LedgerRow | DecisionRow, topic: string): Promise<number> {
  const msg = table === "ledger_entries" ? encodeLedger(row as LedgerRow) : encodeDecision(row as DecisionRow);
  const key = `${table}:${row.id}`;
  const failures = failureCounts.get(deps) ?? failureCounts.set(deps, new Map()).get(deps)!;
  try {
    const res = await withTimeout(deps.submit(topic, msg), deps.submitTimeoutMs ?? 30_000);
    const seq = typeof res === "number" ? res : res.seq;
    setHcsSeq(deps.db, table, row.id, topic, seq, typeof res === "number" ? undefined : res.txId);
    failures.delete(key);
    return seq;
  } catch (err) {
    const message = errorMessage(err);
    if (PERMANENT.test(message)) {
      const n = (failures.get(key) ?? 0) + 1;
      if (n >= MAX_PERMANENT_FAILURES) {
        failures.delete(key);
        setHcsError(deps.db, table, row.id, message);
        log.error(`[hcs] giving up table=${table} id=${row.id}: ${message}`);
      } else {
        failures.set(key, n);
      }
    }
    throw err;
  }
}

// A failed row blocks later rows of the same env and table until the next tick, keeping topic order.
async function publishPending(deps: PublisherDeps): Promise<void> {
  const lastLogged = lastLogs.get(deps) ?? lastLogs.set(deps, new Map()).get(deps)!;
  const envs = (Object.keys(deps.topics) as Env[]).filter((e) => deps.topics[e]);
  for (const table of ["ledger_entries", "decisions"] as const) {
    const rows: (LedgerRow | DecisionRow)[] = unpublished(deps.db, table as "ledger_entries", BATCH, envs);
    const blocked = new Set<Env>();
    for (const row of rows) {
      const t = deps.topics[row.env];
      if (!t || blocked.has(row.env)) continue;
      try {
        await publishRow(deps, table, row, table === "ledger_entries" ? t.ledgerTopic : t.decisionsTopic);
      } catch (err) {
        blocked.add(row.env);
        const now = Date.now();
        if (now - (lastLogged.get(row.env) ?? -Infinity) >= LOG_INTERVAL_MS) {
          lastLogged.set(row.env, now);
          log.warn(`[hcs] submit failed env=${row.env} table=${table} id=${row.id}: ${errorMessage(err)}`);
        }
      }
    }
  }
}

// Resolves with the decision's topic sequence number; rejects if it (or an earlier decision of the same
// env) could not be submitted.
export function publishDecisionNow(decisionId: number): Promise<number> {
  if (!active) return Promise.reject(new Error("publisher not started"));
  const { deps, run } = active;
  return run(async () => {
    const target = getDecision(deps.db, decisionId);
    if (!target) throw new Error(`decision ${decisionId} not found`);
    if (target.hcsSeq !== null) return target.hcsSeq;
    if (target.hcsError) throw new Error(`decision ${decisionId} was skipped: ${target.hcsError}`);
    const topic = deps.topics[target.env]?.decisionsTopic;
    if (!topic) throw new Error(`no decisions topic for ${target.env}`);
    for (;;) {
      const next = unpublished(deps.db, "decisions", 1, [target.env])[0];
      if (!next || next.id > decisionId) throw new Error(`decision ${decisionId} was not published`);
      const seq = await publishRow(deps, "decisions", next, topic);
      if (next.id === decisionId) return seq;
    }
  });
}
