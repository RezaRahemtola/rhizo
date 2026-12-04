import { InfoIcon } from "lucide-react";
import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type Summary } from "@/lib/api";
import { usd, usdExact } from "@/lib/format";

// Opens on mouse hover and on click or tap (touch has no hover); a click pins it open.
export function CapitalInfo({ items, usdTotal }: { items: Summary["capitalBreakdown"]; usdTotal: number }) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const mouse = (fn: () => void) => (e: React.PointerEvent) => {
    if (e.pointerType === "mouse") fn();
  };
  if (items.length === 0) return null;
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
          aria-label="Capital by asset"
          className="ml-1.5 inline-flex size-5 cursor-pointer items-center justify-center rounded-full align-middle text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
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
        <p className="font-medium">Capital provided by asset</p>
        <ul className="mt-2 divide-y border-y font-mono tabular-nums" aria-label="Capital by asset">
          {items.map((c) => (
            <li key={`${c.chain}:${c.asset}`} className="grid grid-cols-[1fr_auto_auto] items-baseline gap-x-3 py-1.5">
              <span className="font-sans">{c.label}</span>
              <span className="text-right">{c.amount}</span>
              <span className="w-16 text-right text-muted-foreground">{usd(c.usd)}</span>
            </li>
          ))}
        </ul>
        <p className="mt-2 grid grid-cols-[1fr_auto] items-baseline gap-x-3 font-mono font-medium tabular-nums">
          <span className="font-sans">Total</span>
          <span className="text-right">{usdExact(usdTotal)}</span>
        </p>
      </PopoverContent>
    </Popover>
  );
}
