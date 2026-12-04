import { useMemo, useRef, useState } from "react";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import type { Env } from "@/lib/api";
import { dateTime, int, usd, usdExact } from "@/lib/format";
import { usePnl } from "@/lib/queries";
import { cn } from "@/lib/utils";

const H = 260;
const PAD = { l: 52, r: 12, t: 12, b: 24 };

function niceTicks(min: number, max: number): number[] {
  const span = max - min || 1;
  const raw = span / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

// Points are evenly spaced by event index, so idle time never stretches the line.
function Chart({ points, start }: { points: { ts: string; label: string; deltaUsd: number; cumulativeUsd: number }[]; start: number }) {
  const ref = useRef<SVGSVGElement>(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const measure = (el: SVGSVGElement | null) => {
    (ref as { current: SVGSVGElement | null }).current = el;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
  };
  const vals = useMemo(() => [start, ...points.map((p) => p.cumulativeUsd), 0], [points, start]);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = (hi - lo || 1) * 0.08;
  const yMin = lo - pad;
  const yMax = hi + pad;
  const n = points.length;
  const iw = Math.max(w - PAD.l - PAD.r, 1);
  const x = (i: number) => PAD.l + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const y = (v: number) => PAD.t + (1 - (v - yMin) / (yMax - yMin)) * (H - PAD.t - PAD.b);
  const final = points[n - 1]?.cumulativeUsd ?? 0;
  const tone = final < 0 ? "text-negative" : "text-positive";
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.cumulativeUsd).toFixed(1)}`).join("");
  const area = n ? `${d}L${x(n - 1).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z` : "";
  const p = hover === null ? null : points[hover];
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const f = (e.clientX - r.left - PAD.l) / iw;
    setHover(Math.min(n - 1, Math.max(0, Math.round(f * (n - 1)))));
  };
  const tipW = 200;
  const tipLeft = p ? Math.min(Math.max(x(hover!) - tipW / 2, 0), Math.max(w - tipW, 0)) : 0;
  return (
    <div className="relative select-none">
      <svg
        ref={measure}
        role="img"
        aria-label={`Net P&L over ${int(n)} events, ending at ${usdExact(final, true)}`}
        className={cn("block w-full touch-pan-y", tone)}
        height={H}
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)}
      >
        {niceTicks(yMin, yMax).map((t) => (
          <g key={t} className="text-muted-foreground">
            <line x1={PAD.l} x2={w - PAD.r} y1={y(t)} y2={y(t)} stroke="currentColor" strokeOpacity={t === 0 ? 0 : 0.15} />
            <text x={PAD.l - 6} y={y(t)} textAnchor="end" dominantBaseline="middle" fontSize="11" fill="currentColor" className="font-mono">
              {usd(t)}
            </text>
          </g>
        ))}
        <line x1={PAD.l} x2={w - PAD.r} y1={y(0)} y2={y(0)} className="stroke-foreground" strokeOpacity={0.6} strokeDasharray="4 3" />
        {n > 0 && <path d={area} fill="currentColor" fillOpacity={0.1} />}
        {n > 1 && <path d={d} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" />}
        {n === 1 && <circle cx={x(0)} cy={y(points[0]!.cumulativeUsd)} r={3} fill="currentColor" />}
        <text x={PAD.l} y={H - 6} fontSize="11" className="fill-muted-foreground">
          event 1
        </text>
        <text x={w - PAD.r} y={H - 6} fontSize="11" textAnchor="end" className="fill-muted-foreground">
          event {int(n)}
        </text>
        {p && (
          <g>
            <line x1={x(hover!)} x2={x(hover!)} y1={PAD.t} y2={H - PAD.b} className="stroke-foreground" strokeOpacity={0.3} />
            <circle cx={x(hover!)} cy={y(p.cumulativeUsd)} r={4} fill="currentColor" className="stroke-background" strokeWidth={2} />
          </g>
        )}
      </svg>
      {p && (
        <div
          className="pointer-events-none absolute top-1 rounded-md border bg-popover p-2 text-xs text-popover-foreground shadow-md"
          style={{ left: tipLeft, width: tipW }}
        >
          <p className="font-medium">
            #{int(hover! + 1)} · {p.label}
          </p>
          <p className="text-muted-foreground">{dateTime(p.ts)}</p>
          <p className="mt-1 grid grid-cols-[1fr_auto] gap-x-2 font-mono tabular-nums">
            <span className="font-sans text-muted-foreground">Change</span>
            <span className={p.deltaUsd < 0 ? "text-negative" : "text-positive"}>{usdExact(p.deltaUsd, true)}</span>
            <span className="font-sans text-muted-foreground">Net P&L</span>
            <span className={p.cumulativeUsd < 0 ? "text-negative" : "text-positive"}>{usdExact(p.cumulativeUsd, true)}</span>
          </p>
        </div>
      )}
    </div>
  );
}

export default function PnlChart({ env, includeSetup }: { env: Env; includeSetup: boolean }) {
  const q = usePnl(env, includeSetup, true);
  const d = q.data;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="pr-6">
        <DialogTitle className="text-lg font-semibold">Net P&L over time</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          One point per event. {includeSetup ? "Includes" : "Excludes"} one-time setup fees.
        </DialogDescription>
      </div>
      {q.isPending && <Skeleton className="h-[260px] w-full" />}
      {q.isError && <p className="text-sm text-muted-foreground">Could not load the P&L series.</p>}
      {d && d.points.length === 0 && <p className="py-16 text-center text-sm text-muted-foreground">No events yet.</p>}
      {d && d.points.length > 0 && <Chart points={d.points} start={d.startUsd} />}
      {d?.capped && (
        <p className="text-xs text-muted-foreground">
          Showing the latest {int(d.points.length)} of {int(d.totalEvents)} events; the {int(d.aggregatedEvents)} older ones are folded into the starting value ({usdExact(d.startUsd, true)}).
        </p>
      )}
    </div>
  );
}
