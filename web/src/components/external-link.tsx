import { ArrowUpRightIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "@/lib/utils";

export function ExternalLink({
  href,
  children,
  className,
  icon = true,
  ...props
}: React.ComponentProps<"a"> & { icon?: boolean }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cn(
        "inline-flex items-center gap-0.5 underline-offset-4 hover:text-foreground hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
        className,
      )}
      {...props}
    >
      {children}
      {icon && <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
