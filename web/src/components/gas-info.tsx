import { ExternalLinkIcon, InfoIcon } from "lucide-react";
import { useState } from "react";
import { ExternalLink } from "@/components/external-link";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type Env } from "@/lib/api";
import { hashscan, relTime, usd } from "@/lib/format";
import { useGasDetails } from "@/lib/queries";

// Short HBAR amount: at most 4 decimals, trailing zeros trimmed, "<0.0001" below that.
function shortHbar(v: string): string {
  const n = Number(v);
  if (n > 0 && n < 0.0001) return "<0.0001";
  return n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

// Opens on mouse hover and on click or tap (touch has no hover); a click pins it open.
export function GasInfo({ hbar, env, account }: { hbar: string; env: Env; account?: string }) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const mouse = (fn: () => void) => (e: React.PointerEvent) => {
    if (e.pointerType === "mouse") fn();
  };
  const open = hover || pinned;
  const details = useGasDetails(env, open);
  const items = details.data?.items ?? [];
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          setHover(false);
          setPinned(false);
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Gas amount in HBAR"
          className="ml-1.5 inline-flex size-5 items-center justify-center rounded-full align-middle text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          onPointerEnter={mouse(() => setHover(true))}
          onPointerLeave={mouse(() => setHover(false))}
          onClick={(e) => {
            e.preventDefault();
            setPinned((p) => !p);
          }}
        >
          <InfoIcon aria-hidden="true" className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-80 font-sans text-xs font-normal tracking-normal whitespace-normal"
        onPointerEnter={mouse(() => setHover(true))}
        onPointerLeave={mouse(() => setHover(false))}
      >
        <p>
          ≈ <span className="font-mono">{Number(hbar).toFixed(2)}</span> HBAR paid in network fees by the agent
        </p>
        {details.isPending && <p className="mt-2 text-muted-foreground">Loading transactions…</p>}
        {details.isError && <p className="mt-2 text-muted-foreground">Could not load transactions.</p>}
        {items.length > 0 && (
          <ul className="mt-2 max-h-64 divide-y overflow-y-auto overscroll-contain border-y" aria-label="Network fee transactions">
            {items.map((it) => (
              <li key={it.explorerUrl} className="flex items-center gap-2 py-1.5">
                <div className="min-w-0 flex-1">
                  <div className="truncate">{it.label}</div>
                  <div className="text-muted-foreground" title={new Date(it.consensusTimestamp).toLocaleString()}>
                    {relTime(it.consensusTimestamp)}
                  </div>
                </div>
                <div className="text-right font-mono tabular-nums">
                  <div>{shortHbar(it.feeHbar)} ℏ</div>
                  <div className="text-muted-foreground">{usd(it.feeUsd)}</div>
                </div>
                <ExternalLink href={it.explorerUrl} aria-label={`${it.label} on HashScan`} title="View on HashScan" icon={false} className="p-1 text-muted-foreground">
                  <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                </ExternalLink>
              </li>
            ))}
          </ul>
        )}
        {details.data?.truncated && <p className="mt-1 text-muted-foreground">Showing the latest {items.length} of {details.data.count}.</p>}
        {account && (
          <ExternalLink href={hashscan.account(env, account)} className="mt-2 font-mono">
            {account} on HashScan
          </ExternalLink>
        )}
      </PopoverContent>
    </Popover>
  );
}
