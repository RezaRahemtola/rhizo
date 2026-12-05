import { describe, expect, it } from "vitest";
import type { DecisionRow } from "../../src/db/decisions.js";
import type { LedgerRow } from "../../src/db/ledger.js";
import { encodeDecision, encodeLedger } from "../../src/hcs/encode.js";

const ledger: LedgerRow = {
  id: 7,
  ts: "2026-12-03T10:00:00.000Z",
  env: "testnet",
  kind: "revenue",
  chain: "hedera",
  asset: "USDC",
  amount: "0.002000",
  usdValue: 0.002,
  counterparty: "0.0.1",
  txId: "0.0.9@1.1",
  explorerUrl: null,
  linkStatus: "linked",
  requestId: "r1",
  decisionId: null,
  note: "paid call",
  hcsTopic: null,
  hcsSeq: null,
  model: null,
  upstreamProvider: null,
  upstreamCost: null,
  upstreamTx: null,
  upstreamExplorerUrl: null,
  upstreamLink: null,
  refundAmount: null,
  refundTx: null,
  refundExplorerUrl: null,
  margin: null,
  saleStatus: null,
  paidUsd: null,
};

const decision: DecisionRow = {
  id: 3,
  cycleId: "c1",
  ts: "2026-12-03T10:00:00.000Z",
  env: "testnet",
  action: "trade_open",
  model: null,
  escalation: null,
  firstModel: null,
  firstReasoning: null,
  dry: false,
  step: 1,
  params: JSON.stringify({ market: "ETH", px: 3500.5, edge: 0.07 }),
  reasoning: "edge above threshold",
  inputsDigest: null,
  guardResult: null,
  outcome: null,
  hcsTopic: null,
  hcsSeq: null,
  hcsError: null,
};

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

describe("encodeLedger", () => {
  it("keeps t=yield", () => expect(JSON.parse(encodeLedger({ ...ledger, kind: "yield" })).t).toBe("yield"));

  it("round-trips fields as compact JSON", () => {
    const m = JSON.parse(encodeLedger(ledger));
    expect(m).toMatchObject({
      v: 1,
      t: "revenue",
      ts: ledger.ts,
      id: 7,
      env: "testnet",
      amt: "0.002000",
      asset: "USDC",
      chain: "hedera",
      tx: "0.0.9@1.1",
      why: "paid call",
    });
  });

  it("truncates a 5000 char why to <= 1024 bytes ending with an ellipsis", () => {
    const s = encodeLedger({ ...ledger, note: "x".repeat(5000) });
    expect(bytes(s)).toBeLessThanOrEqual(1024);
    const m = JSON.parse(s);
    expect(m.why.endsWith("…")).toBe(true);
    expect(m.tx).toBe("0.0.9@1.1");
  });

  it("counts bytes, not characters", () => {
    const s = encodeLedger({ ...ledger, note: "é€😀".repeat(1000) });
    expect(bytes(s)).toBeLessThanOrEqual(1024);
    expect(JSON.parse(s).why.endsWith("…")).toBe(true);
  });
});

describe("oversized fixed fields", () => {
  it("still encodes to <= 1024 bytes", () => {
    const s = encodeLedger({ ...ledger, txId: "t".repeat(3000), counterparty: "c".repeat(3000), chain: "h".repeat(3000), note: null });
    expect(bytes(s)).toBeLessThanOrEqual(1024);
    expect(JSON.parse(s).tx.endsWith("…")).toBe(true);
    const d = encodeDecision({ ...decision, action: "a".repeat(5000) });
    expect(bytes(d)).toBeLessThanOrEqual(1024);
    expect(JSON.parse(d).act.endsWith("…")).toBe(true);
  });
});

describe("encodeDecision", () => {
  it("carries the deciding model and an escalation flag", () => {
    expect(JSON.parse(encodeDecision({ ...decision, model: "deepseek/deepseek-reasoner", escalation: "unsure" }))).toMatchObject({ m: "deepseek/deepseek-reasoner", esc: 1 });
    const plain = JSON.parse(encodeDecision({ ...decision, model: "nvidia/nemotron-3-super-120b" }));
    expect(plain.esc).toBeUndefined();
  });

  it("flags dry runs and carries the outcome of a late publish", () => {
    const m = JSON.parse(encodeDecision({ ...decision, dry: true, outcome: "dry run: not executed" }));
    expect(m).toMatchObject({ dry: 1, out: "dry run: not executed" });
    const live = JSON.parse(encodeDecision({ ...decision, dry: false, outcome: null }));
    expect(live.dry).toBeUndefined();
    expect(live.out).toBeUndefined();
  });

  it("includes act, p, px and edge", () => {
    const m = JSON.parse(encodeDecision(decision));
    expect(m).toMatchObject({ v: 1, t: "decision", id: 3, env: "testnet", act: "trade_open", px: 3500.5, edge: 0.07, why: "edge above threshold" });
    expect(JSON.parse(m.p)).toMatchObject({ market: "ETH" });
  });

  it("truncates why first, then p", () => {
    const longWhy = encodeDecision({ ...decision, reasoning: "y".repeat(5000) });
    expect(bytes(longWhy)).toBeLessThanOrEqual(1024);
    const a = JSON.parse(longWhy);
    expect(a.why.endsWith("…")).toBe(true);
    expect(JSON.parse(a.p)).toMatchObject({ market: "ETH" });

    const longBoth = encodeDecision({
      ...decision,
      reasoning: "y".repeat(5000),
      params: JSON.stringify({ px: 1, edge: 2, blob: "z".repeat(5000) }),
    });
    expect(bytes(longBoth)).toBeLessThanOrEqual(1024);
    const b = JSON.parse(longBoth);
    expect(b.why).toBe("…");
    expect(b.p.endsWith("…")).toBe(true);
  });
});
