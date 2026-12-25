// ABOUTME: Start page picture: a real donation address drawn as a gel.
// ABOUTME: The whole picture opens that address.

"use client";

import { useEffect, useRef } from "react";
import * as d3 from "d3";
import { drawBands, drawLanes, GLOW, laneGrid, PALETTE, prepare } from "@/lib/gel";
import { compactKas, formatDate } from "@/lib/format";
import { SAMPLE } from "@/lib/sample";

export default function SampleGel({ name, onOpen }: { name: string; onOpen: () => void }) {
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
      const times = d3.extent(SAMPLE, (s) => s.time) as [number, number];
      const x = d3.scaleLinear().domain(times).range([left, right]);
      const y = d3.scaleLog().domain([0.1, 700_000]).range([bottom - 14, top + 26]).clamp(true);
      const { step, center } = laneGrid(left, right);
      drawLanes(ctx, left, right, top, bottom);
      drawBands(ctx, SAMPLE.map((s) => ({
        x: center(x(s.time)), y: y(s.kas), size: 1.8 + 5 * (Math.log10(Math.max(0.1, s.kas)) + 1) ** 2 / 49,
        color: s.covenant ? GLOW.covenant : GLOW.in, alpha: 0.92, split: s.covenant,
      })), step);
      ctx.font = `500 13px ${getComputedStyle(boxRef.current).fontFamily}`;
      ctx.fillStyle = PALETTE.muted;
      d3.scaleTime().domain(times).range([left, right]).ticks(Math.max(2, width / 180)).forEach((t) => {
        ctx.fillText(d3.timeFormat("%b %-d")(t), x(+t), height - 10);
      });
      ctx.fillStyle = PALETTE.ink;
      const top3 = [...SAMPLE].sort((a, b) => b.kas - a.kas).slice(0, 2);
      for (const s of top3) {
        const label = `${compactKas(s.kas)} KAS`;
        const bx = center(x(s.time));
        const w = ctx.measureText(label).width;
        ctx.fillText(label, bx + step + w > right ? bx - step - w : bx + step, y(s.kas) + 4);
      }
    };
    const observer = new ResizeObserver(draw);
    observer.observe(boxRef.current!);
    document.fonts.ready.then(draw);
    return () => observer.disconnect();
  }, []);

  return (
    <button ref={boxRef} className="sample" onClick={onOpen}
      aria-label={`Open ${name}: ${SAMPLE.length} payments received from ${formatDate(SAMPLE[0].time)} to ${formatDate(SAMPLE[SAMPLE.length - 1].time)}`}>
      <canvas ref={canvasRef} aria-hidden="true" />
    </button>
  );
}
