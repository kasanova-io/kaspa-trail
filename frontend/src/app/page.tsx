// ABOUTME: Main page: one timeline that drives the parties, transactions, network and covenant views.
// ABOUTME: Holds the loaded graph, the shared time range and filters, and saved cases.

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AddressSearch, { TX_ID_RE } from "@/components/AddressSearch";
import Counterparties from "@/components/Counterparties";
import CovenantView, { type CovenantEntry } from "@/components/CovenantView";
import GraphControls, { type LayoutType, type ToolMode } from "@/components/GraphControls";
import GraphView, { type GraphViewHandle } from "@/components/GraphView";
import Icon from "@/components/Icon";
import InfoPanel, { Holdings, type Selection } from "@/components/InfoPanel";
import Menu from "@/components/Menu";
import SampleGel from "@/components/SampleGel";
import Timeline from "@/components/Timeline";
import TxList, { hiddenText } from "@/components/TxList";
import {
  balanceHistory, COVENANT_PREFIX, edgesFromTransactions, involves, largestParties, listCounterparties,
  matchesTx, mergeGraphs, nextOffset, networkOf, paymentsOf, shortId, summarizeCovenants, type TimeRange,
} from "@/lib/analysis";
import {
  fetchAddressDetails, fetchAddressGraph, fetchCurrentPrice, fetchPriceRange, fetchTransactionCovenants, fetchUnspent, isKnsDomain,
  resolveDomain, sompiToKasNum,
  type AddressDetails, type AddressGraph, type GraphEdge, type GraphNode, type PricePoint, type TxSummary, type UnspentPayment,
} from "@/lib/api";
import { createCase, deleteCase, getLabels, listCases, normalizeGraph, saveCase, type SavedCase } from "@/lib/caseStore";
import { formatDate, formatDateTime, formatKas, formatUsd, PROTOCOLS } from "@/lib/format";
import { computeForwardTaint, findShortestPath } from "@/lib/graphAnalysis";

type Tab = "parties" | "transactions" | "network" | "covenants";

const FIRST_PAGE = 100;
const NEXT_PAGE = 500;
const NETWORK_LIMIT = 60;
const DAY = 86_400_000;
const PLAY_MS = 9000;
const EXAMPLE = {
  name: "Kaspa Dollar donations",
  address: "kaspa:qpy0rvs9mkfa66vnhre4dwsc4c0nu8jhvk0jlfzvq7x8pejjezpujpyrwecl6",
};

function readHash(): string {
  let hash = "";
  try { hash = decodeURIComponent(window.location.hash.slice(1)); } catch { /* not a valid link */ }
  return hash.startsWith("kaspa:") || isKnsDomain(hash) || TX_ID_RE.test(hash) ? hash : "";
}

function message(err: unknown, fallback: string): string {
  // A TypeError is a failed connection, and its text ("Failed to fetch") does not help the user.
  return err instanceof Error && !(err instanceof TypeError) ? err.message : fallback;
}

