// ABOUTME: Shared formatting for amounts, dates and transaction types.
// ABOUTME: One vocabulary for every view.

import { sompiToKasNum } from "./api";

export function formatUsd(amount: number): string {
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(2)}M`;
  if (amount >= 1_000) return `$${(amount / 1_000).toFixed(1)}K`;
  return `$${amount.toFixed(2)}`;
}

export function formatKas(sompi: number): string {
  const kas = sompiToKasNum(Math.abs(sompi));
  const digits = kas >= 1000 ? 0 : kas >= 1 ? 2 : kas >= 0.01 ? 4 : 8;
  return kas.toLocaleString("en-US", { maximumFractionDigits: digits });
}

/** Every decimal, for places where one transaction is examined. */
export function exactKas(sompi: number): string {
  return sompiToKasNum(Math.abs(sompi)).toLocaleString("en-US", { maximumFractionDigits: 8 });
}

export function compactKas(kas: number): string {
  if (kas > 0 && kas < 0.1) return "<0.1";
  return kas.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** The year is left out when it is the current one. */
export function formatDateTime(ms: number): string {
  const date = new Date(ms);
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return date.toLocaleString("en-US", {
    month: "short", day: "numeric", year, hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export const PROTOCOLS: Record<string, string> = {
  kas: "KAS", covenant: "Covenants", krc20: "KRC20", kns: "KNS", krc721: "KRC721",
  kasia: "Kasia", p2sh: "P2SH",
};

const TYPE_LABELS: Record<string, string> = {
  kas: "Transfer",
  "covenant:genesis": "Covenant created",
  "covenant:transition": "Covenant moved",
  "covenant:close": "Covenant output spent",
  "krc20:deploy": "KRC20 deploy",
  "krc20:mint": "KRC20 mint",
  "krc20:transfer": "KRC20 transfer",
  "krc20:list": "KRC20 listing",
  "krc20:send": "KRC20 swap",
  "kns:create": "KNS registration",
  "kns:reveal": "KNS reveal",
  "krc721:transfer": "KRC721 transfer",
  "krc721:mint": "KRC721 mint",
  "kasia:message": "Kasia message",
  "p2sh:commit": "P2SH commit",
};

export function typeLabel(type: string): string {
  const [family, action, token] = type.split(":");
  const label = TYPE_LABELS[action ? `${family}:${action}` : family] ?? type;
  return token ? `${label}, ${token}` : label;
}
