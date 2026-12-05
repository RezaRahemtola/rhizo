import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import { checkAlephAddress, creditPriceAtomic, parseCreditOrder } from "../../src/compute/aleph.js";

const MIXED = "0x238224C744F4b90b4494516e074D2676ECfC6803";

describe("creditPriceAtomic", () => {
  it.each([
    [10, 10_500_000n],
    [0.05, 53_000n],
    [1, 1_050_000n],
    [5, 5_250_000n],
    [0.005, 8_000n],
    [0.1, 105_000n],
  ])("prices %s USD at %s atomic", (usd, atomic) => {
    expect(creditPriceAtomic(usd)).toBe(atomic);
  });

  it("prices 4.999999 USD with the 5% fee rounded up", () => {
    expect(creditPriceAtomic(4.999999)).toBe(4_999_999n + 250_000n);
  });

  it("rounds the 5% fee up to the atomic unit", () => {
    expect(creditPriceAtomic(0.123457)).toBe(123_457n + 6_173n);
  });
});

describe("parseCreditOrder", () => {
  const addr = getAddress(MIXED);
  it("accepts lowercase, uppercase and checksummed addresses", () => {
    for (const a of [addr.toLowerCase(), "0x" + addr.slice(2).toUpperCase(), addr]) {
      expect(parseCreditOrder({ address: a, usd: 1 })).toEqual({ address: a, usd: 1 });
    }
  });

  it("rejects a mixed-case address with a wrong checksum", () => {
    const bad = addr.replace(/[a-f]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    expect(parseCreditOrder({ address: bad, usd: 1 })).toHaveProperty("error");
  });

  it("rejects malformed addresses and bodies", () => {
    expect(parseCreditOrder({ address: "0x123", usd: 1 })).toHaveProperty("error");
    expect(parseCreditOrder({ usd: 1 })).toHaveProperty("error");
    expect(parseCreditOrder(null)).toHaveProperty("error");
  });

  it.each([0.0049, 5.000001, "1", 1.0000001, NaN, Infinity])("rejects usd %s", (usd) => {
    expect(parseCreditOrder({ address: addr, usd })).toHaveProperty("error");
  });

  it("rejects a 0X prefix", () => {
    expect(parseCreditOrder({ address: "0X" + addr.slice(2).toLowerCase(), usd: 1 })).toHaveProperty("error");
  });

  it.each([0.3, 1.000001])("accepts usd %s", (usd) => {
    expect(parseCreditOrder({ address: addr, usd })).toHaveProperty("usd", usd);
  });

  it("accepts the range bounds", () => {
    expect(parseCreditOrder({ address: addr, usd: 0.005 })).toHaveProperty("usd", 0.005);
    expect(parseCreditOrder({ address: addr, usd: 5 })).toHaveProperty("usd", 5);
  });
});

describe("checkAlephAddress", () => {
  const LONG_ZERO = "0x" + "00".repeat(12) + "00000000000a1b2c";

  it("rejects a Hedera long-zero address", () => {
    expect(checkAlephAddress(LONG_ZERO)).toMatch(/long-zero/);
    expect(parseCreditOrder({ address: LONG_ZERO, usd: 1 })).toEqual({ error: checkAlephAddress(LONG_ZERO) });
  });

  it("rejects the zero address", () => {
    expect(checkAlephAddress("0x" + "00".repeat(20))).toMatch(/zero address/);
  });

  it("accepts an address with fewer than 12 leading zero bytes", () => {
    expect(checkAlephAddress("0x" + "00".repeat(11) + "01" + "00".repeat(8))).toBeUndefined();
  });
});
