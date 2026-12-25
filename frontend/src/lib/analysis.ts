// ABOUTME: Derives counterparties, balances, covenants and merged graphs from loaded transactions.
// ABOUTME: Every view reads these results, so one time range or filter applies everywhere.

import type {
  AddressGraph, CenterDelta, CovenantStep, CovenantSummary, GraphEdge, GraphNode, TxFlow, TxSummary,
} from "./api";

export type TimeRange = [number, number];

export const COVENANT_PREFIX = "covenant:";

export function covenantEntity(covenantId: string): string {
  return COVENANT_PREFIX + covenantId;
}

export function shortId(id: string): string {
  const covenant = id.startsWith(COVENANT_PREFIX);
  const body = id.slice(id.indexOf(":") + 1);
  if (body.length <= 14) return body;
  return covenant ? `${body.slice(0, 8)}…${body.slice(-4)}` : `${body.slice(0, 6)}…${body.slice(-6)}`;
}

export function matchesProtocol(type: string, filter: string): boolean {
  if (filter === "all") return true;
  const [family, , token] = type.split(":");
  const [wantedFamily, wantedToken] = filter.split(":");
  return family === wantedFamily && (!wantedToken || token === wantedToken);
}

/** A transaction can move several covenants, so each of them counts for the filter. */
export function matchesTx(tx: TxSummary, filter: string): boolean {
  const [family, token] = filter.split(":");
  if (family !== "covenant") return matchesProtocol(tx.tx_type, filter);
  return tx.covenants.some((c) => !token || c.name === token);
}

/** Payments of a transaction, without change. With a party, only what it exchanged with the address. */
export function paymentsOf(tx: TxSummary, center: string, party: string | null): TxFlow[] {
  return tx.flows.filter((f) => f.source !== f.target && (!party
    || (f.source === center && f.target === party) || (f.source === party && f.target === center)));
}

export function involves(tx: TxSummary, party: string): boolean {
  return tx.flows.some((f) => f.source === party || f.target === party);
}

export interface Counterparty {
  id: string;
  received: number; // sompi the address received from this party
  sent: number;
  txCount: number;
  first: number;
  last: number;
  estimated: boolean; // some amounts are split between several payers
  payments: { time: number; amount: number; incoming: boolean }[];
}

export function listCounterparties(transactions: TxSummary[], center: string): Counterparty[] {
  const found = new Map<string, Counterparty>();
  for (const tx of transactions) {
    const seen = new Set<string>();
    for (const flow of tx.flows) {
      if (flow.source === flow.target) continue;
      const incoming = flow.target === center;
      if (!incoming && flow.source !== center) continue;
      const id = incoming ? flow.source : flow.target;
      const party = found.get(id) ??
        { id, received: 0, sent: 0, txCount: 0, first: tx.block_time, last: tx.block_time, estimated: false, payments: [] };
      if (incoming) party.received += flow.amount;
      else party.sent += flow.amount;
      party.estimated ||= !!flow.estimated;
      party.payments.push({ time: tx.block_time, amount: flow.amount, incoming });
      if (!seen.has(id)) party.txCount += 1;
      seen.add(id);
      party.first = Math.min(party.first, tx.block_time);
      party.last = Math.max(party.last, tx.block_time);
      found.set(id, party);
    }
  }
  return [...found.values()].sort((a, b) => b.received + b.sent - (a.received + a.sent));
}

export interface BalancePoint { time: number; balance: number }

/** Balance after each loaded transaction, counted back from the current balance. */
export function balanceHistory(deltas: CenterDelta[], current: number): BalancePoint[] {
  const newestFirst = [...deltas].sort((a, b) => b.block_time - a.block_time);
  const points: BalancePoint[] = [];
  let balance = current;
  for (const d of newestFirst) {
    points.push({ time: d.block_time, balance });
    balance -= d.net;
  }
  if (newestFirst.length) points.push({ time: newestFirst[newestFirst.length - 1].block_time, balance });
  return points.reverse();
}

