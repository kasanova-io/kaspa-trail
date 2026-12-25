// ABOUTME: Plots each transaction by time and amount, with the balance below.
// ABOUTME: Dragging on the balance strip selects the time range for every view.

"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import * as d3 from "d3";
import { type TxSummary, sompiToKasNum } from "@/lib/api";
import type { BalancePoint, TimeRange } from "@/lib/analysis";
import { drawBands, drawLanes, GLOW, laneGrid, PALETTE, prepare } from "@/lib/gel";
import { compactKas, formatDate, formatDateTime, formatKas, typeLabel } from "@/lib/format";

interface TimelineProps {
  /** Loaded transactions, and amounts still held from transactions that are not loaded. */
  transactions: TxSummary[];
  earlier: ReadonlySet<string>;
  isActive: (tx: TxSummary) => boolean;
  balances: BalancePoint[];
  domain: TimeRange;
  /** Why the balance is not drawn. */
  balanceNote: string;
  loadedFrom: number;
  unloadedCount: number;
  range: TimeRange | null;
  onRangeChange: (range: TimeRange | null) => void;
  selectedTx: string | null;
  onSelectTx: (txId: string) => void;
}

const LEFT = 58;
const RIGHT = 18;
const TOP = 22;
const STRIP = 62;
const AXIS = 24;

function timeLabel(t: Date): string {
  if (t.getHours() || t.getMinutes()) return d3.timeFormat("%H:%M")(t);
  return d3.timeFormat(t.getMonth() === 0 && t.getDate() === 1 ? "%b %-d, %Y" : "%b %-d")(t);
}

