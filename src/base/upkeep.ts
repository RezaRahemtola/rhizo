import { aaveKeepUsd, BASE_USDC_FLOOR_USD, type Limits } from "../agent/guards.js";
import { log as logger } from "../log.js";

export type BaseUpkeepDeps = {
  /** Wallet USDC and ETH in token units; null when unknown. */
  readWallet: () => Promise<{ usdc: number | null; eth: number | null }>;
  readATokenUsd: () => Promise<number>;
  ethUsd: () => Promise<number>;
  /** USD gas of one Aave withdraw and of the ETH swap (approve + swap). */
  gasUsd: () => Promise<{ withdraw: number; swap: number }>;
  spendPerDayUsd: () => number;
  lastTopUpAt: () => string | null;
  withdraw: (usd: number | "all") => Promise<string>;
  buyEth: (usd: number) => Promise<string>;
  /** Runs after a withdraw or buy was attempted, before the wallet is read again. */
  afterChange?: () => void;
  limits: Limits;
  log?: (line: string) => void;
  now?: () => number;
  /** Wait after a failed buy or withdraw before trying that move again; FAILURE_BACKOFF_MS by default. */
  failureBackoffMs?: number;
};

export type UpkeepTickOptions = {
  /**
   * Wallet USDC a pending payment needs: withdraws at least the shortfall plus DEMAND_MARGIN_USD, floor or not.
   * Ignored when wallet + Aave cannot cover it, so an unpayable need never empties Aave.
   */
  needUsd?: number;
};

export type BaseUpkeep = {
  /**
   * Never rejects; resolves with the lines it logged. One run at a time: a call without a need shares the current run;
   * a call with a need, made while a run is going, gets one follow-up run sized for the largest need asked meanwhile.
   */
  tick: (o?: UpkeepTickOptions) => Promise<string[]>;
  /** Ticks now and every `intervalMs`; returns the stop function. */
  start: (intervalMs?: number) => () => void;
};

const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));
/** Below this, an aToken remainder is withdrawn with the rest. */
const DUST_USD = 0.01;
/** Added to a need-driven withdraw so a balance read just after it still covers the payment. */
export const DEMAND_MARGIN_USD = 0.1;
/** A failed tx may have spent gas, so a failed move is not retried on every tick or hook call. */
export const FAILURE_BACKOFF_MS = 30 * 60_000;
const GAS_WARN_EVERY_MS = 3600_000;

/**
 * Keeps the Base wallet operable whether or not the agent runs: (1) buys ETH for gas when ETH is nearly gone, at most
 * once per `ethSwapIntervalMs`; (2) withdraws from Aave when wallet USDC is under BASE_USDC_FLOOR_USD, back to
 * `aaveKeepUsd` (at least the floor + AAVE_BUFFER_USD), or under a tick's `needUsd`, by at least the shortfall plus
 * DEMAND_MARGIN_USD; the larger of the two, with no daily limit. A failed move waits `failureBackoffMs`.
 */
