import { describe, expect, it } from "vitest";
import { parseDailyBinary } from "../../src/hyperliquid/markets.js";

describe("parseDailyBinary", () => {
  it("parses a daily price binary", () => {
    const m = parseDailyBinary({
      outcome: 56673,
      name: "Recurring",
      description: "class:priceBinary|underlying:BTC|expiry:20261204-0600|targetPrice:56796|period:1d",
    });
    expect(m).toEqual({
      outcome: 56673,
      underlying: "BTC",
      target: 56796,
      expiry: new Date("2026-12-04T06:00:00Z"),
      yesCoin: "#566730",
      noCoin: "#566731",
      yesAsset: 100566730,
      noAsset: 100566731,
    });
  });

  it("returns null for other classes and periods", () => {
    expect(parseDailyBinary({ outcome: 1, name: "x", description: "some free text" })).toBeNull();
    expect(
      parseDailyBinary({
        outcome: 1,
        name: "x",
        description: "class:priceBinary|underlying:BTC|expiry:20261204-0600|targetPrice:1|period:1w",
      }),
    ).toBeNull();
    expect(
      parseDailyBinary({
        outcome: 1,
        name: "x",
        description: "class:other|underlying:BTC|expiry:20261204-0600|targetPrice:1|period:1d",
      }),
    ).toBeNull();
  });

  const desc = (target: string, expiry: string) =>
    `class:priceBinary|underlying:BTC|expiry:${expiry}|targetPrice:${target}|period:1d`;
  const parse = (d: string) => parseDailyBinary({ outcome: 1, name: "x", description: d });

  it("rejects blank, missing or non-positive target", () => {
    expect(parse(desc("", "20261204-0600"))).toBeNull();
    expect(parse(desc(" ", "20261204-0600"))).toBeNull();
    expect(parse(desc("0", "20261204-0600"))).toBeNull();
    expect(parse(desc("-5", "20261204-0600"))).toBeNull();
    expect(parse("class:priceBinary|underlying:BTC|expiry:20261204-0600|period:1d")).toBeNull();
  });

  it("rejects out-of-range expiry components", () => {
    for (const e of ["20261304-0600", "20260230-0600", "20261204-2400", "20261204-0660", "20261200-0600"]) {
      expect(parse(desc("1", e))).toBeNull();
    }
    expect(parse(desc("1", "20240229-2359"))).not.toBeNull();
  });
});
