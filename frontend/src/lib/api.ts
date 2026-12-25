// ABOUTME: API client for the forensics backend.
// ABOUTME: Fetches address info, graph data, and prices via the Next.js proxy.

export interface GraphNode {
  id: string;
  label: string;
  name: string | null;
  addr_type: "p2pk" | "p2sh" | "covenant";
  balance: number | null;
  tx_count: number;
  is_center: boolean;
  patterns: string[];
}

export interface GraphEdge {
  id: string;
  estimated?: boolean; // the total includes amounts split between several payers
  source: string;
  target: string;
  total_amount: number;
  tx_count: number;
  tx_ids: string[];
  is_change: boolean;
  first_seen: number;
  last_seen: number;
  tx_types: Record<string, number>; // {"kas": 3, "krc20:transfer": 2}
}

export interface TxFlow {
  source: string; // address or "covenant:<id>"
  target: string;
  amount: number;
  estimated?: boolean; // several payers and payees: the chain does not say who paid whom
}

export type CovenantEvent = "genesis" | "transition" | "close";

export interface CovenantAction {
  covenant_id: string;
  name: string | null;
  action: CovenantEvent;
  amount_in: number;
  amount_out: number;
}

export interface CovenantSummary {
  covenant_id: string;
  name: string | null;
  tx_count: number;
  first_seen: number;
  last_seen: number;
  last_tx_id: string;
  last_amount: number;
  actions: Partial<Record<CovenantEvent, number>>;
}

export interface CovenantStateRef { tx_id: string; index: number; address: string; amount: number }

export interface CovenantStep {
  tx_id: string;
  block_time: number;
  action: CovenantEvent;
  amount_in: number;
  amount_out: number;
  inputs: CovenantStateRef[];
  outputs: CovenantStateRef[];
  flows: TxFlow[];
  other_covenants: string[];
  id_verified: boolean | null;
}

export interface CovenantLineage {
  covenant_id: string;
  name: string | null;
  steps: CovenantStep[];
  older: string[];
  unspent: string[];
  unresolved: string[];
  missing?: string[];
}

export interface CenterDelta { tx_id: string; block_time: number; net: number }

export interface TransactionCovenants {
  tx_id: string;
  block_time: number;
  covenants: CovenantAction[];
}

export interface TxSummary {
  tx_id: string;
  block_time: number;
  inputs: string[];
  outputs: string[];
  amounts: number[];
  tx_type: string; // "kas", "krc20:mint", "covenant:transition", "kns:create", etc.
  net: number; // balance change of the center address
  flows: TxFlow[];
  covenants: CovenantAction[];
}

export interface AddressGraph {
  center: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  transactions: TxSummary[];
  tx_total: number;
  tx_loaded: number;
  krc20_tokens: string[];
  covenants: CovenantSummary[];
  center_deltas: CenterDelta[];
  cursor?: number; // offset of the next older page
  legacy?: boolean; // saved before payment flows existed; only its network can be shown
}

export interface AddressInfo {
  address: string;
  balance: number;
  tx_count: number;
}

export interface TokenHolding {
  tick: string;
  balance: string;
  decimals: number;
}

export interface DomainHolding {
  name: string;
  status: string;
}

export interface AddressDetails {
  address: string;
  balance: number;
  tx_count: number | null;
  first_tx_time: number | null;
  last_tx_time: number | null;
  primary_domain: string | null;
  domains: DomainHolding[];
  domains_incomplete?: boolean;
  tokens: TokenHolding[];
  tokens_incomplete?: boolean;
}

export interface PricePoint {
  timestamp: number;
  price_usd: number;
}

const SOMPI_PER_KAS = 100_000_000;

export const EXPLORER_BASE_URL = "https://kaspa.stream";

export function sompiToKas(sompi: number): string {
  const kas = sompi / SOMPI_PER_KAS;
  if (kas >= 1_000_000) return `${(kas / 1_000_000).toFixed(2)}M`;
  if (kas >= 1_000) return `${(kas / 1_000).toFixed(2)}K`;
  return kas > 0 && kas < 0.01 ? "<0.01" : kas.toFixed(2);
}

export function sompiToKasNum(sompi: number): number {
  return sompi / SOMPI_PER_KAS;
}

