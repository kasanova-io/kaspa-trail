// ABOUTME: Side panel for the selected address, covenant, flow or transaction.
// ABOUTME: Shows holdings, labels and the actions available for the selection.

"use client";

import { useEffect, useState } from "react";
import {
  EXPLORER_BASE_URL, fetchAddressDetails, interpolatePrice, sompiToKasNum,
  type AddressDetails, type GraphEdge, type GraphNode, type PricePoint, type TxSummary,
} from "@/lib/api";
import { COVENANT_PREFIX, covenantEntity } from "@/lib/analysis";
import { getLabel, setLabel } from "@/lib/caseStore";
import { exactKas, formatDate, formatDateTime, formatKas, formatUsd, typeLabel } from "@/lib/format";
import Icon from "./Icon";
import { ESTIMATE_NOTE } from "./Counterparties";
import PartyName from "./PartyName";

export type Selection =
  | { kind: "party"; node: GraphNode }
  | { kind: "edge"; edge: GraphEdge }
  | { kind: "tx"; tx: TxSummary };

interface InfoPanelProps {
  selection: Selection;
  center: string;
  prices: PricePoint[];
  currentPrice: number | null;
  nameOf: (id: string) => string | null;
  onClose: () => void;
  onExpandNode: (address: string) => void;
  onOpenAddress: (address: string) => void;
  onOpenCovenant: (covenantId: string, txId?: string) => void;
  onSelectParty: (id: string) => void;
  onLabelChange: () => void;
  expanding: boolean;
  expandError: string;
}

const PATTERNS: Record<string, string> = {
  fan_out: "Sent five or more outputs in one transaction",
  fan_in: "Received from five or more addresses in one transaction",
  dust: "Received less than 0.001 KAS (dust)",
};

const EVENTS = { genesis: "Created", transition: "Moved", close: "Spent" } as const;

function formatTokenBalance(balance: string, decimals: number): string {
  const amount = Number(balance) / 10 ** decimals;
  return amount.toLocaleString("en-US", amount < 1 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 });
}

export default function InfoPanel(props: InfoPanelProps) {
  const { selection, onClose } = props;
  const title = selection.kind === "tx" ? "Transaction" : selection.kind === "edge" ? "Flow"
    : selection.node.id.startsWith(COVENANT_PREFIX) ? "Covenant" : "Address";
  return (
    <aside className="inspector" aria-label={`Selected ${title.toLowerCase()}`}>
      <header>
        <h2>{title}</h2>
        <button className="icon-button" onClick={onClose} aria-label="Close details"><Icon name="close" /></button>
      </header>
      {selection.kind === "party" && (selection.node.id.startsWith(COVENANT_PREFIX)
        ? <CovenantParty {...props} node={selection.node} />
        : <AddressParty key={selection.node.id} {...props} node={selection.node} />)}
      {selection.kind === "edge" && <Edge {...props} edge={selection.edge} />}
      {selection.kind === "tx" && <Transaction {...props} tx={selection.tx} />}
    </aside>
  );
}

function CovenantParty({ node, nameOf, onOpenCovenant }: InfoPanelProps & { node: GraphNode }) {
  const id = node.id.slice(COVENANT_PREFIX.length);
  return (
    <>
      {nameOf(node.id) && <p className="inspector-name">{nameOf(node.id)}</p>}
      <p className="hash full">{id}</p>
      <p className="muted">Its address changes with every state, so all states are shown as one party.</p>
      <button className="button primary" onClick={() => onOpenCovenant(id)}>Trace its history</button>
    </>
  );
}

