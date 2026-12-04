import { InfoIcon } from "lucide-react";
import { useState } from "react";
import { ExternalLink } from "@/components/external-link";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type Env } from "@/lib/api";
import { hashscan } from "@/lib/format";

// Opens on mouse hover and on click or tap (touch has no hover); a click pins it open.
export function GasInfo({ hbar, env, account }: { hbar: string; env: Env; account?: string }) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const mouse = (fn: () => void) => (e: React.PointerEvent) => {
    if (e.pointerType === "mouse") fn();
  };
  return (
    <Popover
      open={hover || pinned}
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
        className="font-sans text-xs font-normal tracking-normal whitespace-normal"
        onPointerEnter={mouse(() => setHover(true))}
        onPointerLeave={mouse(() => setHover(false))}
      >
        <p>
          ≈ <span className="font-mono">{Number(hbar).toFixed(2)}</span> HBAR paid in network fees by the agent
        </p>
        {account && (
          <ExternalLink href={hashscan.account(env, account)} className="mt-2 font-mono">
            {account} on HashScan
          </ExternalLink>
        )}
      </PopoverContent>
    </Popover>
  );
}
