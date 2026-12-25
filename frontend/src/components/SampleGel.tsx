// ABOUTME: Start page picture: real payments of the selected address drawn as a gel.
// ABOUTME: The whole picture opens that address.

"use client";

import { useEffect, useRef } from "react";
import * as d3 from "d3";
import { drawBands, drawLanes, GLOW, laneGrid, PALETTE, prepare } from "@/lib/gel";
import { compactKas, formatDate } from "@/lib/format";
import type { Sample } from "@/lib/sample";

export default function SampleGel({ name, payments, onOpen }: { name: string; payments: Sample[]; onOpen: () => void }) {
  const boxRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const draw = () => {
      if (!boxRef.current || !canvasRef.current) return;
      const { width, height } = boxRef.current.getBoundingClientRect();
      if (!width) return;
      const ctx = prepare(canvasRef.current, width, height);
      const margin = width < 720 ? 14 : 24;
      const [left, right, top, bottom] = [margin, width - margin, 0, height - 30];
      const { step, center } = laneGrid(left, right);
      drawLanes(ctx, left, right, top, bottom);
      if (!payments.length) return;
      const times = d3.extent(payments, (s) => s.time) as [number, number];
      const x = d3.scaleLinear().domain(times).range([left, right]);
      const y = d3.scaleLog().domain([0.1, Math.max(700_000, 1.4 * d3.max(payments, (s) => s.kas)!)]).range([bottom - 14, top + 26]).clamp(true);
      drawBands(ctx, payments.map((s) => ({
        x: center(x(s.time)), y: y(s.kas), size: 1.8 + 5 * (Math.log10(Math.max(0.1, s.kas)) + 1) ** 2 / 49,
        color: s.covenant ? GLOW.covenant : GLOW.in, alpha: 0.92, split: s.covenant,
      })), step);
      ctx.font = `500 13px ${getComputedStyle(boxRef.current).fontFamily}`;
      ctx.fillStyle = PALETTE.muted;
      const dateLabel = d3.timeFormat(times[1] - times[0] > 180 * 86_400_000 ? "%b %Y" : "%b %-d");
      d3.scaleTime().domain(times).range([left, right]).ticks(Math.max(2, width / 180)).forEach((t) => {
        ctx.fillText(dateLabel(t), x(+t), height - 10);
      });
      ctx.fillStyle = PALETTE.ink;
      ctx.strokeStyle = "#000";
      ctx.lineWidth = 5;
      ctx.lineJoin = "round";
      const [largest, ...others] = [...payments].sort((a, b) => b.kas - a.kas);
      const second = others.find((s) => Math.abs(y(s.kas) - y(largest.kas)) > 16 || Math.abs(x(s.time) - x(largest.time)) > 160);
      for (const s of second ? [largest, second] : [largest]) {
        const label = `${compactKas(s.kas)} KAS`;
        const bx = center(x(s.time));
        const w = ctx.measureText(label).width;
        const at = bx + step + w > right ? bx - step - w : bx + step;
        ctx.strokeText(label, at, y(s.kas) + 4);
        ctx.fillText(label, at, y(s.kas) + 4);
      }
    };
    const observer = new ResizeObserver(draw);
    observer.observe(boxRef.current!);
    document.fonts.ready.then(draw);
    return () => observer.disconnect();
  }, [payments]);

  return (
    <button ref={boxRef} className="sample" onClick={onOpen}
      aria-label={payments.length ? `Open ${name}: amounts from ${formatDate(payments[0].time)} to ${formatDate(payments[payments.length - 1].time)}` : `Open ${name}`}>
      <canvas ref={canvasRef} aria-hidden="true" />
    </button>
  );
}
