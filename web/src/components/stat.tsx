import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export function Stat({
  label,
  value,
  hint,
  title,
  loading,
  tone,
  size = "md",
  className,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  title?: string;
  loading?: boolean;
  tone?: "positive" | "negative" | "neutral";
  size?: "md" | "lg";
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <dt className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</dt>
      <dd
        title={title}
        className={cn(
          "font-mono whitespace-nowrap font-medium tracking-tight tabular",
          size === "lg" ? "text-3xl sm:text-4xl" : "text-xl sm:text-2xl",
          tone === "positive" && "text-positive",
          tone === "negative" && "text-negative",
        )}
      >
        {loading ? <Skeleton className={cn(size === "lg" ? "h-10 w-32" : "h-8 w-20")} /> : value}
      </dd>
      {hint && <dd className="text-xs break-words text-muted-foreground">{hint}</dd>}
    </div>
  );
}

export const toneOf = (v: number | undefined) => (v === undefined || v === 0 ? "neutral" : v > 0 ? "positive" : "negative");
