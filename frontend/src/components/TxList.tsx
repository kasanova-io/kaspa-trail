// ABOUTME: Lists the transactions in the current range and filters.
// ABOUTME: Shows the balance change, the other parties and the value on that day.

"use client";

import { useEffect, useRef, useState } from "react";
import { interpolatePrice, sompiToKasNum, type PricePoint, type TxSummary } from "@/lib/api";
import { formatDateTime, formatKas, formatUsd, typeLabel } from "@/lib/format";
import PartyName from "./PartyName";

interface TxListProps {
  transactions: TxSummary[];
  center: string;
  prices: PricePoint[];
  nameOf: (id: string) => string | null;
  hidden: number;
  /** Set when the selected period is older than the loaded transactions. */
  notLoaded: string | null;
  selected: string | null;
  onSelect: (txId: string) => void;
}

const PAGE = 100;

export function hiddenText(count: number): string {
  return `${count.toLocaleString("en-US")} loaded script ${count === 1 ? "reveal is" : "reveals are"} not listed, but the balance includes ${count === 1 ? "it" : "them"}.`;
}

export function otherParties(tx: TxSummary, center: string): string[] {
  const moved = tx.flows.filter((f) => f.source !== f.target);
  const direct = moved.filter((f) => f.source === center || f.target === center);
  const ranked = (direct.length ? direct : moved).sort((a, b) => b.amount - a.amount);
  return [...new Set(ranked.map((f) => (f.source === center ? f.target : f.source)))];
}

export default function TxList({ transactions, center, prices, nameOf, hidden, notLoaded, selected, onSelect }: TxListProps) {
  const [limit, setLimit] = useState(PAGE);
  const selectedRef = useRef<HTMLTableRowElement>(null);
  const index = selected ? transactions.findIndex((t) => t.tx_id === selected) : -1;
  const shown = Math.max(limit, index + 1);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  if (transactions.length === 0) {
    return <p className="empty">{notLoaded ?? "No transactions match the current range and filters."}</p>;
  }
  return (
    <>
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col" className="wide-only">Type</th>
            <th scope="col">With</th>
            <th scope="col" className="num">Change, KAS</th>
            <th scope="col" className="num wide-only">USD then</th>
          </tr>
        </thead>
        <tbody>
          {transactions.slice(0, shown).map((tx) => {
            const parties = otherParties(tx, center);
            const price = interpolatePrice(prices, tx.block_time);
            return (
              <tr key={tx.tx_id} ref={tx.tx_id === selected ? selectedRef : undefined}
                className={tx.tx_id === selected ? "is-selected" : ""} onClick={() => onSelect(tx.tx_id)}>
                <td>
                  <button className="row-button" aria-pressed={tx.tx_id === selected}
                    onClick={(e) => { e.stopPropagation(); onSelect(tx.tx_id); }}>
                    {formatDateTime(tx.block_time)}
                  </button>
                </td>
                <td className="wide-only">
                  <span className={tx.covenants.length ? "type-covenant" : ""}>{typeLabel(tx.tx_type)}</span>
                </td>
                <td>
                  {parties[0] ? <PartyName id={parties[0]} name={nameOf(parties[0])} center={center} /> : <span className="muted">{tx.net > 0 ? "Payer unknown" : "Itself"}</span>}
                  {parties.length > 1 && <span className="muted"> and {parties.length - 1} more</span>}
                </td>
                <td className={`num ${tx.net > 0 ? "text-in" : tx.net < 0 ? "text-out" : "muted"}`}>
                  {tx.net === 0 ? "0" : `${tx.net > 0 ? "+" : "−"}${formatKas(tx.net)}`}
                </td>
                <td className="num wide-only muted">
                  {price && tx.net ? formatUsd(sompiToKasNum(Math.abs(tx.net)) * price) : ""}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {transactions.length > shown && (
        <button className="button more" onClick={() => setLimit(shown + PAGE * 2)}>
          Show more ({(transactions.length - shown).toLocaleString("en-US")} left)
        </button>
      )}
      {hidden > 0 && <p className="note">{hiddenText(hidden)}</p>}
    </>
  );
}
