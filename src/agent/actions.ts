import { z } from "zod";

export type Action =
  | { type: "open_position"; coin: string; asset: number; side: "yes" | "no"; shares: number; limitPx: number }
  | { type: "close_position"; coin: string; asset: number; shares: number; limitPx: number }
  | { type: "fund_hyperliquid"; usd: number }
  | { type: "swap_usdc_to_hbar"; usdc: number }
  | { type: "bridge_to_base"; usdc: number }
  | { type: "hold"; reason: string };

export type ToolDef = {
  name: string;
  description: string;
  /** JSON schema of the arguments. */
  parameters: Record<string, unknown>;
};

const num = z.number().finite();

export const ACTION_ARGS = {
  open_position: z.object({
    coin: z.string(),
    asset: z.number().int(),
    side: z.enum(["yes", "no"]),
    shares: num,
    limitPx: num,
  }),
  close_position: z.object({ coin: z.string(), asset: z.number().int(), shares: num, limitPx: num }),
  fund_hyperliquid: z.object({ usd: num }),
  swap_usdc_to_hbar: z.object({ usdc: num }),
  bridge_to_base: z.object({ usdc: num }),
  hold: z.object({ reason: z.string() }),
} satisfies Record<Action["type"], z.ZodType>;