export function summarizeCovenants(transactions: TxSummary[]): CovenantSummary[] {
  const found = new Map<string, CovenantSummary>();
  for (const tx of transactions) {
    for (const action of tx.covenants) {
      let entry = found.get(action.covenant_id);
      if (!entry) {
        entry = {
          covenant_id: action.covenant_id, name: action.name, tx_count: 0,
          first_seen: tx.block_time, last_seen: tx.block_time,
          last_tx_id: tx.tx_id, last_amount: action.amount_out, actions: {},
        };
        found.set(action.covenant_id, entry);
      }
      entry.tx_count += 1;
      entry.first_seen = Math.min(entry.first_seen, tx.block_time);
      if (tx.block_time > entry.last_seen) {
        entry.last_seen = tx.block_time;
        entry.last_tx_id = tx.tx_id;
        entry.last_amount = action.amount_out;
      }
      entry.actions[action.action] = (entry.actions[action.action] ?? 0) + 1;
    }
  }
  return [...found.values()].sort((a, b) => b.tx_count - a.tx_count || b.last_amount - a.last_amount);
}

export function edgesFromTransactions(transactions: TxSummary[]): GraphEdge[] {
  const edges = new Map<string, GraphEdge>();
  for (const tx of transactions) {
    for (const flow of tx.flows) {
      const id = `${flow.source}->${flow.target}`;
      let edge = edges.get(id);
      if (!edge) {
        edge = {
          id, source: flow.source, target: flow.target, total_amount: 0, tx_count: 0, tx_ids: [],
          is_change: flow.source === flow.target, first_seen: tx.block_time,
          last_seen: tx.block_time, tx_types: {},
        };
        edges.set(id, edge);
      }
      edge.total_amount += flow.amount;
      if (flow.estimated) edge.estimated = true;
      edge.tx_count += 1;
      edge.tx_ids.push(tx.tx_id);
      edge.first_seen = Math.min(edge.first_seen, tx.block_time);
      edge.last_seen = Math.max(edge.last_seen, tx.block_time);
      edge.tx_types[tx.tx_type] = (edge.tx_types[tx.tx_type] ?? 0) + 1;
    }
  }
  return [...edges.values()];
}

/** Where the next older page of the searched address starts. */
export function nextOffset(graph: AddressGraph): number {
  return graph.cursor ?? graph.tx_loaded;
}

function netFor(tx: TxSummary, center: string): number {
  return tx.flows.reduce((net, f) => {
    if (f.source === f.target) return net;
    return net + (f.target === center ? f.amount : 0) - (f.source === center ? f.amount : 0);
  }, 0);
}

const PAGE_OVERLAP = 20;