export default function Home() {
  const graphRef = useRef<GraphViewHandle>(null);
  const requestRef = useRef(0);

  const [query, setQuery] = useState("");
  const [graph, setGraph] = useState<AddressGraph | null>(null);
  const [details, setDetails] = useState<AddressDetails | null>(null);
  const [detailsFailed, setDetailsFailed] = useState(false);
  /** Balance stored with a saved case. Undefined for a live address. */
  const [caseBalance, setCaseBalance] = useState<number | null | undefined>(undefined);
  const [traced, setTraced] = useState<{ txId: string; time: number; covenants: CovenantEntry[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [unspent, setUnspent] = useState<UnspentPayment[]>([]);
  const [expanding, setExpanding] = useState(false);
  const [expandError, setExpandError] = useState<{ id: string; text: string } | null>(null);
  const [openedCase, setOpenedCase] = useState<{ name: string; saved: number } | null>(null);
  const [error, setError] = useState("");
  const [prices, setPrices] = useState<PricePoint[]>([]);
  const [currentPrice, setCurrentPrice] = useState<number | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [cases, setCases] = useState<SavedCase[]>([]);

  const [tab, setTab] = useState<Tab>("parties");
  const [range, setRange] = useState<TimeRange | null>(null);
  const [playing, setPlaying] = useState(false);
  const [protocol, setProtocol] = useState("all");
  const [party, setParty] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [covenant, setCovenant] = useState<string | null>(null);
  const [covenantSeed, setCovenantSeed] = useState<string | null>(null);

  const [layout, setLayout] = useState<LayoutType>("force");
  const [toolMode, setToolMode] = useState<ToolMode>("select");
  const [pathSource, setPathSource] = useState<string | null>(null);
  const [toolResult, setToolResult] = useState("");
  const [nodeSearch, setNodeSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [added, setAdded] = useState<string[]>([]);

  useEffect(() => {
    setLabels(getLabels());
    setCases(listCases());
    fetchCurrentPrice().then(setCurrentPrice).catch(() => {});
  }, []);

  const resetView = useCallback(() => {
    setTab("parties");
    setRange(null);
    setPlaying(false);
    setProtocol("all");
    setParty(null);
    setSelection(null);
    setCovenant(null);
    setCovenantSeed(null);
    setToolMode("select");
    setPathSource(null);
    setToolResult("");
    setNodeSearch("");
    setShowAll(false);
    setAdded([]);
  }, []);

  const load = useCallback(async (input: string) => {
    const request = ++requestRef.current;
    const current = () => requestRef.current === request;
    setQuery(input);
    setLoading(true);
    setError("");
    setGraph(null);
    setDetails(null);
    setDetailsFailed(false);
    setTraced(null);
    setCaseBalance(undefined);
    setOpenedCase(null);
    setUnspent([]);
    resetView();
    try {
      if (TX_ID_RE.test(input)) {
        const found = await fetchTransactionCovenants(input);
        if (!current()) return;
        if (found.covenants.length === 0) throw new Error("This transaction does not use a covenant. Enter an address to see its payments.");
        setTraced({
          txId: input, time: found.block_time,
          covenants: found.covenants.map((c) => ({ covenant_id: c.covenant_id, name: c.name, seedTx: input })),
        });
        return;
      }
      const address = isKnsDomain(input) ? (await resolveDomain(input)).address : input;
      // Both start together, so the balance and the transactions are from the same moment.
      fetchAddressDetails(address).then((d) => { if (current()) setDetails(d); }).catch(() => { if (current()) setDetailsFailed(true); });
      const data = await fetchAddressGraph(address, FIRST_PAGE);
      if (!current()) return;
      setGraph(data);
      if (data.tx_total > data.tx_loaded) fetchUnspent(address).then((u) => { if (current()) setUnspent(u); }).catch(() => {});
    } catch (err) {
      if (current()) setError(message(err, "The lookup failed. Try again."));
    } finally {
      if (current()) setLoading(false);
    }
  }, [resetView]);

  const retryDetails = () => {
    if (!graph) return;
    const request = requestRef.current;
    setDetailsFailed(false);
    fetchAddressDetails(graph.center)
      .then((d) => { if (requestRef.current === request) setDetails(d); })
      .catch(() => { if (requestRef.current === request) setDetailsFailed(true); });
  };

  const open = useCallback((input: string) => {
    window.history.pushState(null, "", `#${input}`);
    window.scrollTo(0, 0);
    load(input);
  }, [load]);

  const goHome = useCallback(() => {
    requestRef.current += 1;
    setQuery("");
    setGraph(null);
    setTraced(null);
    setLoading(false);
    setError("");
  }, []);

  useEffect(() => {
    const follow = () => { const input = readHash(); if (input) load(input); else goHome(); };
    if (readHash()) follow();
    window.addEventListener("popstate", follow);
    return () => window.removeEventListener("popstate", follow);
  }, [load, goHome]);

  const loadMore = useCallback(async () => {
    if (!graph || loadingMore) return;
    const request = requestRef.current;
    setLoadingMore(true);
    setError("");
    try {
      const page = (g: AddressGraph) => fetchAddressGraph(g.center, NEXT_PAGE, nextOffset(g));
      const next = await page(graph);
      // More payments arrived than one page holds, so this page had no older ones.
      const newOnly = mergeGraphs(graph, next).tx_loaded === graph.tx_loaded;
      const further = newOnly ? await page(mergeGraphs(graph, next)) : null;
      if (requestRef.current === request) {
        setGraph((g) => (g ? [next, further].reduce<AddressGraph>((all, p) => (p ? mergeGraphs(all, p) : all), g) : g));
      }
    } catch (err) {
      if (requestRef.current === request) setError(message(err, "Could not load more transactions."));
    } finally {
      setLoadingMore(false);
    }
  }, [graph, loadingMore]);

  const expand = useCallback(async (address: string) => {
    const request = requestRef.current;
    setExpanding(true);
    setExpandError(null);
    try {
      const other = await fetchAddressGraph(address, FIRST_PAGE);
      if (requestRef.current !== request) return;
      setGraph((g) => (g ? mergeGraphs(g, other) : g));
      setAdded((ids) => [...ids, address]);
      setTab("network");
    } catch (err) {
      if (requestRef.current === request) setExpandError({ id: address, text: message(err, "Could not load this address.") });
    } finally {
      setExpanding(false);
    }
  }, []);

  // --- Shared data for every view ---

  // Transactions that came with an added address belong to the network only.
  const own = useMemo(() => {
    if (!graph) return [];
    const loaded = new Set(graph.center_deltas.map((d) => d.tx_id));
    return graph.transactions.filter((t) => loaded.has(t.tx_id) && (t.net !== 0 || involves(t, graph.center)));
  }, [graph]);
  const hidden = useMemo(() => {
    const listed = new Set(own.map((t) => t.tx_id));
    return graph?.center_deltas.filter((d) => d.net !== 0 && !listed.has(d.tx_id)).length ?? 0;
  }, [graph, own]);
  const loadedFrom = own.length ? own[own.length - 1].block_time : 0;
  // Our node lists the amounts that the address still holds, so they can be drawn before their payers are loaded.
  // They are drawn only when every missing transaction has one. Otherwise the address spent something, and
  // its change would look like a payment.
  const earlier = useMemo<TxSummary[]>(() => {
    if (!graph || !own.length) return [];
    const loaded = new Set(graph.center_deltas.map((d) => d.tx_id));
    const rest = unspent.filter((u) => !loaded.has(u.tx_id) && u.time < own[0].block_time);
    if (rest.length < graph.tx_total - graph.tx_loaded) return [];
    return rest.map((u) => ({
      tx_id: u.tx_id, block_time: u.time, net: u.amount, tx_type: "unknown", inputs: [], outputs: [], amounts: [], flows: [], covenants: [],
    }));
  }, [graph, own, unspent]);
  const drawn = useMemo(() => [...own, ...earlier], [own, earlier]);
  const earlierIds = useMemo(() => new Set(earlier.map((t) => t.tx_id)), [earlier]);
  const domain = useMemo<TimeRange | null>(() => {
    if (!own.length || !graph) return null;
    const complete = graph.tx_loaded >= graph.tx_total;
    const end = own[0].block_time;
    // Older history that is not loaded gets a narrow strip, so the loaded payments keep the space.
    const start = complete ? loadedFrom : earlier.length ? Math.min(loadedFrom, earlier[earlier.length - 1].block_time) : loadedFrom - Math.max((end - loadedFrom) * 0.03, 60_000);
    const pad = Math.max((end - start) * 0.015, 60_000);
    return [start - pad, end + pad];
  }, [own, graph, loadedFrom, earlier]);

  const priceKey = own.length ? `${Math.max(loadedFrom - DAY, own[0].block_time - 364 * DAY)}-${own[0].block_time}` : "";
  useEffect(() => {
    if (!priceKey) { setPrices([]); return; }
    let cancelled = false;
    const [from, to] = priceKey.split("-").map(Number);
    fetchPriceRange(from, Math.max(to, from + 1))
      .then((p) => { if (!cancelled) setPrices(p); })
      .catch(() => { if (!cancelled) setPrices([]); });
    return () => { cancelled = true; };
  }, [priceKey]);

  // The history is counted back from the balance, so both must be from the same moment.
  const latestBalance = caseBalance !== undefined ? caseBalance
    : graph && details && details.tx_count === graph.tx_total ? details.balance : null;
  const balances = useMemo(() => {
    if (!graph || latestBalance === null) return [];
    const points = balanceHistory(graph.center_deltas, latestBalance);
    return graph.tx_loaded >= graph.tx_total && points.length > 0 && points[0].balance !== 0 ? [] : points;
  }, [graph, latestBalance]);
  const balanceNote = balances.length || (caseBalance === undefined && !details) ? ""
    : "Not shown: this balance could not be matched to the loaded transactions.";

  const inRange = useCallback(
    (tx: TxSummary) => !range || (tx.block_time >= range[0] && tx.block_time <= range[1]), [range]
  );
  const isActive = useCallback(
    (tx: TxSummary) => inRange(tx) && matchesTx(tx, protocol) && (!party || involves(tx, party)),
    [inRange, protocol, party]
  );
  const visible = useMemo(() => own.filter(isActive), [own, isActive]);
  const parties = useMemo(
    () => (graph ? listCounterparties(own.filter((t) => inRange(t) && matchesTx(t, protocol)), graph.center) : []),
    [graph, own, inRange, protocol]
  );
  const totals = useMemo(() => {
    let received = 0;
    let sent = 0;
    for (const t of visible) {
      if (party && graph) {
        for (const f of paymentsOf(t, graph.center, party)) if (f.target === graph.center) received += f.amount; else sent += f.amount;
      } else if (t.net > 0) received += t.net; else sent -= t.net;
    }
    return { received, sent };
  }, [visible, party, graph]);

  const nodes = useMemo(() => new Map(graph?.nodes.map((n) => [n.id, n]) ?? []), [graph]);
  const nameOf = useCallback((id: string) => labels[id] || nodes.get(id)?.name || null, [labels, nodes]);

  const protocols = useMemo(() => {
    const families = new Set(own.map((t) => t.tx_type.split(":")[0]));
    return Object.keys(PROTOCOLS).filter((p) => families.has(p));
  }, [own]);
  const tokens = useMemo(() => {
    const family = protocol.split(":")[0];
    if (family === "covenant") return [...new Set(own.flatMap((t) => t.covenants.map((c) => c.name)).filter((n) => n !== null))].sort();
    if (family !== "krc20") return [];
    return [...new Set(own.filter((t) => matchesTx(t, family)).map((t) => t.tx_type.split(":")[2]).filter(Boolean))].sort();
  }, [own, protocol]);

  // Playback only dims the network. Any other filter rebuilds it, so amounts, paths and tracing match the selection.
  const networkRange = playing ? null : range;
  const selectedNetwork = useMemo(() => {
    if (!graph || graph.legacy) return graph;
    return networkOf(graph, graph.transactions.filter((t) =>
      (!networkRange || (t.block_time >= networkRange[0] && t.block_time <= networkRange[1]))
      && matchesTx(t, protocol) && (!party || involves(t, party))));
  }, [graph, networkRange, protocol, party]);
  const network = useMemo(
    () => selectedNetwork && largestParties(selectedNetwork, showAll ? Infinity : NETWORK_LIMIT, added, [party]),
    [selectedNetwork, showAll, added, party]
  );
  const playedEdges = useMemo(
    () => (playing && tab === "network" && graph ? new Set(edgesFromTransactions(graph.transactions.filter(isActive)).map((e) => e.id)) : null),
    [playing, tab, graph, isActive]
  );

  // --- Playback moves the end of the time range ---

  useEffect(() => {
    if (!playing || !domain) return;
    const start = earlier.length ? domain[0] : Math.max(domain[0], loadedFrom);
    const span = domain[1] - start;
    const began = performance.now();
    let frame = requestAnimationFrame(function step(now) {
      const progress = Math.max(0, Math.min(1, (now - began) / PLAY_MS));
      if (progress >= 1) { setRange(null); setPlaying(false); return; }
      setRange([start, start + span * progress]);
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [playing, domain, loadedFrom, earlier]);

  useEffect(() => {
    if (tab !== "network") return;
    if (nodeSearch) graphRef.current?.highlightSearch(nodeSearch);
    else graphRef.current?.clearHighlights();
  }, [nodeSearch, tab, network]);

  // A filter can remove the selected flow or transaction, and it changes the totals of a flow.
  const shownSelection = useMemo<Selection | null>(() => {
    if (!selection || playing) return selection;
    if (selection.kind === "tx") return visible.some((t) => t.tx_id === selection.tx.tx_id) ? selection : null;
    if (selection.kind === "edge") {
      const edge = network?.edges.find((e) => e.id === selection.edge.id);
      return edge ? { kind: "edge", edge } : null;
    }
    return selection;
  }, [selection, playing, visible, network]);

  useEffect(() => { setToolResult(""); setPathSource(null); }, [network]);

  // --- Selection ---

  const selectParty = useCallback((id: string) => {
    if (id === graph?.center) return;
    const node: GraphNode = nodes.get(id) ?? {
      id, label: shortId(id), name: null, balance: null, tx_count: 0, is_center: false, patterns: [],
      addr_type: id.startsWith(COVENANT_PREFIX) ? "covenant" : "p2pk",
    };
    setParty(id);
    setSelection({ kind: "party", node });
  }, [nodes, graph]);

  const toggleParty = useCallback((id: string) => {
    if (party === id) { setParty(null); setSelection(null); } else selectParty(id);
  }, [party, selectParty]);

  const selectTx = useCallback((txId: string) => {
    const tx = own.find((t) => t.tx_id === txId);
    if (tx) setSelection({ kind: "tx", tx });
  }, [own]);

  const openCovenant = useCallback((id: string, txId?: string) => {
    setCovenant(id);
    // Without a transaction, start at the last one in the network, which a filter can hide from the list.
    setCovenantSeed(txId ?? [graph?.transactions.filter(isActive), graph?.transactions]
      .map((txs) => summarizeCovenants(txs ?? []).find((c) => c.covenant_id === id)?.last_tx_id).find(Boolean) ?? null);
    setTab("covenants");
    setSelection(null);
  }, [graph, isActive]);

  const handleNode = useCallback((node: GraphNode | null) => {
    if (!node || !graph) { setSelection(null); return; }
    if (toolMode === "path") {
      if (!pathSource) {
        setPathSource(node.id);
        return;
      }
      const path = findShortestPath(network?.edges ?? graph.edges, pathSource, node.id);
      if (path) graphRef.current?.highlightPath(path.nodeIds, path.edgeIds);
      setToolResult(path ? `Connected in ${path.edgeIds.length} ${path.edgeIds.length === 1 ? "step" : "steps"}. This does not show that money went from start to end: directions and dates are not checked.` : "No path connects these two parties in the network shown.");
      setPathSource(null);
      return;
    }
    if (toolMode === "taint") {
      const taint = computeForwardTaint(network?.edges ?? graph.edges, node.id);
      graphRef.current?.applyTaint(taint);
      const reached = Object.keys(taint).length - 1;
      setToolResult(`Followed payments from ${nameOf(node.id) ?? shortId(node.id)} to ${reached} ${reached === 1 ? "party" : "parties"} in the network shown. This does not show that the same money moved on: dates are not checked.`);
    }
    setSelection({ kind: "party", node });
  }, [graph, network, toolMode, pathSource, nameOf]);

  const handleEdge = useCallback((edge: GraphEdge | null) => {
    if (edge) setSelection({ kind: "edge", edge });
  }, []);

  const changeTool = useCallback((mode: ToolMode) => {
    setToolMode(mode);
    setPathSource(null);
    setToolResult("");
    graphRef.current?.clearHighlights();
  }, []);

  const toolHint = toolMode === "path"
    ? pathSource ? `Select the end point. Start: ${nameOf(pathSource) ?? shortId(pathSource)}.` : toolResult || "Select the start point."
    : toolMode === "taint" ? toolResult || "Select a party to follow its payments." : "";

  // --- Export and cases ---

  const exportFile = (kind: "json" | "csv") => {
    if (!graph) return;
    if (kind === "json") {
      download(new Blob([JSON.stringify(graph, null, 2)], { type: "application/json" }), "kaspa-forensics.json");
      return;
    }
    const rows = ["tx_id,time,type,source,target,amount_kas,estimated"];
    for (const t of visible) {
      const payments = paymentsOf(t, graph.center, party);
      const start = [t.tx_id, new Date(t.block_time).toISOString(), t.tx_type];
      for (const f of payments) rows.push([...start, f.source, f.target, sompiToKasNum(f.amount), !!f.estimated].join(","));
      if (t.net > 0 && !paymentsOf(t, graph.center, null).length) rows.push([...start, "unknown", graph.center, sompiToKasNum(t.net), false].join(","));
    }
    download(new Blob([rows.join("\n")], { type: "text/csv" }), "kaspa-forensics.csv");
  };

  const openCase = (c: SavedCase) => {
    const saved = normalizeGraph(c.graph);
    requestRef.current += 1;
    window.history.pushState(null, "", `#${c.center}`);
    setQuery(c.center);
    setTraced(null);
    setDetails(null);
    setDetailsFailed(false);
    setError("");
    setLoading(false);
    resetView();
    setGraph(saved);
    setCaseBalance(c.balance ?? null);
    setOpenedCase({ name: c.name, saved: c.created });
    setUnspent([]);
    const request = requestRef.current;
    fetchAddressDetails(c.center).then((d) => { if (requestRef.current === request) setDetails(d); }).catch(() => { if (requestRef.current === request) setDetailsFailed(true); });
  };

  const removeCase = (id: string) => { deleteCase(id); setCases(listCases()); };

  const active = graph || traced || loading;
  const outdatedCase = !!graph?.legacy;
  const view: Tab = outdatedCase ? "network" : tab;
  const shownCovenants = summarizeCovenants(visible);
  const filtered = range !== null || protocol !== "all" || party !== null;
  if (covenant && graph && (!filtered || covenantSeed) && !shownCovenants.some((c) => c.covenant_id === covenant)) {
    // Opened from the network of an added address.
    shownCovenants.push(...summarizeCovenants(graph.transactions).filter((c) => c.covenant_id === covenant));
  }
  const covenantEntries: CovenantEntry[] = traced?.covenants ?? shownCovenants.map((c) => ({
    covenant_id: c.covenant_id, name: c.name, txCount: c.tx_count, lastAmount: c.last_amount,
    ...(covenantSeed && c.covenant_id === covenant ? { seedTx: covenantSeed, pinned: true } : { seedTx: c.last_tx_id }),
  }));
  const partialRange = !!graph && range !== null && graph.tx_loaded < graph.tx_total && range[0] < loadedFrom;
  const notLoaded = partialRange && range[1] < loadedFrom ? "This period is not loaded yet. Load older transactions to see it." : null;
  const remaining = graph ? Math.max(0, graph.tx_total - graph.tx_loaded) : 0;

  return (
    <>
      <header className="topbar">
        <a href="#" className="wordmark" onClick={(e) => { e.preventDefault(); window.history.pushState(null, "", window.location.pathname); goHome(); }}>
          Kaspa Forensics
        </a>
        {active && <AddressSearch key={query} onSearch={open} loading={loading} initialInput={query} />}
        <nav>
          {graph && <CaseMenu graph={graph} balance={balances.length ? latestBalance : null} cases={cases} onSaved={() => setCases(listCases())} onOpen={openCase} onDelete={removeCase} />}
          {graph && (
            <Menu label="Export">
              {!graph.legacy && <button onClick={() => exportFile("csv")}>Selected payments, CSV</button>}
              <button onClick={() => exportFile("json")}>Loaded transactions and network, JSON</button>
            </Menu>
          )}
          <a className="link source" href="https://github.com/kasanova-io/kaspa-trail" target="_blank" rel="noopener noreferrer">Source</a>
        </nav>
      </header>

      {!active && (
        <main className="home">
          <div className="home-search">
            <h1>Trace a Kaspa address</h1>
            <AddressSearch key={query} large onSearch={open} loading={loading} initialInput={query} lookupError={error} onEdit={() => setError("")} />
          </div>
          <SampleGel name={EXAMPLE.name} onOpen={() => open(EXAMPLE.address)} />
          <p className="home-example">
            Higher bands are larger payments. Split bands moved a covenant. These are the <button className="link" onClick={() => open(EXAMPLE.address)}>{EXAMPLE.name}</button> until December 24, 2026.
          </p>
          {cases.length > 0 && (
            <section>
              <h2>Saved cases</h2>
              <ul className="case-list">
                {cases.map((c) => (
                  <li key={c.id}>
                    <button className="link" onClick={() => openCase(c)}>{c.name}</button>
                    <span className="hash muted">{shortId(c.center)}</span>
                    <span className="muted">{formatDate(c.updated)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <footer>Made by <a className="link" href="https://kasanova.app" target="_blank" rel="noopener noreferrer">Kasanova</a></footer>
        </main>
      )}

      {loading && (
        <main className="workspace" aria-busy="true">
          <p role="status" className="muted">Loading {query.length > 40 ? shortId(query) : query}…</p>
          <div className="skeleton skeleton-timeline" />
          <div className="skeleton skeleton-table" />
        </main>
      )}

      {traced && (
        <main className="workspace">
          <section className="subject">
            <div>
              <h1>Covenant transaction</h1>
              <p className="muted"><span className="hash full">{traced.txId}</span>, {formatDateTime(traced.time)}</p>
            </div>
          </section>
          <CovenantView covenants={traced.covenants} selected={covenant} onSelect={setCovenant} nameOf={nameOf} onOpenAddress={open} />
        </main>
      )}

      {graph && !loading && (
        <main className="workspace">
          <section className="subject">
            <div>
              <h1>{nameOf(graph.center) ?? details?.primary_domain ?? (graph.center === EXAMPLE.address ? EXAMPLE.name : "Address")}</h1>
              <p className="address-line"><span className="hash full">{graph.center}</span><CopyButton value={graph.center} /></p>
            </div>
            <dl className="facts">
              <div>
                <dt>Balance now</dt>
                <dd>{details ? <>{formatKas(details.balance)} KAS{currentPrice ? <small>{formatUsd(sompiToKasNum(details.balance) * currentPrice)}</small> : null}</> : detailsFailed ? "Unavailable" : "…"}</dd>
              </div>
              {!outdatedCase && <div><dt>{filtered ? "Received, selected" : "Received, loaded"}</dt><dd className={totals.received ? "text-in" : ""}>{notLoaded ? "Not loaded" : formatKas(totals.received)}</dd></div>}
              {!outdatedCase && <div><dt>{party ? "Sent, selected" : filtered ? "Sent with fees, selected" : "Sent with fees, loaded"}</dt><dd className={totals.sent ? "text-out" : ""}>{notLoaded ? "Not loaded" : formatKas(totals.sent)}</dd></div>}
              {details?.first_tx_time && <div><dt>First seen</dt><dd>{formatDate(details.first_tx_time)}</dd></div>}
            </dl>
            {!(details && (details.domains.length > 0 || details.tokens.length > 0 || details.domains_incomplete || details.tokens_incomplete)) ? (
              <p className="holdings-menu muted">
                {details ? "No KRC20 tokens or .kas names" : detailsFailed ? <>Balance and holdings could not be loaded. <button className="link" onClick={retryDetails}>Try again</button></> : "Loading holdings…"}
              </p>
            ) : (
              <Menu quiet className="holdings-menu" label={[
                details.tokens.length && `${details.tokens.length} KRC20 ${details.tokens.length === 1 ? "token" : "tokens"}`,
                details.domains.length && `${details.domains.length} .kas ${details.domains.length === 1 ? "name" : "names"}`,
              ].filter(Boolean).join(", ") || "Holdings"}>
                <Holdings details={details} />
              </Menu>
            )}
          </section>

          {error && <p role="alert" className="alert banner">{error}</p>}
          {openedCase && !outdatedCase && (
            <p role="status" className="alert banner">
              Saved case “{openedCase.name}” from {formatDateTime(openedCase.saved)}. Its transactions are from that time. <button className="link" onClick={() => open(graph.center)}>Load the address again</button> to see newer ones.
            </p>
          )}
          {outdatedCase && (
            <p role="status" className="alert banner">
              This case was saved by an older version. Its network is below. For the timeline and payments, <button className="link" onClick={() => open(graph.center)}>load the address again</button>.
            </p>
          )}

          {graph.tx_total > 0 && !outdatedCase && (
            <section className="panel" aria-label="Timeline">
              <div className="panel-bar">
                {domain && <><button className="button" onClick={() => { if (playing) { setPlaying(false); } else { setPlaying(true); } }}>
                  <Icon name={playing ? "pause" : "play"} size={13} />{playing ? "Pause" : "Play"}
                </button>
                <div className="segments" role="group" aria-label="Time range">
                  {([[remaining > 0 ? "All loaded" : "All", 0], ["30 days", 30], ["7 days", 7], ["24 hours", 1]] as const).map(([label, days]) => (
                    <button key={label} aria-pressed={days ? range !== null && own.length > 0 && range[1] === own[0].block_time && range[0] === own[0].block_time - days * DAY : range === null}
                      disabled={days > 0 && remaining > 0 && own.length > 0 && own[0].block_time - days * DAY < loadedFrom}
                      title={days > 0 && remaining > 0 && own.length > 0 && own[0].block_time - days * DAY < loadedFrom ? "Load older transactions to use this period" : undefined}
                      onClick={() => { setPlaying(false); if (!days) setRange(null); else if (own.length) setRange([own[0].block_time - days * DAY, own[0].block_time]); }}>{label}</button>
                  ))}
                </div>
                </>}
                <p className={`muted range-text ${range || earlier.length ? "is-set" : ""}`}>{range ? `${formatDateTime(range[0])} to ${formatDateTime(range[1])}${partialRange ? `. Totals and lists start at ${formatDateTime(loadedFrom)}.` : ""}` : earlier.length ? `Bands before ${formatDateTime(loadedFrom)} are amounts still held. Load older transactions to see who paid.` : domain ? "Drag on the balance to select a period." : ""}</p>
                <p className="loaded">
                  {graph.tx_loaded.toLocaleString("en-US")} of {graph.tx_total.toLocaleString("en-US")} transactions loaded{remaining > 0 && own.length > 0 && `, back to ${formatDateTime(loadedFrom)}`}
                  {remaining > 0 && (
                    <button className="button" onClick={loadMore} disabled={loadingMore}>
                      {loadingMore ? "Loading…" : `Load ${Math.min(NEXT_PAGE, remaining).toLocaleString("en-US")} older`}
                    </button>
                  )}
                </p>
              </div>
              {domain ? <Timeline transactions={drawn} earlier={earlierIds} isActive={isActive} balances={balances} balanceNote={balanceNote} domain={domain} loadedFrom={loadedFrom}
                unloadedCount={remaining} range={range} onRangeChange={(r) => { setPlaying(false); setRange(r); }}
                selectedTx={shownSelection?.kind === "tx" ? shownSelection.tx.tx_id : null} onSelectTx={selectTx} /> : (
                <p className="empty">{hidden > 0 ? hiddenText(hidden) : "The loaded transactions do not change this balance."}{remaining > 0 && " Load older transactions to continue."}</p>
              )}
            </section>
          )}
          {graph.tx_total === 0 && <p className="empty">No transactions found. Check that the address is correct.</p>}

          {graph.transactions.length > 0 && (
            <div className={`detail ${shownSelection ? "has-inspector" : ""}`}>
              <section className="panel">
                <div className="panel-bar tabs-bar">
                  <div role="tablist" className="tabs" aria-label="Views">
                    {([
                      ["parties", "Parties", parties.length], ["transactions", "Transactions", visible.length],
                      ["network", "Network", null], ["covenants", "Covenants", shownCovenants.length],
                    ] as const).filter(([id]) => !outdatedCase || id === "network").map(([id, label, count]) => (
                      <button key={id} role="tab" id={`tab-${id}`} aria-controls="view" aria-selected={view === id} onClick={() => setTab(id)}>
                        {label}{count !== null && <span>{count.toLocaleString("en-US")}</span>}
                      </button>
                    ))}
                  </div>
                  {!outdatedCase && (
                    <div className="filters">
                      {party && (
                        <button className="chip" onClick={() => { setParty(null); setSelection(null); }}>
                          With {nameOf(party) ?? shortId(party)}<Icon name="close" size={12} />
                        </button>
                      )}
                      <select className="input" aria-label="Protocol" value={protocol.split(":")[0]} onChange={(e) => setProtocol(e.target.value)}>
                        <option value="all">All protocols</option>
                        {protocols.map((p) => <option key={p} value={p}>{PROTOCOLS[p]}</option>)}
                      </select>
                      {tokens.length > 0 && (
                        <select className="input" aria-label="Token" value={protocol.split(":")[1] ?? ""}
                          onChange={(e) => setProtocol(protocol.split(":")[0] + (e.target.value ? `:${e.target.value}` : ""))}>
                          <option value="">All tokens</option>
                          {tokens.map((t) => <option key={t}>{t}</option>)}
                        </select>
                      )}
                    </div>
                  )}
                </div>
                <div id="view" role="tabpanel" aria-labelledby={`tab-${view}`}>
                  {view === "parties" && <Counterparties parties={parties} partial={remaining > 0} filtered={filtered} notLoaded={notLoaded}
                    domain={earlier.length ? [loadedFrom, own[0].block_time + 1] : domain ?? [0, 1]} nameOf={nameOf} selected={party} onSelect={toggleParty} />}
                  {view === "transactions" && (
                    <TxList transactions={visible} center={graph.center} prices={prices} nameOf={nameOf}
                      selected={shownSelection?.kind === "tx" ? shownSelection.tx.tx_id : null} onSelect={selectTx} hidden={filtered ? 0 : hidden} notLoaded={notLoaded} />
                  )}
                  {view === "network" && network && (
                    <>
                      <GraphControls layout={layout} onLayoutChange={setLayout} toolMode={toolMode} onToolModeChange={changeTool}
                        hint={toolHint} searchQuery={nodeSearch} onSearchChange={setNodeSearch}
                        onExportSVG={() => { const svg = graphRef.current?.exportSVG(); if (svg) download(new Blob([svg], { type: "image/svg+xml" }), "kaspa-network.svg"); }}
                        onExportPNG={async () => { const png = await graphRef.current?.exportPNG(); if (png) download(png, "kaspa-network.png"); }}
                        shown={network.nodes.length - 1} total={(selectedNetwork?.nodes.length ?? 1) - 1} showAll={showAll} onShowAllChange={setShowAll} />
                      <GraphView ref={graphRef} graph={network} onSelectNode={handleNode} onSelectEdge={handleEdge}
                        layout={layout} labels={labels} activeEdges={playedEdges} />
                    </>
                  )}
                  {view === "covenants" && (
                    <CovenantView covenants={covenantEntries} center={graph.center} selected={covenant} filtered={filtered}
                      onSelect={(id) => { setCovenant(id); setCovenantSeed(null); }} nameOf={nameOf} onOpenAddress={open} />
                  )}
                </div>
              </section>
              {shownSelection && (
                <InfoPanel selection={shownSelection} center={graph.center} prices={prices} currentPrice={currentPrice} nameOf={nameOf}
                  onClose={() => setSelection(null)} onExpandNode={expand} onOpenAddress={open}
                  onOpenCovenant={openCovenant} onSelectParty={selectParty} onLabelChange={() => setLabels(getLabels())} expanding={expanding}
                  expandError={expandError && shownSelection.kind === "party" && expandError.id === shownSelection.node.id ? expandError.text : ""} />
              )}
            </div>
          )}
        </main>
      )}
    </>
  );
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <><button className="icon-button" aria-label={copied ? "Address copied" : "Copy address"}
      onClick={() => Promise.resolve().then(() => navigator.clipboard.writeText(value)).then(() => { setFailed(false); setCopied(true); setTimeout(() => setCopied(false), 1600); }).catch(() => setFailed(true))}>
      <Icon name={copied ? "check" : "copy"} />
    </button>{failed && <span role="alert" className="muted">Could not copy</span>}</>
  );
}

function CaseMenu({ graph, balance, cases, onSaved, onOpen, onDelete }: {
  graph: AddressGraph; balance: number | null; cases: SavedCase[]; onSaved: () => void; onOpen: (c: SavedCase) => void; onDelete: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [status, setStatus] = useState("");
  function save(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    if (saveCase(createCase(name.trim(), graph, balance))) {
      setStatus("Case saved in this browser.");
      setName("");
      onSaved();
    } else {
      setStatus("This browser could not save the case. Delete a saved case, or export JSON to keep a copy.");
    }
  }
  return (
    <Menu label="Cases">
        <form className="inline-form" onSubmit={save}>
          <label htmlFor="case-name">Save the loaded data as a case</label>
          <div><input id="case-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Case name" /><button className="button primary">Save</button></div>
        </form>
        {status && <p role="status" className="muted">{status}</p>}
        {cases.length > 0 && (
          <ul className="case-list">
            {cases.map((c) => (
              <li key={c.id}>
                <button className="link" onClick={() => onOpen(c)}>{c.name}</button>
                <span className="muted">{formatDate(c.updated)}</span>
                <button className="icon-button" aria-label={`Delete ${c.name}`} onClick={() => onDelete(c.id)}><Icon name="close" size={13} /></button>
              </li>
            ))}
          </ul>
        )}
    </Menu>
  );
}

function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
