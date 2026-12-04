import { InfoIcon } from "lucide-react";
import { useState } from "react";
import { ExternalLink } from "@/components/external-link";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type Env } from "@/lib/api";
import { hashscan, usd, usdExact } from "@/lib/format";
import { useGasDetails } from "@/lib/queries";

// HBAR with 2 to 4 decimals.
function fmtHbar(v: string): string {
  const n = Number(v);
  if (n > 0 && n < 0.0001) return "<0.0001";
  return n.toFixed(4).replace(/(\.\d\d)0+$/, "$1").replace(/(\.\d\d\d)0$/, "$1");
}

// Opens on mouse hover and on click or tap (touch has no hover); a click pins it open.
// One-time setup fees sit entirely in these categories.
const SETUP_CATEGORIES = new Set(["hcs_topics", "account_setup"]);

export function GasInfo({
  hbar,
  usdTotal,
  env,
  account,
  excludeSetup = false,
}: {
  hbar: string;
  usdTotal: number;
  env: Env;
  account?: string;
  excludeSetup?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const mouse = (fn: () => void) => (e: React.PointerEvent) => {
    if (e.pointerType === "mouse") fn();
  };
  const open = hover || pinned;
  const details = useGasDetails(env, open);
  const all = details.data?.categories ?? [];
  const categories = all.filter((c) => c.key !== "owner" && (!excludeSetup || !SETUP_CATEGORIES.has(c.key)));
  const owner = all.find((c) => c.key === "owner");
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
          className="ml-1.5 inline-flex cursor-pointer size-5 items-center justify-center rounded-full align-middle text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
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
        <p className="font-medium">Network fees paid by the agent</p>
        {details.isPending && <p className="mt-2 text-muted-foreground">Loading…</p>}
        {details.isError && <p className="mt-2 text-muted-foreground">Could not load the breakdown.</p>}
        {categories.length > 0 && (
          <ul className="mt-2 divide-y border-y font-mono tabular-nums" aria-label="Network fees by category">
            {categories.map((c) => (
              <li key={c.key} className="grid grid-cols-[1fr_auto_auto] items-baseline gap-x-3 py-1.5">
                <span className="font-sans">
                  {c.label} <span className="text-muted-foreground">×{c.count}</span>
                </span>
                <span className="text-right">{fmtHbar(c.feeHbar)} ℏ</span>
                <span className="w-16 text-right text-muted-foreground">{usd(c.feeUsd)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 grid grid-cols-[1fr_auto_auto] items-baseline gap-x-3 font-mono font-medium tabular-nums">
          <span className="font-sans">Total</span>
          <span>{fmtHbar(hbar)} ℏ</span>
          <span className="w-16 text-right">
            {usdExact(usdTotal)}
          </span>
        </p>
        {owner && (
          <p className="mt-1.5 grid grid-cols-[1fr_auto_auto] items-baseline gap-x-3 font-mono tabular-nums text-muted-foreground">
            <span className="font-sans">
              Owner usage <span>×{owner.count}</span>, outside the P&amp;L
            </span>
            <span>{fmtHbar(owner.feeHbar)} ℏ</span>
            <span className="w-16 text-right">{usd(owner.feeUsd)}</span>
          </p>
        )}
        {account && (
          <ExternalLink href={hashscan.account(env, account)} className="mt-2 font-mono">
            {account} on HashScan
          </ExternalLink>
        )}
      </PopoverContent>
    </Popover>
  );
}
