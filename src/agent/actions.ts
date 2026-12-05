import { z } from "zod";
import type { Env } from "../config.js";

export type Action =
  | { type: "stake_hbar"; nodeId: number; reason: string }
  | { type: "swap_hbar_to_usdc"; hbar: number; reason: string }
  | { type: "swap_usdc_to_hbar"; usdc: number; reason: string }
  | { type: "bridge_to_base"; usdc: number; reason: string }
  | { type: "buy_compute_credits"; usd: number; reason: string }
  | { type: "hold"; reason: string };

export type ToolDef = {
  name: string;
  description: string;
  /** JSON schema of the arguments. */
  parameters: Record<string, unknown>;
};

const num = z.number().finite();
const reason = z.string().default("");

export const ACTION_ARGS = {
  stake_hbar: z.object({ nodeId: z.number().int(), reason }),
  swap_hbar_to_usdc: z.object({ hbar: num, reason }),
  swap_usdc_to_hbar: z.object({ usdc: num, reason }),
  bridge_to_base: z.object({ usdc: num, reason }),
  buy_compute_credits: z.object({ usd: num, reason }),
  hold: z.object({ reason: z.string() }),
} satisfies Record<Action["type"], z.ZodType>;

const reasonProp = { type: "string", description: "One or two sentences: why, citing the numbers from the state." };

const BUY_COMPUTE_CREDITS: ToolDef = {
  name: "buy_compute_credits",
  description:
    "Buy Aleph compute credits for the TEE that runs you, paid in USDC on Base. Credits pay your VM by the hour; at zero the VM stops and you lose your key and funds.",
  parameters: {
    type: "object",
    properties: { usd: { type: "number", description: "USD of credits to buy." }, reason: reasonProp },
    required: ["usd", "reason"],
  },
};

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "stake_hbar",
    description:
      "Stake the agent account's whole HBAR balance to a consensus node (native Hedera staking, no lock-up, HBAR stays spendable). Rewards accrue daily.",
    parameters: {
      type: "object",
      properties: { nodeId: { type: "integer", description: "Node id from the node list in the state." }, reason: reasonProp },
      required: ["nodeId", "reason"],
    },
  },
  {
    name: "swap_hbar_to_usdc",
    description: "Swap HBAR for USDC on SaucerSwap V2 (Hedera mainnet).",
    parameters: {
      type: "object",
      properties: { hbar: { type: "number", description: "HBAR to sell." }, reason: reasonProp },
      required: ["hbar", "reason"],
    },
  },
  {
    name: "swap_usdc_to_hbar",
    description: "Swap USDC for HBAR on SaucerSwap V2 (Hedera mainnet). HBAR pays gas, HCS messages and refunds.",
    parameters: {
      type: "object",
      properties: { usdc: { type: "number", description: "USDC to sell." }, reason: reasonProp },
      required: ["usdc", "reason"],
    },
  },
  {
    name: "bridge_to_base",
    description:
      "Bridge Hedera USDC to the agent's Base wallet, where upstream inference is paid (EtaBridge over LayerZero, arrives in minutes). The native fee is flat, so it is refused unless the fee share is small and Base runway is short.",
    parameters: {
      type: "object",
      properties: { usdc: { type: "number", description: "USDC to bridge." }, reason: reasonProp },
      required: ["usdc", "reason"],
    },
  },
  {
    name: "hold",
    description: "Do nothing this cycle.",
    parameters: { type: "object", properties: { reason: reasonProp }, required: ["reason"] },
  },
];

/** Testnet has no SaucerSwap pool for its USDC and no bridge: the agent only stakes there. */
export const STAKING_TOOL_DEFS: ToolDef[] = TOOL_DEFS.filter((t) => t.name === "stake_hbar" || t.name === "hold");

/** The TEE agent stakes, keeps its own VM paid and holds; it never swaps or bridges. */
export const TEE_TOOL_DEFS: ToolDef[] = [STAKING_TOOL_DEFS[0]!, BUY_COMPUTE_CREDITS, STAKING_TOOL_DEFS[1]!];

export const toolsFor = (env: Env | "tee"): ToolDef[] =>
  env === "tee" ? TEE_TOOL_DEFS : env === "mainnet" ? TOOL_DEFS : STAKING_TOOL_DEFS;

/** Offered to the free first pass only; never an action. */
export const ESCALATE_TOOL: ToolDef = {
  name: "escalate",
  description:
    "Call this instead of acting when you are unsure, when the numbers are borderline, or before any swap; a stronger model will decide.",
  parameters: {
    type: "object",
    properties: { reason: { type: "string", description: "What you are unsure about, citing the numbers from the state." } },
    required: ["reason"],
  },
};
