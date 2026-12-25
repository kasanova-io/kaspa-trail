// ABOUTME: Ranks who paid the address and who it paid, with their payments on the same time scale as the gel.
// ABOUTME: Selecting a party filters the timeline and the transaction list.

"use client";

import { useState } from "react";
import type { Counterparty, TimeRange } from "@/lib/analysis";
import { formatDate, formatKas } from "@/lib/format";
import PartyName from "./PartyName";

interface CounterpartiesProps {
  parties: Counterparty[];
  /** Older transactions are not loaded, so the figures do not cover the whole address. */
  partial: boolean;
  filtered: boolean;
  /** Set when the selected period is older than the loaded transactions. */
  notLoaded: string | null;
  nameOf: (id: string) => string | null;
  domain: TimeRange;
  selected: string | null;
  onSelect: (id: string) => void;
}

const PAGE = 50;

export const ESTIMATE_NOTE = "Some amounts are estimates, because the chain does not record who paid whom when a transaction has several parties.";

export default function Counterparties({ parties, partial, filtered, notLoaded, nameOf, domain, selected, onSelect }: CounterpartiesProps) {
  const [limit, setLimit] = useState(PAGE);
  if (parties.length === 0) {
    return (
      <p className="empty">
        {notLoaded ?? (filtered ? "No payments match the current range and filters."
          : "The loaded transactions do not name another party. See the Transactions tab.")}
      </p>
    );
  }
  const largest = parties.reduce((max, p) => p.payments.reduce((m, x) => Math.max(m, x.amount), max), 1);
  const received = parties.reduce((sum, p) => sum + p.received, 0);
  const payers = parties.filter((p) => p.received > 0).sort((a, b) => b.received - a.received);
  const topShare = payers.slice(0, 10).reduce((sum, p) => sum + p.received, 0) / (received || 1);
  const anySent = parties.some((p) => p.sent > 0);

  return (
    <>
      {payers.length > 10 && !selected && (
        <p className="finding">
          {filtered ? "In this selection, " : partial ? "In the loaded transactions, " : ""}<strong>{Math.round(topShare * 100)}%</strong> of the value received came from the 10 largest of {payers.length.toLocaleString("en-US")} payers.
        </p>
      )}
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Party</th>
            <th scope="col" className="bar-col">When</th>
            <th scope="col" className="num">Received from</th>
            {anySent && <th scope="col" className="num">Sent to</th>}
            <th scope="col" className="num wide-only">Transactions</th>
            <th scope="col" className="num wide-only">Last</th>
          </tr>
        </thead>
        <tbody>
          {parties.slice(0, limit).map((p) => (
            <tr key={p.id} className={selected === p.id ? "is-selected" : ""} onClick={() => onSelect(p.id)}>
              <td>
                <button className="row-button" aria-pressed={selected === p.id}
                  onClick={(e) => { e.stopPropagation(); onSelect(p.id); }}>
                  <PartyName id={p.id} name={nameOf(p.id)} />
                </button>
              </td>
              <td className="bar-col" aria-hidden="true">
                <svg viewBox="0 0 400 22" preserveAspectRatio="none">
                  {p.payments.map((m, i) => {
                    const h = 3 + 19 * Math.sqrt(m.amount / largest);
                    return <rect key={i} x={((m.time - domain[0]) / (domain[1] - domain[0])) * 396} y={22 - h} width="4" height={h}
                      className={p.id.startsWith("covenant:") ? "tick-covenant" : m.incoming ? "tick-in" : "tick-out"} />;
                  })}
                </svg>
              </td>
              <td className="num">{p.received > 0 ? formatKas(p.received) : ""}</td>
              {anySent && <td className="num">{p.sent > 0 ? formatKas(p.sent) : ""}</td>}
              <td className="num wide-only">{p.txCount.toLocaleString("en-US")}</td>
              <td className="num wide-only">{formatDate(p.last)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {parties.some((p) => p.estimated) && <p className="note">{ESTIMATE_NOTE}</p>}
      {parties.length > limit && (
        <button className="button more" onClick={() => setLimit((n) => n + PAGE * 2)}>
          Show more ({(parties.length - limit).toLocaleString("en-US")} left)
        </button>
      )}
    </>
  );
}