function AddressParty({ node, center, currentPrice: price, nameOf, onExpandNode, onOpenAddress, onLabelChange, expanding, expandError }:
  InfoPanelProps & { node: GraphNode }) {
  const [details, setDetails] = useState<AddressDetails | null>(null);
  const [failed, setFailed] = useState("");
  const [label, setLabelInput] = useState(() => getLabel(node.id));

  const [attempt, setAttempt] = useState(0);
  const [labelFailed, setLabelFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed("");
    fetchAddressDetails(node.id)
      .then((d) => { if (!cancelled) setDetails(d); })
      .catch((e: Error) => { if (!cancelled) setFailed(e instanceof TypeError ? "Address details could not be loaded." : e.message); });
    return () => { cancelled = true; };
  }, [node.id, attempt]);

  const save = () => { setLabelFailed(!setLabel(node.id, label)); onLabelChange(); };

  return (
    <>
      {nameOf(node.id) && <p className="inspector-name">{nameOf(node.id)}</p>}
      <p className="hash full">{node.id}</p>
      {node.patterns.length > 0 && (
        <ul className="patterns">{node.patterns.map((p) => <li key={p}>{PATTERNS[p] ?? p}</li>)}</ul>
      )}
      {failed ? <p role="alert" className="alert">{failed} <button className="link" onClick={() => setAttempt(attempt + 1)}>Try again</button></p> : !details ? <p role="status" className="muted loading-text">Loading address details…</p> : (
        <dl className="facts-list">
          <div><dt>Balance</dt><dd>{formatKas(details.balance)} KAS{price ? <small>{formatUsd(sompiToKasNum(details.balance) * price)}</small> : null}</dd></div>
          {details.tx_count !== null && <div><dt>Transactions</dt><dd>{details.tx_count.toLocaleString("en-US")}</dd></div>}
          {details.first_tx_time && <div><dt>First seen</dt><dd>{formatDate(details.first_tx_time)}</dd></div>}
          {details.last_tx_time && <div><dt>Last seen</dt><dd>{formatDate(details.last_tx_time)}</dd></div>}
        </dl>
      )}
      <Holdings details={details} />
      <form className="inline-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <label htmlFor="party-label">Your label</label>
        <div>
          <input id="party-label" value={label} onChange={(e) => setLabelInput(e.target.value)} placeholder="For example, Exchange wallet" />
          <button className="button">Save</button>
        </div>
        {labelFailed && <p role="alert" className="alert">This browser could not save the label.</p>}
      </form>
      <div className="stack">
        {node.id !== center && (
          <>
            <button className="button primary" onClick={() => onOpenAddress(node.id)}>Investigate this address</button>
            <button className="button" disabled={expanding} onClick={() => onExpandNode(node.id)}>
              {expanding ? "Adding…" : "Add its transactions to the network"}
            </button>
            {expandError && <p role="alert" className="alert">{expandError}</p>}
          </>
        )}
        <a className="link" href={`${EXPLORER_BASE_URL}/address/${node.id}`} target="_blank" rel="noopener noreferrer">
          Open in explorer <Icon name="external" size={13} />
        </a>
      </div>
    </>
  );
}

export function Holdings({ details }: { details: AddressDetails | null }) {
  if (!details) return null;
  return (
    <>
      {details.domains_incomplete && <p role="status" className="muted">Some .kas names could not be loaded.</p>}
      {details.tokens_incomplete && <p role="status" className="muted">KRC20 balances could not be loaded.</p>}
      {details.domains.length > 0 && (
        <section><h3>Names</h3><ul className="holdings">
          {details.domains.map((d) => <li key={d.name}><span>{d.name}</span>{d.status === "listed" && <span className="muted">Listed for sale</span>}</li>)}
        </ul></section>
      )}
      {details.tokens.length > 0 && (
        <section><h3>KRC20 tokens</h3><ul className="holdings">
          {details.tokens.map((t) => <li key={t.tick}><span>{t.tick}</span><span className="num">{formatTokenBalance(t.balance, t.decimals)}</span></li>)}
        </ul></section>
      )}
    </>
  );
}

function PartyLink({ id, name, center, onSelect }: { id: string; name: string | null; center: string; onSelect: (id: string) => void }) {
  const party = <PartyName id={id} name={name} center={center} />;
  return id === center ? party : <button className="link" onClick={() => onSelect(id)}>{party}</button>;
}

