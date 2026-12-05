import alibaba from "@lobehub/icons-static-svg/icons/alibaba-color.svg?raw";
import anthropic from "@lobehub/icons-static-svg/icons/claude-color.svg?raw";
import bytedance from "@lobehub/icons-static-svg/icons/bytedance-color.svg?raw";
import deepseek from "@lobehub/icons-static-svg/icons/deepseek-color.svg?raw";
import elevenlabs from "@lobehub/icons-static-svg/icons/elevenlabs.svg?raw";
import google from "@lobehub/icons-static-svg/icons/gemini-color.svg?raw";
import minimax from "@lobehub/icons-static-svg/icons/minimax-color.svg?raw";
import mistral from "@lobehub/icons-static-svg/icons/mistral-color.svg?raw";
import moonshot from "@lobehub/icons-static-svg/icons/kimi-color.svg?raw";
import nvidia from "@lobehub/icons-static-svg/icons/nvidia-color.svg?raw";
import openai from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import poolside from "@lobehub/icons-static-svg/icons/poolside.svg?raw";
import qwen from "@lobehub/icons-static-svg/icons/qwen-color.svg?raw";
import stepfun from "@lobehub/icons-static-svg/icons/stepfun-color.svg?raw";
import tencent from "@lobehub/icons-static-svg/icons/hunyuan-color.svg?raw";
import xai from "@lobehub/icons-static-svg/icons/grok.svg?raw";
import xiaomi from "@lobehub/icons-static-svg/icons/xiaomimimo.svg?raw";
import zai from "@lobehub/icons-static-svg/icons/zai.svg?raw";
import { useId } from "react";
import { providerLabel, providerOf } from "@/lib/model-filter";
import { cn } from "@/lib/utils";

// Bundled SVG markup from a trusted package; monochrome icons use currentColor and follow the theme.
const LOGOS: Record<string, string> = {
  alibaba,
  anthropic,
  bytedance,
  deepseek,
  elevenlabs,
  google,
  minimax,
  mistral,
  moonshot,
  nvidia,
  openai,
  poolside,
  qwen,
  stepfun,
  tencent,
  xai,
  xiaomi,
  zai,
};

// Gradient ids must be unique per instance: a url(#id) that resolves to a copy inside a display:none
// subtree renders nothing.
function scopeIds(svg: string, scope: string): string {
  return svg.replace(/id="([^"]+)"/g, `id="$1-${scope}"`).replace(/url\(#([^)]+)\)/g, `url(#$1-${scope})`);
}

export function ProviderLogo({ provider, className }: { provider: string; className?: string }) {
  const scope = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const raw = LOGOS[provider];
  const svg = raw && scopeIds(raw, scope);
  if (!svg) {
    return (
      <span
        aria-hidden="true"
        className={cn("grid size-5 shrink-0 place-items-center rounded bg-muted text-[10px] font-semibold text-muted-foreground uppercase", className)}
      >
        {providerLabel(provider).charAt(0)}
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn("inline-flex size-5 shrink-0 items-center justify-center text-foreground [&>svg]:size-full", className)}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function ModelLogo({ id, className }: { id: string; className?: string }) {
  return <ProviderLogo provider={providerOf(id)} className={className} />;
}
