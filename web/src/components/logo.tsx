import { cn } from "@/lib/utils";

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={cn("size-7", className)}>
      <rect width="32" height="32" rx="8" className="fill-foreground dark:fill-card" />
      <g fill="none" className="stroke-spore" strokeWidth="2.2" strokeLinecap="round">
        <path d="M6 22c5 0 7-3 10-6s5-6 10-6" />
        <path d="M16 16c-2-3-2-6 0-9" />
        <path d="M16 16c3 2 5 5 5 9" />
      </g>
      <g className="fill-spore">
        <circle cx="6" cy="22" r="2.4" />
        <circle cx="26" cy="10" r="2.4" />
        <circle cx="16" cy="7" r="2" />
        <circle cx="21" cy="25" r="2" />
        <circle cx="16" cy="16" r="2.8" />
      </g>
    </svg>
  );
}
