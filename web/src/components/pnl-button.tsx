import { ChartLineIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { Env } from "@/lib/api";

const PnlChart = lazy(() => import("./pnl-chart"));

export function PnlButton({ env, includeSetup }: { env: Env; includeSetup: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button
          type="button"
          aria-label="Show Net P&L over time"
          title="Net P&L over time"
          className="ml-2 inline-flex cursor-pointer size-8 items-center justify-center rounded-md border align-middle text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <ChartLineIcon aria-hidden="true" className="size-4" />
        </button>
      </DialogTrigger>
      {open && (
        <DialogContent>
          <Suspense fallback={<Skeleton className="h-[320px] w-full" />}>
            <PnlChart env={env} includeSetup={includeSetup} />
          </Suspense>
        </DialogContent>
      )}
    </Dialog>
  );
}
