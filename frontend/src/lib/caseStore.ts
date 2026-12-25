// ABOUTME: LocalStorage-based case management and community labels.
// ABOUTME: Persists investigation notes, address labels, and saved graph states.

import type { AddressGraph } from "./api";

const CASES_KEY = "kaspa_forensics_cases";
const LABELS_KEY = "kaspa_forensics_labels";

export interface CaseNote {
  address: string;
  note: string;
  updated: number;
}

export interface SavedCase {
  id: string;
  name: string;
  center: string;
  notes: CaseNote[];
  labels: Record<string, string>;
  graph: AddressGraph;
  balance?: number | null; // when the case was saved; missing in older cases
  created: number;
  updated: number;
}

function loadJson<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key: string, value: unknown): boolean {
  if (typeof window === "undefined") return false;
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false; // browser storage is full or blocked
  }
}

/** Cases saved before covenant support have no flow data. */
export function normalizeGraph(graph: AddressGraph): AddressGraph {
  return {
    ...graph,
    // Saved cases can hold the withdrawn "peel_chain" label, which also matched ordinary payments with change.
    nodes: graph.nodes.map((n) => ({ ...n, patterns: n.patterns.filter((p) => p !== "peel_chain") })),
    legacy: graph.legacy ?? graph.center_deltas === undefined,
    krc20_tokens: graph.krc20_tokens ?? [],
    covenants: graph.covenants ?? [],
    center_deltas: graph.center_deltas ?? [],
    transactions: graph.transactions.map((t) => ({
      ...t, net: t.net ?? 0, flows: t.flows ?? [], covenants: t.covenants ?? [],
    })),
  };
}

// --- Cases ---

export function listCases(): SavedCase[] {
  return loadJson<SavedCase[]>(CASES_KEY, []);
}

export function saveCase(c: SavedCase): boolean {
  const cases = listCases().filter((x) => x.id !== c.id);
  cases.unshift(c);
  return saveJson(CASES_KEY, cases);
}

export function deleteCase(id: string): void {
  const cases = listCases().filter((x) => x.id !== id);
  saveJson(CASES_KEY, cases);
}

export function createCase(name: string, graph: AddressGraph, balance: number | null): SavedCase {
  const now = Date.now();
  return {
    id: `case_${now}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    center: graph.center,
    notes: [],
    labels: {},
    graph,
    balance,
    created: now,
    updated: now,
  };
}

// --- Community Labels ---

export function getLabels(): Record<string, string> {
  return loadJson<Record<string, string>>(LABELS_KEY, {});
}

export function setLabel(address: string, label: string): boolean {
  const labels = getLabels();
  if (label.trim()) {
    labels[address] = label.trim();
  } else {
    delete labels[address];
  }
  return saveJson(LABELS_KEY, labels);
}

export function getLabel(address: string): string {
  return getLabels()[address] || "";
}
