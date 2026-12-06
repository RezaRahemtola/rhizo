import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon: Icon,
  title,
  children,
  className,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-6 py-10 text-center", className)}>
      <div className="mb-1 grid size-10 place-items-center rounded-full bg-muted text-muted-foreground">
        <Icon aria-hidden="true" className="size-5" />
      </div>
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="max-w-sm text-sm text-pretty text-muted-foreground">{children}</div>}
    </div>
  );
}

/** Data already shown stays on screen: this only notes that the last refresh failed. */
export function ErrorNote({ error }: { error: Error | null }) {
  if (!error) return null;
  const source = /mirrornode/i.test(error.message) ? "Hedera mirror node unavailable" : "Could not load data";
  return (
    <p role="status" title={error.message} className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground">
      {source}, retrying shortly.
    </p>
  );
}
