import { cn } from "@/lib/utils";

export function LiveDot({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("relative inline-flex size-2", className)}>
      <span className="absolute inset-0 rounded-full bg-spore animate-pulse-dot" />
      <span className="absolute -inset-1 rounded-full bg-spore/20" />
    </span>
  );
}
