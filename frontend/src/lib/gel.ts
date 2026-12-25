// ABOUTME: Draws payments as luminous bands in time lanes, like an electrophoresis gel.
// ABOUTME: Band height on the page is the amount; overlapping bands add up and glow brighter.

/** Band colours are deeper than the text colours, because overlapping bands add up. */
export const GLOW = { in: "#e8873a", out: "#3d8fcc", covenant: "#e0527c", idle: "#555555" };

export const PALETTE = {
  gel: "#0a0a0a", lane: "#141414", line: "#3d3d3d", ink: "#f0f0ee", muted: "#ababa8",
  in: "#ffb066", out: "#72c3f2", covenant: "#ff86a8", idle: "#666666",
};

const LANE = 13;

export function laneGrid(left: number, right: number) {
  const count = Math.max(1, Math.round((right - left) / LANE));
  const step = (right - left) / count;
  return {
    count, step,
    center: (x: number) => left + (Math.max(0, Math.min(count - 1, Math.floor((x - left) / step))) + 0.5) * step,
  };
}

export interface Band { x: number; y: number; size: number; color: string; alpha: number; split?: boolean }

const sprites = new Map<string, HTMLCanvasElement>();

function sprite(color: string): HTMLCanvasElement {
  let image = sprites.get(color);
  if (image) return image;
  image = document.createElement("canvas");
  image.width = 1;
  image.height = 48;
  const ctx = image.getContext("2d")!;
  const glow = ctx.createLinearGradient(0, 0, 0, 48);
  glow.addColorStop(0, `${color}00`);
  glow.addColorStop(0.3, `${color}30`);
  glow.addColorStop(0.4, color);
  glow.addColorStop(0.6, color);
  glow.addColorStop(0.7, `${color}30`);
  glow.addColorStop(1, `${color}00`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 1, 48);
  sprites.set(color, image);
  return image;
}

/** Size a canvas for the screen and return its context in page pixels. */
export function prepare(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D {
  const ratio = window.devicePixelRatio || 1;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(ratio, ratio);
  return ctx;
}

export function drawLanes(ctx: CanvasRenderingContext2D, left: number, right: number, top: number, bottom: number) {
  const { count, step } = laneGrid(left, right);
  ctx.fillStyle = PALETTE.lane;
  for (let i = 0; i < count; i++) ctx.fillRect(left + i * step + 1.5, top, step - 3, bottom - top);
}

export function drawBands(ctx: CanvasRenderingContext2D, bands: Band[], step: number) {
  ctx.globalCompositeOperation = "lighter";
  const w = step - 3;
  for (const b of bands) {
    const h = b.size * 4;
    ctx.globalAlpha = b.alpha;
    if (b.split) {
      // A covenant is a split band, so it does not depend on colour alone.
      ctx.drawImage(sprite(b.color), b.x - w / 2, b.y - h / 2, w * 0.38, h);
      ctx.drawImage(sprite(b.color), b.x + w * 0.12, b.y - h / 2, w * 0.38, h);
    } else {
      ctx.drawImage(sprite(b.color), b.x - w / 2, b.y - h / 2, w, h);
    }
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
}