/** Add another page of this address, or another address's transactions, without double counting. */
export function mergeGraphs(graph: AddressGraph, incoming: AddressGraph): AddressGraph {
  const samePage = incoming.center === graph.center;
  if (samePage) {
    // Payments that arrived after the first page would not match the balance and the count of that time.
    const newest = Math.max(...graph.center_deltas.map((d) => d.block_time));
    if (Number.isFinite(newest)) {
      const older = <T extends { block_time: number }>(rows: T[]) => rows.filter((r) => r.block_time <= newest);
      incoming = { ...incoming, transactions: older(incoming.transactions), center_deltas: older(incoming.center_deltas) };
    }
  }
  // New payments move every older row down, so a page that starts where the last one ended repeats rows but skips none.
  const end = nextOffset(graph) + incoming.tx_loaded;
  const arrived = Math.max(0, incoming.tx_total - graph.tx_total);
  const loaded = samePage
    ? Math.min(graph.tx_total, Math.max(graph.tx_loaded, graph.tx_total - (incoming.tx_total - end)))
    : graph.tx_loaded;
  const known = new Set(graph.transactions.map((t) => t.tx_id));
  // The address's own page has the exact change, fees included, so it replaces an estimate.
  const incomingIds = new Set(incoming.transactions.map((t) => t.tx_id));
  const kept = samePage ? graph.transactions.filter((t) => !incomingIds.has(t.tx_id)) : graph.transactions;
  const added = samePage ? incoming.transactions : incoming.transactions
    .filter((t) => !known.has(t.tx_id)).map((t) => ({ ...t, net: netFor(t, graph.center) }));
  const transactions = [...kept, ...added].sort((a, b) => b.block_time - a.block_time);
  const counts = new Map<string, number>();
  for (const tx of transactions) {
    for (const id of new Set(tx.flows.flatMap((f) => [f.source, f.target]))) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  const nodes = new Map<string, GraphNode>(graph.nodes.map((n) => [n.id, n]));
  for (const n of incoming.nodes) {
    const existing = nodes.get(n.id);
    const patterns = Array.from(new Set([...(existing?.patterns ?? []), ...n.patterns]));
    nodes.set(n.id, existing ? { ...existing, patterns } : { ...n, is_center: false });
  }
  const knownDeltas = new Set(graph.center_deltas.map((d) => d.tx_id));
  return {
    ...graph,
    nodes: [...nodes.values()].map((n) => ({ ...n, tx_count: counts.get(n.id) ?? n.tx_count })),
    edges: graph.legacy
      ? [...graph.edges, ...incoming.edges.filter((e) => !graph.edges.some((k) => k.id === e.id))]
      : edgesFromTransactions(transactions),
    transactions,
    tx_loaded: loaded,
    // After many new payments, continue near the oldest loaded row instead of reading only new ones.
    cursor: samePage ? Math.max(end, graph.tx_loaded + arrived - PAGE_OVERLAP) : graph.cursor,
    krc20_tokens: Array.from(new Set([...graph.krc20_tokens, ...incoming.krc20_tokens])).sort(),
    covenants: summarizeCovenants(transactions),
    center_deltas: samePage
      ? [...graph.center_deltas, ...incoming.center_deltas.filter((d) => !knownDeltas.has(d.tx_id))]
      : graph.center_deltas,
  };
}

/** The network of only these transactions. */
export function networkOf(graph: AddressGraph, transactions: TxSummary[]): AddressGraph {
  const edges = edgesFromTransactions(transactions);
  const present = new Set([graph.center, ...edges.flatMap((e) => [e.source, e.target])]);
  return { ...graph, nodes: graph.nodes.filter((n) => present.has(n.id)), edges };
}

/** Keep the parties that exchanged the most value with the searched and added addresses. */
export function largestParties(graph: AddressGraph, limit: number, hubs: string[], keep: (string | null)[]): AddressGraph {
  if (graph.nodes.length <= limit) return graph;
  const centers = new Set([graph.center, ...hubs]);
  const volume = new Map<string, number>();
  for (const e of graph.edges) {
    if (e.source === e.target) continue;
    if (centers.has(e.source)) volume.set(e.target, (volume.get(e.target) ?? 0) + e.total_amount);
    if (centers.has(e.target)) volume.set(e.source, (volume.get(e.source) ?? 0) + e.total_amount);
  }
  const ranked = [...graph.nodes].sort((a, b) => (volume.get(b.id) ?? 0) - (volume.get(a.id) ?? 0));
  const visible = new Set([...centers, ...ranked.slice(0, limit).map((n) => n.id)]);
  for (const id of keep) if (id) visible.add(id);
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => visible.has(n.id)),
    edges: graph.edges.filter((e) => visible.has(e.source) && visible.has(e.target)),
  };
}

/** Time order, with each state after the state it spends when both share a block time. */
export function orderSteps(steps: CovenantStep[]): CovenantStep[] {
  const pending = new Map([...steps].sort((a, b) => a.block_time - b.block_time).map((s) => [s.tx_id, s]));
  const ordered: CovenantStep[] = [];
  for (const start of [...pending.values()]) {
    const stack = [start];
    while (stack.length) {
      const step = stack[stack.length - 1];
      const parent = step.inputs.map((i) => pending.get(i.tx_id)).find((s) => s && !stack.includes(s));
      if (parent) { stack.push(parent); continue; }
      stack.pop();
      if (pending.delete(step.tx_id)) ordered.push(step);
    }
  }
  return ordered;
}
