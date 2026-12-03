import { describe, expect, it } from "vitest";
import { edge, isUsableProb, probAbove, realizedVolAnnual } from "../../src/hyperliquid/model.js";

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
    const r = Math.log(1.01);
    expect(realizedVolAnnual(closes, 1)).toBeCloseTo(r * Math.sqrt(4 / 3) * Math.sqrt(8760), 9);
  });
  it("realizedVolAnnual is NaN on invalid input", () => {
    expect(realizedVolAnnual([100, 101], 0)).toBeNaN();
    expect(realizedVolAnnual([100, 101], Number.NaN)).toBeNaN();
    expect(realizedVolAnnual([100, Number.NaN, 101], 1)).toBeNaN();
    expect(realizedVolAnnual([100, 0, 101], 1)).toBeNaN();
  });
  it("probAbove is NaN on invalid input", () => {
    expect(probAbove(Number.NaN, 100, 1, 0.5)).toBeNaN();
    expect(probAbove(0, 100, 1, 0.5)).toBeNaN();
    expect(probAbove(100, -1, 1, 0.5)).toBeNaN();
    expect(probAbove(100, Number.POSITIVE_INFINITY, 1, 0.5)).toBeNaN();
    expect(probAbove(100, 100, 1, -0.1)).toBeNaN();
    expect(probAbove(100, 100, 1, Number.NaN)).toBeNaN();
  });
  it("edge is NaN on non-finite input", () => {
    expect(edge(Number.NaN, "yes", 0.5)).toBeNaN();
    expect(edge(0.5, "no", Number.NaN)).toBeNaN();
  });
  it("isUsableProb", () => {
    expect(isUsableProb(0)).toBe(true);
    expect(isUsableProb(1)).toBe(true);
    expect(isUsableProb(0.4)).toBe(true);
    expect(isUsableProb(Number.NaN)).toBe(false);
    expect(isUsableProb(1.1)).toBe(false);
    expect(isUsableProb(-0.1)).toBe(false);
  });
  it("edge", () => {
    expect(edge(0.7, "yes", 0.6)).toBeCloseTo(0.1, 9);
    expect(edge(0.7, "no", 0.2)).toBeCloseTo(0.1, 9);
  });
});