function Edge({ edge, center, prices, nameOf, onSelectParty }: InfoPanelProps & { edge: GraphEdge }) {
  const price = interpolatePrice(prices, edge.last_seen);
  const [limit, setLimit] = useState(50);
  return (
    <>
      <dl className="facts-list">
        <div><dt>From</dt><dd><PartyLink id={edge.source} name={nameOf(edge.source)} center={center} onSelect={onSelectParty} /></dd></div>
        <div><dt>To</dt><dd><PartyLink id={edge.target} name={nameOf(edge.target)} center={center} onSelect={onSelectParty} /></dd></div>
        <div><dt>Total</dt><dd>{exactKas(edge.total_amount)} KAS{price ? <small>{formatUsd(sompiToKasNum(edge.total_amount) * price)} at the last payment</small> : null}</dd></div>
        <div><dt>First</dt><dd>{formatDateTime(edge.first_seen)}</dd></div>
        <div><dt>Last</dt><dd>{formatDateTime(edge.last_seen)}</dd></div>
        {Object.entries(edge.tx_types).sort((a, b) => b[1] - a[1]).map(([type, count]) => (
          <div key={type}><dt>{typeLabel(type)}</dt><dd>{count}</dd></div>
        ))}
      </dl>
      {edge.estimated && <p className="muted">{ESTIMATE_NOTE}</p>}
      <h3>Transactions</h3>
      <ul className="holdings">
        {edge.tx_ids.slice(0, limit).map((id) => (
          <li key={id}><a className="link hash" href={`${EXPLORER_BASE_URL}/transaction/${id}`} target="_blank" rel="noopener noreferrer">{id.slice(0, 20)}…</a></li>
        ))}
        {edge.tx_ids.length > limit && <li><button className="link" onClick={() => setLimit(limit + 200)}>Show {Math.min(200, edge.tx_ids.length - limit)} more</button></li>}
      </ul>
    </>
  );
}

function Transaction({ tx, center, prices, nameOf, onSelectParty, onOpenCovenant }: InfoPanelProps & { tx: TxSummary }) {
  const price = interpolatePrice(prices, tx.block_time);
  const estimated = tx.flows.some((f) => f.estimated);
  const moved = tx.flows.filter((f) => f.source !== f.target).sort((a, b) => b.amount - a.amount);
  return (
    <>
      <p className={`inspector-name ${tx.net > 0 ? "text-in" : tx.net < 0 ? "text-out" : ""}`}>
        {tx.net === 0 ? "No change" : `${tx.net > 0 ? "+" : "−"}${exactKas(tx.net)} KAS`}
      </p>
      <p className="muted">
        {typeLabel(tx.tx_type)}, {formatDateTime(tx.block_time)}
        {price && tx.net ? `, ${formatUsd(sompiToKasNum(Math.abs(tx.net)) * price)} then` : ""}
      </p>
      <p className="hash full">{tx.tx_id}</p>
      {tx.covenants.length > 0 && (
        <section><h3>Covenants</h3><ul className="holdings">
          {tx.covenants.map((c) => (
            <li key={c.covenant_id}>
              <button className="link" onClick={() => onOpenCovenant(c.covenant_id, tx.tx_id)}><PartyName id={covenantEntity(c.covenant_id)} name={c.name} /></button>
              <span className="muted">{EVENTS[c.action]}, {exactKas(c.amount_out)} KAS in outputs</span>
            </li>
          ))}
        </ul></section>
      )}
      <section>
        <h3>{estimated ? "Estimated payments" : "Net payments"}</h3>
        {estimated && <p className="muted">The chain does not record who paid whom in this transaction, so the amounts are estimates.</p>}
        <ul className="flows">
          {moved.map((f) => (
            <li key={`${f.source}${f.target}`}>
              <PartyLink id={f.source} name={nameOf(f.source)} center={center} onSelect={onSelectParty} />
              <span className="muted">paid</span>
              <PartyLink id={f.target} name={nameOf(f.target)} center={center} onSelect={onSelectParty} />
              <span className="num">{exactKas(f.amount)}</span>
            </li>
          ))}
          {moved.length === 0 && <li className="muted">{tx.net > 0 ? "The payer is unknown." : "Value returned to the same party."}</li>}
        </ul>
      </section>
      <a className="link" href={`${EXPLORER_BASE_URL}/transaction/${tx.tx_id}`} target="_blank" rel="noopener noreferrer">
        Open in explorer <Icon name="external" size={13} />
      </a>
    </>
  );
}
