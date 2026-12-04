import { Badge } from "@/components/ui/badge";
import type { Env, Model } from "@/lib/api";
import { usd } from "@/lib/format";
import { billingOf, typeOf } from "@/lib/model-filter";
import { cn } from "@/lib/utils";

export function modelPrice(m: Model, env: Env): { main: string; unit: string } {
  if (m.pricing.per_image !== undefined) {
    const sizes = Object.values(m.rhizo?.price_by_size ?? {}).map(Number);
    const varies = sizes.some((p) => p !== Number(m.pricing.per_image));
    return { main: usd(Number(m.pricing.per_image)), unit: varies ? `per image at ${m.rhizo?.default_size ?? "1024x1024"}` : "per image" };
  }
  if (m.pricing.per_1k_chars !== undefined) return { main: usd(Number(m.pricing.per_1k_chars)), unit: "per 1k chars" };
  if (m.pricing.request !== undefined) {
    const onEnv = m.rhizo?.request_by_network?.[env] ?? m.pricing.request;
    return { main: usd(Number(onEnv)), unit: `per request on ${env}` };
  }
  const perM = (v: string | undefined) => usd(Number(v ?? 0) * 1e6);
  return { main: `${perM(m.pricing.prompt)} / ${perM(m.pricing.completion)}`, unit: "per 1M tokens in / out" };
}

export const billedOnMaxTokens = (m: Model) => billingOf(m) === "max_tokens";

export const MAX_TOKENS_NOTE =
  "The price counts your input plus the full max_tokens, is set upfront and is not refunded. Lower max_tokens to pay less.";

function capabilityBadges(m: Model): Array<{ label: string; muted?: boolean }> {
  const out: Array<{ label: string; muted?: boolean }> = [];
  if (typeOf(m) === "image") out.push({ label: "Image generation" });
  if (typeOf(m) === "speech") out.push({ label: "Text to speech" });
  if (m.architecture?.input_modalities?.includes("image")) out.push({ label: "Vision" });
  if (m.supported_parameters?.includes("tools")) out.push({ label: "Tools" });
  if (m.supported_parameters?.includes("reasoning")) out.push({ label: "Reasoning" });
  if (m.rhizo?.available === false) out.push({ label: "Limited availability", muted: true });
  if (m.rhizo?.slow) out.push({ label: "Slow", muted: true });
  if (billedOnMaxTokens(m)) out.push({ label: "Priced on max_tokens", muted: true });
  return out;
}

export function CapabilityBadges({ model, className }: { model: Model; className?: string }) {
  return (
    <div className={cn("flex flex-wrap gap-1", className)}>
      {capabilityBadges(model).map((b) => (
        <Badge key={b.label} variant={b.muted ? "secondary" : "outline"} className={b.muted ? "text-muted-foreground" : undefined}>
          {b.label}
        </Badge>
      ))}
    </div>
  );
}