export default function Timeline({
  transactions, earlier, isActive, balances, balanceNote, domain, loadedFrom, unloadedCount,
  range, onRangeChange, selectedTx, onSelectTx,
}: TimelineProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const brushRef = useRef<SVGGElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<TxSummary | null>(null);
  const onRangeRef = useRef(onRangeChange);
  onRangeRef.current = onRangeChange;

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(wrapRef.current!);
    return () => observer.disconnect();
  }, []);

  const moves = useMemo(() => transactions.filter((t) => t.net !== 0), [transactions]);
  const hasOut = useMemo(() => moves.some((t) => t.net < 0), [moves]);
  const hasIn = useMemo(() => moves.some((t) => t.net > 0), [moves]);
  const upper = hasIn ? (hasOut ? 160 : 270) : 14;
  const lower = hasOut ? (hasIn ? 130 : 270) : 14;
  const zero = TOP + upper;
  const stripTop = zero + lower + AXIS;
  const height = stripTop + STRIP + 4;

  const x = useMemo(
    () => d3.scaleTime().domain(domain).range([LEFT, Math.max(LEFT + 1, width - RIGHT)]),
    [domain, width]
  );
  const magnitude = useMemo(() => {
    const amounts = moves.map((t) => sompiToKasNum(Math.abs(t.net))).sort(d3.ascending);
    const typicalLow = Math.max(1e-6, d3.quantileSorted(amounts, 0.05) ?? 1);
    const low = Math.min(0.1, 10 ** Math.floor(Math.log10(typicalLow) - 0.5));
    return d3.scaleLog().domain([low, Math.max(low * 100, amounts[amounts.length - 1] ?? 1)]).range([5, 1]).clamp(true);
  }, [moves]);

  const lanes = useMemo(() => laneGrid(LEFT, Math.max(LEFT + 1, width - RIGHT)), [width]);
  const points = useMemo(() => moves.map((tx) => {
    const kas = sompiToKasNum(Math.abs(tx.net));
    const share = (5 - magnitude(kas)) / 4;
    return {
      tx, share, px: lanes.center(x(tx.block_time)),
      py: tx.net > 0 ? zero - 8 - share * (upper - 14) : zero + 8 + share * (lower - 14),
      size: 1.8 + share * share * 5,
    };
  }), [moves, magnitude, x, zero, upper, lower, lanes]);

  const tree = useMemo(
    () => d3.quadtree<(typeof points)[number]>().x((p) => p.px).y((p) => p.py).addAll(points.filter((p) => isActive(p.tx))),
    [points, isActive]
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !width) return;
    const ctx = prepare(canvas, width, height);
    const active = points.map((p) => isActive(p.tx));
    drawLanes(ctx, LEFT, width - RIGHT, TOP, zero + lower);
    drawBands(ctx, points.map((p, i) => ({
      x: p.px, y: p.py, size: p.size, split: p.tx.covenants.length > 0,
      alpha: !active[i] ? 0.25 : earlier.has(p.tx.tx_id) ? 0.5 : 0.92,
      color: !active[i] ? GLOW.idle : p.tx.covenants.length ? GLOW.covenant : p.tx.net > 0 ? GLOW.in : GLOW.out,
    })), lanes.step);

    // Name the largest movements so the scale can be read without hovering.
    ctx.globalAlpha = 1;
    ctx.font = "600 13px " + getComputedStyle(canvas).fontFamily;
    ctx.fillStyle = PALETTE.ink;
    const placed: number[][] = [];
    const ranked = points.filter((_, i) => active[i]).sort((a, b) => Math.abs(b.tx.net) - Math.abs(a.tx.net));
    const uniform = ranked.length > 5 && Math.abs(ranked[0].tx.net) < 2 * Math.abs(ranked[ranked.length >> 1].tx.net);
    const largest = uniform ? [] : ranked.slice(0, 12);
    for (const p of largest) {
      const label = compactKas(sompiToKasNum(Math.abs(p.tx.net)));
      const w = ctx.measureText(label).width;
      const lx = p.px + lanes.step + w > width - RIGHT ? p.px - lanes.step - w : p.px + lanes.step;
      if (placed.some(([a, b, c]) => lx < b + 8 && lx + w > a - 8 && Math.abs(p.py - c) < 15)) continue;
      placed.push([lx, lx + w, p.py]);
      if (placed.length > 5) break;
      ctx.lineWidth = 4;
      ctx.strokeStyle = PALETTE.gel;
      ctx.strokeText(label, lx, p.py + 4);
      ctx.fillText(label, lx, p.py + 4);
    }
  }, [points, earlier, isActive, width, height, zero, lower, lanes]);

  useEffect(() => {
    if (!brushRef.current || !width) return;
    const brush = d3.brushX<unknown>()
      .extent([[LEFT, stripTop], [width - RIGHT, stripTop + STRIP]])
      .on("end", (event: d3.D3BrushEvent<unknown>) => {
        if (!event.sourceEvent) return;
        const s = event.selection as [number, number] | null;
        onRangeRef.current(s ? [x.invert(s[0]).getTime(), x.invert(s[1]).getTime()] : null);
      });
    const g = d3.select(brushRef.current);
    g.call(brush);
    const clamp = (t: number) => Math.max(LEFT, Math.min(width - RIGHT, x(t)));
    g.call(brush.move, range ? [clamp(range[0]), clamp(range[1])] : null);
  }, [x, width, stripTop, range]);

  const y = d3.scaleLinear()
    .domain([0, d3.max(balances, (b) => b.balance) || 1]).range([stripTop + STRIP, stripTop + 6]);
  const area = d3.area<BalancePoint>().curve(d3.curveStepAfter)
    .x((b) => x(b.time)).y0(stripTop + STRIP).y1((b) => y(b.balance));
  const last = balances[balances.length - 1];
  const balancePoints = last ? [...balances, { time: domain[1], balance: last.balance }] : [];

  const [lowest, highest] = magnitude.domain();
  const ticks = [0.0001, 0.01, 1, 100, 10_000, 1_000_000].filter((v) => v > lowest * 1.5 && v <= highest);
  const offset = (v: number, size: number) => 8 + ((5 - magnitude(v)) / 4) * (size - 14);
  const timeTicks = x.ticks(Math.max(2, Math.floor(width / 100)));
  const gapEnd = x(loadedFrom);

  function nearest(event: React.PointerEvent) {
    const box = wrapRef.current!.getBoundingClientRect();
    const py = event.clientY - box.top;
    if (py > zero + lower) return null;
    return tree.find(event.clientX - box.left, py, 22)?.tx ?? null;
  }

  const focus = hover ?? moves.find((t) => t.tx_id === selectedTx) ?? null;
  const focusPoint = focus && points.find((p) => p.tx === focus);

  return (
    <div ref={wrapRef} className="timeline" style={{ height }}
      onPointerMove={(e) => setHover(nearest(e))}
      onPointerLeave={() => setHover(null)}
      onClick={(e) => { const tx = nearest(e as unknown as React.PointerEvent); if (tx && !earlier.has(tx.tx_id)) onSelectTx(tx.tx_id); }}
    >
      {width > 0 && (
        <svg width={width} height={height} className="timeline-grid" aria-hidden="true">
          <defs>
            <pattern id="unloaded" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="7" stroke={PALETTE.line} strokeWidth="2" />
            </pattern>
          </defs>
          {unloadedCount > 0 && gapEnd > LEFT + 2 && (
            <rect x={LEFT} y={earlier.size ? stripTop : TOP - 8} width={gapEnd - LEFT} height={earlier.size ? STRIP : height - TOP + 4} fill="url(#unloaded)" />
          )}
          {ticks.map((v) => (
            <g key={v}>
              {hasIn && <><line x1={LEFT - 6} x2={LEFT} y1={zero - offset(v, upper)} y2={zero - offset(v, upper)} stroke={PALETTE.muted} />
                <text x={LEFT - 10} y={zero - offset(v, upper) + 4} textAnchor="end">{v < 1 ? v : compactKas(v)}</text></>}
              {hasOut && <><line x1={LEFT - 6} x2={LEFT} y1={zero + offset(v, lower)} y2={zero + offset(v, lower)} stroke={PALETTE.muted} />
                <text x={LEFT - 10} y={zero + offset(v, lower) + 4} textAnchor="end">{v < 1 ? v : compactKas(v)}</text></>}
            </g>
          ))}
          {hasIn && hasOut && <line x1={LEFT} x2={width - RIGHT} y1={zero} y2={zero} stroke={PALETTE.muted} />}
          {hasIn && <text x={LEFT} y={12} className="strong" fill={PALETTE.in}>{earlier.size ? "Received or still held, KAS" : "Received, KAS"}</text>}
          {hasOut && <text x={LEFT} y={hasIn ? zero + lower + 4 : 12} className="strong" fill={PALETTE.out}>Sent, KAS</text>}
          {timeTicks.map((t) => (
            <text key={+t} x={x(t)} y={stripTop - 7} textAnchor="middle">{timeLabel(t)}</text>
          ))}
          <path d={area(balancePoints) ?? ""} fill="#2e2e2e" />
          <path d={area.lineY1()(balancePoints) ?? ""} fill="none" stroke={PALETTE.muted} />
          <text x={LEFT - 10} y={stripTop + 16} textAnchor="end">Balance</text>
          {balanceNote && <text x={LEFT + 10} y={stripTop + STRIP / 2 + 4} className="over">{balanceNote}</text>}
        </svg>
      )}
      <canvas ref={canvasRef} style={{ width: "100%", height }} role="img"
        aria-label={`${moves.length} amounts from ${formatDate(domain[0])} to ${formatDate(domain[1])}. Select the Transactions tab for a list.`} />
      <svg width={width} height={height} className="timeline-brush">
        <g ref={brushRef} />
        {focusPoint && (
          <rect x={focusPoint.px - lanes.step / 2 - 1} y={focusPoint.py - focusPoint.size - 4} width={lanes.step + 2} height={focusPoint.size * 2 + 8} fill="none" stroke={PALETTE.ink} strokeWidth="1.5" />
        )}
      </svg>
      {hover && focusPoint && (
        <div className="timeline-tip" style={{
          left: Math.min(Math.max(focusPoint.px, 110), width - 120), top: focusPoint.py < 90 ? focusPoint.py + 18 : focusPoint.py - 76,
        }}>
          <strong>{earlier.has(hover.tx_id) ? "" : hover.net > 0 ? "+" : "−"}{formatKas(hover.net)} KAS</strong>
          <span>{earlier.has(hover.tx_id) ? "Still held, payer not loaded" : typeLabel(hover.tx_type)}</span>
          <span>{earlier.has(hover.tx_id) ? "About " : ""}{formatDateTime(hover.block_time)}</span>
        </div>
      )}
    </div>
  );
}
