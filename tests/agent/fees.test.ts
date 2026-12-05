import { describe, expect, it } from "vitest";
import { decodeFunctionData } from "viem";
import { DEFAULT_APPROVE_FEE_HBAR, DEFAULT_GAS, defaultActionFees, estimateActionFees } from "../../src/agent/fees.js";
import { openDb } from "../../src/db/index.js";
import { lastGasUsed, recordGasUsed } from "../../src/db/gas.js";
import { readContractGasPriceTinybar, readLastFeeHbar } from "../../src/treasury/mirror.js";
import { estimateSwapGas, ROUTER_ABI } from "../../src/treasury/saucerswap.js";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });

describe("estimateActionFees", () => {
  it("prices simulated gas at the current gas price and adds the approve fee to USDC-spending actions", async () => {
    const f = await estimateActionFees({
      gasPriceTinybar: async () => 179,
      approveFeeHbar: async () => 1.05395548,
      simulateGas: async (a) => (a === "swap_hbar_to_usdc" ? 179_708 : a === "swap_usdc_to_hbar" ? 898_204 : null),
    });
    // Live mainnet fees: 0.32167732 HBAR; 1.60778516 HBAR + approve 1.05395548 HBAR.
    expect(f.swap_hbar_to_usdc).toEqual({ gas: 179_708, gasSource: "simulated", hbar: 0.321677 });
    expect(f.swap_usdc_to_hbar).toEqual({ gas: 898_204, gasSource: "simulated", hbar: 2.661741 });
    expect(f.bridge_to_base).toMatchObject({ gas: DEFAULT_GAS.bridge_to_base, gasSource: "default" });
    expect(f.bridge_to_base.hbar).toBeCloseTo((330_000 * 179) / 1e8 + 1.05395548, 6);
  });

  it("falls back to the last measured gas, then the defaults", async () => {
    const errors: string[] = [];
    const f = await estimateActionFees(
      {
        gasPriceTinybar: async () => 180,
        simulateGas: async () => {
          throw new Error("SPENDER_DOES_NOT_HAVE_ALLOWANCE");
        },
        measuredGas: (a) => (a === "bridge_to_base" ? 318_908 : null),
      },
      errors,
    );
    expect(f.bridge_to_base).toMatchObject({ gas: 318_908, gasSource: "measured" });
    expect(f.swap_usdc_to_hbar).toMatchObject({ gas: 900_000, gasSource: "default" });
    expect(errors[0]).toMatch(/SPENDER_DOES_NOT_HAVE_ALLOWANCE/);
  });

  it("uses 1.06 HBAR for the approve when the account never paid one, and a default gas price when unreadable", async () => {
    const f = await estimateActionFees({
      gasPriceTinybar: async () => {
        throw new Error("429");
      },
      approveFeeHbar: async () => null,
    });
    expect(f.approveHbar).toBe(DEFAULT_APPROVE_FEE_HBAR);
    expect(f).toEqual(defaultActionFees());
    expect(f.swap_hbar_to_usdc.hbar).toBeCloseTo((180_000 * 181) / 1e8, 6);
  });
});

describe("LP fees", () => {
  it("never simulates LP gas: measured, else 296k add / 2.838M remove, plus the approve", async () => {
    const asked: string[] = [];
    const f = await estimateActionFees({
      gasPriceTinybar: async () => 181,
      approveFeeHbar: async () => 1,
      simulateGas: async (a) => (asked.push(a), 100_000),
      measuredGas: (a) => (a === "lp_remove" ? 280_000 : null),
    });
    expect(asked).not.toContain("lp_add");
    expect(asked).not.toContain("lp_remove");
    expect(DEFAULT_GAS.lp_add).toBe(296_000);
    expect(DEFAULT_GAS.lp_remove).toBe(2_838_000);
    expect(f.lp_add).toEqual({ gas: 296_000, gasSource: "default", hbar: 1.53576 });
    expect(f.lp_remove).toEqual({ gas: 280_000, gasSource: "measured", hbar: 1.5068 });
    expect(defaultActionFees().lp_remove.gas).toBe(2_838_000);
  });
});

describe("fee inputs", () => {
  it("reads the ContractCall gas price in tinybars", async () => {
    const fetchImpl = (async () =>
      json({ fees: [{ gas: 181, transaction_type: "ContractCreate" }, { gas: 179, transaction_type: "ContractCall" }] })) as unknown as typeof fetch;
    expect(await readContractGasPriceTinybar({ fetchImpl })).toBe(179);
    await expect(readContractGasPriceTinybar({ fetchImpl: (async () => json({ fees: [] })) as unknown as typeof fetch })).rejects.toThrow(/no ContractCall/);
  });

  it("reads the last paid fee of a transaction type", async () => {
    let url = "";
    const fetchImpl = (async (u: string) => {
      url = u;
      return json({ transactions: [{ result: "SUCCESS", charged_tx_fee: 0 }, { result: "SUCCESS", charged_tx_fee: 105395548 }] });
    }) as unknown as typeof fetch;
    expect(await readLastFeeHbar("0.0.1", "CRYPTOAPPROVEALLOWANCE", { fetchImpl })).toBe(1.05395548);
    expect(url).toMatch(/account\.id=0\.0\.1&transactiontype=CRYPTOAPPROVEALLOWANCE/);
  });

  it("estimates swap gas through the mirror node with the swap calldata", async () => {
    let body: any;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return json({ result: "0x31c64" });
    }) as unknown as typeof fetch;
    expect(await estimateSwapGas("hbar_to_usdc", "0x00000000000000000000000000000000000000aa", 100_000_000n, { fetchImpl })).toBe(203_876);
    expect(body).toMatchObject({ estimate: true, value: 100_000_000, from: "0x00000000000000000000000000000000000000aa" });
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: body.data }).functionName).toBe("exactInput");
  });

  it("stores the gas used per action", () => {
    const db = openDb(":memory:");
    expect(lastGasUsed(db, "swap_usdc_to_hbar")).toBeNull();
    recordGasUsed(db, "swap_usdc_to_hbar", 900_000, "a");
    recordGasUsed(db, "swap_usdc_to_hbar", 898_204, "b");
    recordGasUsed(db, "bridge_to_base", 318_908, "c");
    expect(lastGasUsed(db, "swap_usdc_to_hbar")).toBe(898_204);
    expect(lastGasUsed(db, "bridge_to_base")).toBe(318_908);
  });
});
