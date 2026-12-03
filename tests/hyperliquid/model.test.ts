import { describe, expect, it } from "vitest";
import { edge, probAbove, realizedVolAnnual } from "../../src/hyperliquid/model.js";

describe("model", () => {
  it("probAbove at the money is just under 0.5", () => {
    const p = probAbove(100, 100, 24, 0.5);
    expect(p).toBeLessThan(0.5);
    expect(p).toBeGreaterThan(0.49);
  });
  it("probAbove deep in the money is near 1", () => {
    expect(probAbove(110, 100, 1, 0.5)).toBeGreaterThan(0.95);
  });
  it("probAbove at expiry is 0 or 1", () => {
    expect(probAbove(101, 100, 0, 0.5)).toBe(1);
    expect(probAbove(99, 100, -1, 0.5)).toBe(0);
  });
  it("realizedVolAnnual of constant closes is 0", () => {
    expect(realizedVolAnnual([100, 100, 100, 100], 1)).toBe(0);
  });
  it("realizedVolAnnual scales log return stdev", () => {
    const closes = [100, 101, 100, 101, 100];
    expect(realizedVolAnnual(closes, 1)).toBeGreaterThan(0);
  });
  it("edge", () => {
    expect(edge(0.7, "yes", 0.6)).toBeCloseTo(0.1, 9);
    expect(edge(0.7, "no", 0.2)).toBeCloseTo(0.1, 9);
  });
});
