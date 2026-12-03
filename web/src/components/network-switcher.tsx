import { useNetwork } from "@/lib/network";
import { cn } from "@/lib/utils";
import type { Env } from "@/lib/api";

const ENVS: Env[] = ["testnet", "mainnet"];

export function NetworkSwitcher({ className }: { className?: string }) {
  const { info, env, setEnv } = useNetwork();
  const available = new Set(info?.networks.map((n) => n.env) ?? []);

  return (
    <div
      role="radiogroup"
      aria-label="Hedera network"
      className={cn("inline-flex h-8 items-center rounded-md border bg-muted/50 p-0.5 text-xs", className)}
    >
      {ENVS.map((e) => {
        const enabled = available.has(e);
        const active = env === e;
        return (
          <button
            key={e}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={!enabled}
            title={enabled ? `Show Hedera ${e}` : `Rhizo is not live on ${e} yet`}
            onClick={() => setEnv(e)}
            className={cn(
              "inline-flex h-full items-center gap-1 rounded-[5px] px-1.5 font-medium capitalize sm:gap-1.5 sm:px-2.5 transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
              active ? "bg-background text-foreground shadow-xs dark:bg-input/50" : "text-muted-foreground hover:text-foreground",
              !enabled && "cursor-not-allowed opacity-45 hover:text-muted-foreground",
            )}
          >
            <span
              aria-hidden="true"
              className={cn("hidden size-1.5 rounded-full min-[360px]:block", active ? (e === "mainnet" ? "bg-sky-500" : "bg-spore") : "bg-muted-foreground/40")}
            />
            {e}
          </button>
        );
      })}
    </div>
  );
}
