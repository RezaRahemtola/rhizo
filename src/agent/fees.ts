export type FeeAction = "swap_hbar_to_usdc" | "swap_usdc_to_hbar" | "bridge_to_base" | "lp_add" | "lp_remove";
export const FEE_ACTIONS: FeeAction[] = ["swap_hbar_to_usdc", "swap_usdc_to_hbar", "bridge_to_base", "lp_add", "lp_remove"];
/** LP calls need a live allowance and position, so their gas is never simulated. */
const SIMULATED: ReadonlySet<FeeAction> = new Set(["swap_hbar_to_usdc", "swap_usdc_to_hbar", "bridge_to_base"]);

export type FeeEstimate = {
  /** Expected Hedera fee of the action in HBAR: gas plus the companion USDC approve. Excludes the bridge's native fee. */
  hbar: number;
  gas: number;
  gasSource: "simulated" | "measured" | "default";
};

export type ActionFees = { gasPriceTinybar: number; approveHbar: number } & Record<FeeAction, FeeEstimate>;

/**
 * Used when neither a simulation nor a measured execution is available. HBAR -> USDC: 179,708 gas measured on mainnet.
 * USDC -> HBAR: 898,204 gas measured. Bridge: successful EtaBridge bridgeTokens calls on mainnet used 318,908-330,744 gas.
 * LP (SaucerSwap V1, testnet): addLiquidityETH used 246,364 gas, removeLiquidityETH 2,364,934; values below are those +20%.
 */
export const DEFAULT_GAS: Record<FeeAction, number> = {
  swap_hbar_to_usdc: 180_000,
  swap_usdc_to_hbar: 900_000,
  bridge_to_base: 330_000,
  lp_add: 296_000,
  lp_remove: 2_838_000,
};
export const DEFAULT_GAS_PRICE_TINYBAR = 181;
export const DEFAULT_APPROVE_FEE_HBAR = 1.06;

/** Actions that send an exact token allowance approve (USDC, or the LP token to remove) before the contract call. */
const NEEDS_APPROVE: Record<FeeAction, boolean> = { swap_hbar_to_usdc: false, swap_usdc_to_hbar: true, bridge_to_base: true, lp_add: true, lp_remove: true };

export type FeeDeps = {
  gasPriceTinybar?: () => Promise<number>;
  /** Fee of the account's last paid CRYPTOAPPROVEALLOWANCE; null when it never paid one. */
  approveFeeHbar?: () => Promise<number | null>;
  /** Simulated gas; throws or resolves null when the call cannot be simulated (the bridge needs a live allowance). */
  simulateGas?: (a: FeeAction) => Promise<number | null>;
  /** Gas used by the last executed action of this type. */
  measuredGas?: (a: FeeAction) => number | null;
};

const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0]! : String(e)).slice(0, 120);

async function attempt<T>(label: string, f: (() => Promise<T>) | undefined, errors: string[]): Promise<T | null> {
  if (!f) return null;
  try {
    return await f();
  } catch (e) {
    errors.push(`${label}: ${msg(e)}`);
    return null;
  }
}

function build(gasPriceTinybar: number, approveHbar: number, gas: Record<FeeAction, Omit<FeeEstimate, "hbar">>): ActionFees {
  const est = (a: FeeAction): FeeEstimate => ({
    ...gas[a],
    hbar: Math.round(((gas[a].gas * gasPriceTinybar) / 1e8 + (NEEDS_APPROVE[a] ? approveHbar : 0)) * 1e6) / 1e6,
  });
  return { gasPriceTinybar, approveHbar, ...(Object.fromEntries(FEE_ACTIONS.map((a) => [a, est(a)])) as Record<FeeAction, FeeEstimate>) };
}

export function defaultActionFees(): ActionFees {
  const gas = Object.fromEntries(FEE_ACTIONS.map((a) => [a, { gas: DEFAULT_GAS[a], gasSource: "default" as const }])) as Record<FeeAction, Omit<FeeEstimate, "hbar">>;
  return build(DEFAULT_GAS_PRICE_TINYBAR, DEFAULT_APPROVE_FEE_HBAR, gas);
}

/** Per-action fee: simulated gas, else the last measured gas, else DEFAULT_GAS; times the current gas price; plus the approve fee. Never throws. */
export async function estimateActionFees(d: FeeDeps, errors: string[] = []): Promise<ActionFees> {
  const [price, approve, ...sims] = await Promise.all([
    attempt("gas price", d.gasPriceTinybar, errors),
    attempt("approve fee", d.approveFeeHbar, errors),
    ...FEE_ACTIONS.map((a) => attempt(`${a} gas simulation`, SIMULATED.has(a) ? d.simulateGas && (() => d.simulateGas!(a)) : undefined, errors)),
  ]);
  const gas = {} as Record<FeeAction, Omit<FeeEstimate, "hbar">>;
  FEE_ACTIONS.forEach((a, i) => {
    const sim = sims[i];
    const measured = d.measuredGas?.(a) ?? null;
    gas[a] = sim && sim > 0 ? { gas: sim, gasSource: "simulated" } : measured && measured > 0 ? { gas: measured, gasSource: "measured" } : { gas: DEFAULT_GAS[a], gasSource: "default" };
  });
  return build(price && price > 0 ? price : DEFAULT_GAS_PRICE_TINYBAR, approve && approve > 0 ? approve : DEFAULT_APPROVE_FEE_HBAR, gas);
}
