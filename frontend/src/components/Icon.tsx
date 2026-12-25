// ABOUTME: Small icon set drawn on one 16px grid with one stroke weight.
// ABOUTME: Decorative only; the control that uses an icon carries the label.

const PATHS = {
  search: "M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10Zm3.6-1.4L14 14",
  copy: "M5.5 5.5v-3h8v8h-3M2.5 5.5h8v8h-8z",
  check: "m3 8.5 3.2 3.2L13 5",
  close: "m4 4 8 8m0-8-8 8",
  play: "M5 3v10l8-5z",
  pause: "M5.5 3v10m5-10v10",
  external: "M9 3h4v4m0-4L7.5 8.5M11 9.5V13H3V5h3.5",
  older: "M13 8H3m4-4L3 8l4 4",
  newer: "M3 8h10M9 4l4 4-4 4",
  chevron: "m4 6 4 4 4-4",
} as const;

export default function Icon({ name, size = 16 }: { name: keyof typeof PATHS; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
