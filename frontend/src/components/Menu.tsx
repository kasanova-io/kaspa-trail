// ABOUTME: Button that opens a small panel below it.
// ABOUTME: Closes on Escape, on an outside click and when another menu opens.

"use client";

import { useEffect, useRef } from "react";
import Icon from "./Icon";

interface MenuProps { label: string; quiet?: boolean; className?: string; children: React.ReactNode }

export default function Menu({ label, quiet, className = "", children }: MenuProps) {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (ref.current?.open && !ref.current.contains(e.target as Node)) ref.current.open = false;
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !ref.current?.open) return;
      ref.current.open = false;
      ref.current.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, []);

  return (
    <details ref={ref} className={`menu ${className}`}>
      <summary className={quiet ? "link" : "button"}>{label}<Icon name="chevron" size={13} /></summary>
      <div className="menu-body">{children}</div>
    </details>
  );
}
