import { CHAIN_LABEL } from "@/lib/format";
import { cn } from "@/lib/utils";

function Mark({ chain }: { chain: string }) {
  switch (chain) {
    case "hedera":
      return (
        <>
          <circle cx="12" cy="12" r="11" fill="currentColor" />
          <path d="M8 6.5v11M16 6.5v11M8 10h8M8 14h8" stroke="var(--background)" strokeWidth="1.8" strokeLinecap="round" fill="none" />
        </>
      );
    case "base":
      return (
        <>
          <circle cx="12" cy="12" r="11" fill="#0052FF" />
          <path d="M12 18.5a6.5 6.5 0 1 1 6.4-7.7H10.2v1.4h8.2a6.5 6.5 0 0 1-6.4 6.3Z" fill="#fff" />
        </>
      );
    case "hyperliquid":
      return (
        <>
          <circle cx="12" cy="12" r="11" fill="#1F8F82" />
          <path d="M5 12.5c1.8 0 2.2-3.6 4-3.6 2 0 1.6 5.4 3.6 5.4 1.7 0 1.6-3.2 3-3.2.7 0 1 .6 3.4.6" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </>
      );
    default:
      return <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" />;
  }
}

export function ChainIcon({ chain, className }: { chain: string; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={cn("size-4 shrink-0", className)}>
      <Mark chain={chain} />
    </svg>
  );
}

export function ChainName({ chain, className }: { chain: string; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)}>
      <ChainIcon chain={chain} />
      {CHAIN_LABEL[chain] ?? chain}
    </span>
  );
}
