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
});
