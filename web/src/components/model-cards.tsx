import { CopyButton } from "@/components/copy-button";
import { CapabilityBadges, modelPrice } from "@/components/model-info";
import { ModelLogo } from "@/components/provider-logo";
import type { Env, Model } from "@/lib/api";
import { tokens } from "@/lib/format";
import { typeOf } from "@/lib/model-filter";
import { cn } from "@/lib/utils";

/** Narrow-screen stand-in for the model tables. */
export function ModelCardList({ models, env, className }: { models: Model[]; env: Env; className?: string }) {
  return (
    <ul className={cn("divide-y", className)}>
      {models.map((m) => {
        const p = modelPrice(m, env);
        return (
          <li key={m.id} className="flex flex-col gap-1.5 px-4 py-3">
            <div className="flex items-center gap-2 font-medium">
              <ModelLogo id={m.id} />
              <span>{m.name}</span>
            </div>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="font-mono tabular">{p.main}</span>
              <span className="text-xs text-muted-foreground">{typeOf(m) === "chat" ? `${tokens(m.context_length)} context` : typeOf(m)}</span>
            </div>
            <span className="-mt-1 text-xs text-muted-foreground">{p.unit}</span>
            <span className="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-muted-foreground">
              <span className="truncate">{m.id}</span>
              <CopyButton value={m.id} label={`Copy model id ${m.id}`} className="size-6 shrink-0" />
            </span>
            <CapabilityBadges model={m} />
          </li>
        );
      })}
    </ul>
  );
}