export async function fetchAddressGraph(
  address: string,
  txLimit?: number,
  txOffset?: number
): Promise<AddressGraph> {
  const params = new URLSearchParams();
  if (txLimit) params.set("tx_limit", String(txLimit));
  if (txOffset) params.set("tx_offset", String(txOffset));
  const qs = params.toString() ? `?${params}` : "";
  const resp = await fetch(`/api/address/${address}/graph${qs}`);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: resp.statusText }));
    throw new Error(err.detail || "Failed to fetch graph");
  }
  return resp.json();
}

export interface UnspentPayment { tx_id: string; time: number; amount: number }

/** Payments still held by the address, from our own node. Empty when the node is not available. */
export async function fetchUnspent(address: string): Promise<UnspentPayment[]> {
  const resp = await fetch(`/api/address/${address}/unspent`);
  return resp.ok ? resp.json() : [];
}

export async function resolveDomain(
  domain: string
): Promise<{ address: string; domain: string }> {
  const resp = await fetch(`/api/resolve/${domain}`);
  if (!resp.ok) {
    const err = await resp.json().catch(() => null);
    if (resp.status === 404 && err?.detail === `Domain ${domain.toLowerCase()} not found`) {
      throw new Error(err.detail);
    }
    if (resp.status !== 404 && typeof err?.detail === "string" && err.detail) {
      throw new Error(err.detail);
    }
    throw new Error("The .kas name lookup is not available. Try again, or enter a Kaspa address.");
  }
  return resp.json();
}

export function isKnsDomain(input: string): boolean {
  return /^[a-z0-9\-]+\.kas$/i.test(input);
}

export async function fetchAddressInfo(
  address: string
): Promise<AddressInfo> {
  const resp = await fetch(`/api/address/${address}/info`);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: resp.statusText }));
    throw new Error(err.detail || "Failed to fetch address info");
  }
  return resp.json();
}

export async function fetchAddressDetails(
  address: string
): Promise<AddressDetails> {
  const resp = await fetch(`/api/address/${address}/details`);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: resp.statusText }));
    throw new Error(err.detail || "Failed to fetch address details");
  }
  return resp.json();
}

export async function fetchPriceRange(
  fromTs: number,
  toTs: number
): Promise<PricePoint[]> {
  const resp = await fetch(`/api/price/range?from_ts=${fromTs}&to_ts=${toTs}`);
  if (!resp.ok) return [];
  return resp.json();
}

export async function fetchCurrentPrice(): Promise<number | null> {
  const resp = await fetch("/api/price/current");
  if (!resp.ok) return null;
  const data = await resp.json();
  return data.price_usd ?? null;
}

async function getJson<T>(path: string, fallback: string): Promise<T> {
  const resp = await fetch(path);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: fallback }));
    throw new Error(typeof err.detail === "string" ? err.detail : fallback);
  }
  return resp.json();
}

export function fetchTransactionCovenants(txId: string): Promise<TransactionCovenants> {
  return getJson(`/api/transaction/${txId}/covenants`, "Could not load this transaction");
}

export function fetchLineage(
  covenantId: string, from: string[], direction: "older" | "newer"
): Promise<CovenantLineage> {
  const params = new URLSearchParams({ direction });
  from.slice(0, 20).forEach((id) => params.append(direction === "older" ? "tx_id" : "state", id));
  return getJson(`/api/covenant/${covenantId}/lineage?${params}`, "Could not trace this covenant");
}

const PRICE_REACH = 2 * 86_400_000;

/** Price at a moment, or null when the price history does not reach it. */
export function interpolatePrice(
  prices: PricePoint[],
  timestamp: number
): number | null {
  if (prices.length === 0) return null;
  const first = prices[0];
  const last = prices[prices.length - 1];
  if (timestamp < first.timestamp - PRICE_REACH || timestamp > last.timestamp + PRICE_REACH) return null;
  if (timestamp <= first.timestamp) return first.price_usd;
  if (timestamp >= last.timestamp) return last.price_usd;
  for (let i = 1; i < prices.length; i++) {
    if (prices[i].timestamp >= timestamp) {
      const prev = prices[i - 1];
      const next = prices[i];
      const ratio = (timestamp - prev.timestamp) / (next.timestamp - prev.timestamp);
      return prev.price_usd + ratio * (next.price_usd - prev.price_usd);
    }
  }
  return null;
}
