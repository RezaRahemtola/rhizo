import { Fragment, type ReactNode } from "react";
import { CopyButton } from "@/components/copy-button";
import { cn } from "@/lib/utils";

const STRINGS = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\x60(?:[^\x60\\]|\\.)*\x60`;
const TOKEN = {
  ts: new RegExp(String.raw`(\/\/[^\n]*|${STRINGS}|\b(?:import|from|const|await|new|async|export|return|let)\b|\b\d+(?:\.\d+)?\b)`, "g"),
  // A comment starts at a line start or after whitespace; that prefix is captured (group 1) and
  // re-emitted as plain text. No lookbehind: Safari < 16.4 rejects the whole module on it.
  sh: new RegExp(String.raw`(^|\s)(#[^\n]*)|${STRINGS}|\b(?:curl|pnpm|npm)\b`, "g"),
};

function highlight(code: string, lang: "ts" | "sh"): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of code.matchAll(TOKEN[lang])) {
    const prefix = lang === "sh" && m[2] !== undefined ? m[1]! : "";
    const tok = m[0].slice(prefix.length);
    const i = m.index + prefix.length;
    if (i > last) out.push(code.slice(last, i));
    let cls: string;
    if (tok.startsWith("//") || tok.startsWith("#")) cls = "text-muted-foreground italic";
    else if (/^["'`]/.test(tok)) cls = "text-spore";
    else if (/^\d/.test(tok)) cls = "text-sky-600 dark:text-sky-300";
    else cls = "text-violet-600 dark:text-violet-300";
    out.push(cls ? <span key={i} className={cls}>{tok}</span> : <Fragment key={i}>{tok}</Fragment>);
    last = i + tok.length;
  }
  if (last < code.length) out.push(code.slice(last));
  return out;
}

export function CodeBlock({
  code,
  lang = "ts",
  title,
  className,
}: {
  code: string;
  lang?: "ts" | "sh";
  title?: string;
  className?: string;
}) {
  return (
    <div className={cn("overflow-hidden rounded-lg border bg-muted/40 dark:bg-black/30", className)}>
      <div className="flex items-center justify-between border-b px-3 py-1.5">
        <span className="font-mono text-xs text-muted-foreground">{title ?? (lang === "ts" ? "TypeScript" : "Shell")}</span>
        <CopyButton value={code} label={`Copy ${title ?? "code"}`} />
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed">
        <code>{highlight(code, lang)}</code>
      </pre>
    </div>
  );
}