export function createBaseUpkeep(d: BaseUpkeepDeps): BaseUpkeep {
  const l = d.limits;
  const now = d.now ?? Date.now;
  const write = d.log ?? ((line: string) => (/^(WARN|ALERT)/.test(line) ? logger.warn : logger.info)(`[upkeep] ${line}`));
  const backoff = d.failureBackoffMs ?? FAILURE_BACKOFF_MS;
  let running: Promise<string[]> | undefined;
  let queued: Promise<string[]> | undefined;
  let queuedNeed = 0;
  let buyFailedAt = -Infinity;
  let withdrawFailedAt = -Infinity;
  let gasWarnedAt = -Infinity;
  const retryAt = (failedAt: number) => new Date(failedAt + backoff).toISOString();

  async function run(needUsd: number): Promise<string[]> {
    const out: string[] = [];
    const say = (line: string) => {
      out.push(line);
      write(line);
    };
    let wallet: { usdc: number | null; eth: number | null };
    let aToken: number;
    let ethUsd: number;
    let gas: { withdraw: number; swap: number };
    try {
      [wallet, aToken, ethUsd, gas] = await Promise.all([d.readWallet(), d.readATokenUsd(), d.ethUsd(), d.gasUsd()]);
    } catch (e) {
      say(`WARN: Base read failed, skipping this tick: ${msg(e)}`);
      return out;
    }
    if (wallet.usdc == null || wallet.eth == null) {
      say("WARN: Base wallet balance unknown, skipping this tick");
      return out;
    }
    let usdc = wallet.usdc;
    let ethValue = wallet.eth * ethUsd;

    if (ethValue < l.ethAutoTopUpBelowUsd) {
      const last = d.lastTopUpAt();
      const recent = last != null && now() - Date.parse(last) < l.ethSwapIntervalMs;
      if (ethValue < gas.swap) {
        if (now() - gasWarnedAt >= GAS_WARN_EVERY_MS) {
          gasWarnedAt = now();
          say(`WARN: ETH $${ethValue.toFixed(4)} cannot pay gas for the ETH top-up ($${gas.swap.toFixed(4)})`);
        }
      } else if (now() - buyFailedAt < backoff) {
        say(`ETH top-up failed recently, retry after ${retryAt(buyFailedAt)}`);
      } else if (!recent && usdc >= l.ethAutoTopUpUsd) {
        try {
          say(`ETH top-up: ${await d.buyEth(l.ethAutoTopUpUsd)}`);
        } catch (e) {
          buyFailedAt = now();
          say(`ALERT: ETH top-up of $${l.ethAutoTopUpUsd} failed: ${msg(e)}`);
        }
        d.afterChange?.();
        try {
          const after = await d.readWallet();
          if (after.usdc == null || after.eth == null) throw new Error("balance unknown");
          usdc = after.usdc;
          ethValue = after.eth * ethUsd;
        } catch (e) {
          say(`WARN: Base wallet re-read after the ETH top-up failed, skipping the withdraw check: ${msg(e)}`);
          return out;
        }
      }
    }

    const floorWant = usdc < BASE_USDC_FLOOR_USD ? aaveKeepUsd(d.spendPerDayUsd(), l) - usdc : 0;
    const needWant = needUsd > usdc && needUsd <= usdc + aToken ? needUsd - usdc + DEMAND_MARGIN_USD : 0;
    if (Math.max(floorWant, needWant) > 0 && aToken > 0) {
      if (ethValue < 2 * gas.withdraw) {
        say(`WARN: ETH $${ethValue.toFixed(4)} is under twice the Aave withdraw gas ($${gas.withdraw.toFixed(4)}), skipping the withdraw`);
        return out;
      }
      if (now() - withdrawFailedAt < backoff) {
        say(`Aave auto-withdraw failed recently, retry after ${retryAt(withdrawFailedAt)}`);
        return out;
      }
      // Micro-USD rounding first, so float noise never rounds a whole cent up.
      const want = Math.ceil(Math.round(Math.max(floorWant, needWant) * 1e6) / 1e4) / 100;
      const amount: number | "all" = aToken - want < DUST_USD ? "all" : want;
      try {
        say(`auto-withdraw: ${await d.withdraw(amount)}`);
      } catch (e) {
        withdrawFailedAt = now();
        say(`ALERT: Aave auto-withdraw of ${amount === "all" ? "all" : `$${amount}`} failed: ${msg(e)}`);
      }
      d.afterChange?.();
    }
    return out;
  }

  const launch = (needUsd: number) =>
    (running = run(needUsd)
      .catch((e) => {
        write(`ALERT: Base upkeep failed: ${msg(e)}`);
        return [] as string[];
      })
      .finally(() => {
        running = undefined;
      }));

  const tick = (o: UpkeepTickOptions = {}): Promise<string[]> => {
    const need = o.needUsd ?? 0;
    if (!running) return launch(need);
    if (need <= 0) return running;
    queuedNeed = Math.max(queuedNeed, need);
    return (queued ??= running.then(() => {
      const n = queuedNeed;
      queued = undefined;
      queuedNeed = 0;
      return tick({ needUsd: n });
    }));
  };

  return {
    tick,
    start: (intervalMs = 300_000) => {
      void tick();
      const timer = setInterval(() => void tick(), intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

/**
 * Starts the upkeep of every runtime that has one, unless in dry run (the upkeep sends Base txs). Runs whether or not
 * the agent loop runs: the upkeep returns Aave USDC that pays the gateway's upstream calls. `tick` is the gateway's
 * top-up hook; undefined when nothing started.
 */
export function startBaseUpkeeps(
  runtimes: { env: string; runtime: { upkeep?: BaseUpkeep } }[],
  o: { dryRun: boolean },
  log: (line: string) => void = (line) => logger.info(line),
): { stop: () => void; tick?: BaseUpkeep["tick"] } {
  if (o.dryRun) return { stop: () => {} };
  const live = runtimes.filter((r) => r.runtime.upkeep);
  const stops = live.map(({ env, runtime }) => {
    log(`[upkeep] ${env} Base upkeep started every 5 min: ETH top-up and Aave auto-withdraw`);
    return runtime.upkeep!.start();
  });
  return { stop: () => stops.forEach((s) => s()), tick: live[0]?.runtime.upkeep!.tick };
}
