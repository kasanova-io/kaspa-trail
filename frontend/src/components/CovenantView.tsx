// ABOUTME: Follows a covenant through its states, from genesis to the current unspent output.
// ABOUTME: The ribbon width is the KAS locked in the covenant at each step.

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EXPLORER_BASE_URL, fetchLineage, type CovenantLineage, type CovenantStep } from "@/lib/api";
import { covenantEntity, orderSteps } from "@/lib/analysis";
import { formatDateTime, formatKas } from "@/lib/format";
import Icon from "./Icon";
import PartyName from "./PartyName";

export interface CovenantEntry {
  covenant_id: string;
  name: string | null;
  seedTx: string;
  txCount?: number;
  lastAmount?: number;
  /** Opened from this transaction, so tracing starts there. */
  pinned?: boolean;
}

interface CovenantViewProps {
  filtered?: boolean;
  covenants: CovenantEntry[];
  center?: string;
  selected: string | null;
  onSelect: (covenantId: string) => void;
  nameOf: (id: string) => string | null;
  onOpenAddress: (address: string) => void;
}

const EVENT_LABEL = { genesis: "Created", transition: "Moved", close: "Spent" } as const;

export default function CovenantView(props: CovenantViewProps) {
  const { covenants, selected, onSelect } = props;
  const active = covenants.find((c) => c.covenant_id === selected) ?? covenants[0];
  if (!active) {
    return <p className="empty">{props.filtered ? "No covenants match these filters." : "No covenants in the loaded transactions."}</p>;
  }
  return (
    <div className={`covenants ${covenants.length === 1 ? "is-single" : ""}`}>
      {covenants.length > 1 && <ul className="covenant-list" aria-label="Covenants">
        {covenants.map((c) => (
          <li key={c.covenant_id}>
            <button aria-pressed={c === active} onClick={() => onSelect(c.covenant_id)}>
              <PartyName id={covenantEntity(c.covenant_id)} name={c.name} />
              {c.txCount !== undefined && (
                <span className="muted">
                  {c.txCount} {c.txCount === 1 ? "transaction" : "transactions"}
                  {c.lastAmount ? `, last seen with ${formatKas(c.lastAmount)} KAS` : ", spent in its last loaded transaction"}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>}
      <Lineage key={active.covenant_id + (active.pinned ? active.seedTx : "")} {...props} entry={active} />
    </div>
  );
}

function Lineage({ entry, center, nameOf, onOpenAddress }: CovenantViewProps & { entry: CovenantEntry }) {
  const [steps, setSteps] = useState<CovenantStep[]>([]);
  const [older, setOlder] = useState<string[]>([entry.seedTx]);
  const [foundUnspent, setUnspent] = useState<string[]>([]);
  const [unchecked, setUnresolved] = useState<string[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [busy, setBusy] = useState<"older" | "newer" | null>(null);
  const [error, setError] = useState("");
  const [focus, setFocus] = useState<string | null>(null);
  const started = useRef(false);

  const add = useCallback((page: CovenantLineage) => {
    setSteps((current) => {
      const all = new Map([...current, ...page.steps].map((s) => [s.tx_id, s]));
      return orderSteps([...all.values()]);
    });
  }, []);

  const trace = useCallback(async (direction: "older" | "newer", from: string[]) => {
    setBusy(direction);
    setError("");
    try {
      const page = await fetchLineage(entry.covenant_id, from, direction);
      add(page);
      if (direction === "older") {
        setOlder([...from.slice(20), ...page.older]);
        setMissing((known) => [...new Set([...known, ...(page.missing ?? [])])]);
      } else {
        setUnspent((known) => [...new Set([...known, ...page.unspent])]);
        setUnresolved((known) => [...new Set([...known, ...page.unresolved])]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not trace this covenant");
    } finally {
      setBusy(null);
    }
  }, [entry.covenant_id, add]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    trace("older", [entry.seedTx]);
  }, [entry.seedTx, trace]);

  const genesis = steps.find((s) => s.action === "genesis");
  // A later page can contain the transaction that spends an output, which settles its status.
  const spentRefs = new Set(steps.flatMap((s) => s.inputs.map((i) => `${i.tx_id}:${i.index}`)));
  const unspent = foundUnspent.filter((ref) => !spentRefs.has(ref));
  const unresolved = unchecked.filter((ref) => !spentRefs.has(ref));
  // Every loaded output that no loaded step spends, and that was not checked yet, newest first.
  const frontier = useMemo(() => {
    const settled = new Set([...foundUnspent, ...unchecked,
      ...steps.flatMap((s) => s.inputs.map((i) => `${i.tx_id}:${i.index}`))]);
    return steps.flatMap((s) => s.outputs.map((o) => `${o.tx_id}:${o.index}`))
      .filter((ref) => !settled.has(ref)).reverse();
  }, [steps, foundUnspent, unchecked]);
  const anyFlows = steps.some((s) => s.flows.length > 0);

  return (
    <section className="lineage" aria-label="Covenant history">
      <header>
        <h2>{entry.name ? `${entry.name} covenant` : "Covenant history"}</h2>
        <p className="hash full">{entry.covenant_id}</p>
        <p className="lineage-status">
          {genesis
            ? genesis.id_verified
              ? <span className="ok"><Icon name="check" /> Creation found. The covenant ID is correct.</span>
              : genesis.id_verified === false
                ? <span className="text-out">Creation found, but the covenant ID does not match it.</span>
                : <span>Creation found. The covenant ID could not be checked.</span>
            : (steps.length > 0 || missing.length > 0) && <span className="muted">{older.length ? "Creation not reached yet." : missing.length > 0 ? "Creation not found. The data provider did not return an earlier transaction." : "Creation not found."}</span>}
          {unspent.length > 0 && <span className="ok"> {unspent.length} unspent {unspent.length === 1 ? "output" : "outputs"} found.</span>}
          {unresolved.length > 0 && <span className="muted"> {unresolved.length} {unresolved.length === 1 ? "output" : "outputs"} could not be checked.</span>}
        </p>
      </header>

      {steps.length > 0 && <Ribbon steps={steps} focus={focus} onFocus={setFocus} />}

      <div className="lineage-actions">
        {older.length > 0 && <button className="button" disabled={busy !== null} onClick={() => trace("older", older)}>
          <Icon name="older" />{busy === "older" ? "Tracing…" : "Trace older"}
        </button>}
        {frontier.length > 0 && <button className="button newer" disabled={busy !== null} onClick={() => trace("newer", frontier)}>
          {busy === "newer" ? "Tracing…" : "Trace newer"}<Icon name="newer" />
        </button>}
      </div>
      {error && <p role="alert" className="alert">{error}</p>}
      {busy && steps.length === 0 && <div className="skeleton" aria-label="Tracing covenant states" />}

      {steps.length > 0 && (
        <>
          <p className="note">Amounts are the KAS in the covenant outputs of each transaction. Token balances are not included.</p>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Time</th><th scope="col">Event</th>
                <th scope="col" className="num">In outputs, KAS</th><th scope="col" className="num">Change</th>
                {anyFlows && <th scope="col" className="wide-only">Paid by or to</th>}<th scope="col"><span className="sr-only">Explorer</span></th>
              </tr>
            </thead>
            <tbody>
              {[...steps].reverse().map((s) => {
                const change = s.amount_out - s.amount_in;
                const self = covenantEntity(entry.covenant_id);
                const parties = [...new Set([...s.flows].sort((a, b) => b.amount - a.amount)
                  .map((f) => (f.source === self ? f.target : f.source)))];
                return (
                  <tr key={s.tx_id} className={focus === s.tx_id || (entry.pinned && s.tx_id === entry.seedTx) ? "is-selected" : ""}
                    onMouseEnter={() => setFocus(s.tx_id)} onMouseLeave={() => setFocus(null)}>
                    <td className="nowrap">{formatDateTime(s.block_time)}</td>
                    <td className={s.action === "transition" ? "" : "type-covenant"}>{EVENT_LABEL[s.action]}<OutputStatus step={s} unspent={unspent} unresolved={unresolved} /></td>
                    <td className="num">{formatKas(s.amount_out)}</td>
                    <td className={`num ${change > 0 ? "text-in" : change < 0 ? "text-out" : "muted"}`}>
                      {change === 0 ? "0" : `${change > 0 ? "+" : "−"}${formatKas(change)}`}
                    </td>
                    {anyFlows && <td className="wide-only">
                      {parties[0] && (parties[0].startsWith("covenant:")
                        ? <PartyName id={parties[0]} name={nameOf(parties[0])} />
                        : <button className="link" onClick={() => onOpenAddress(parties[0])}>
                            <PartyName id={parties[0]} name={nameOf(parties[0])} center={center} />
                          </button>)}
                      {parties.length > 1 && <span className="muted"> and {parties.length - 1} more</span>}
                    </td>}
                    <td className="num">
                      <a className="icon-button" href={`${EXPLORER_BASE_URL}/transaction/${s.tx_id}`} target="_blank"
                        rel="noopener noreferrer" aria-label="Open transaction in explorer"><Icon name="external" /></a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function OutputStatus({ step, unspent, unresolved }: { step: CovenantStep; unspent: string[]; unresolved: string[] }) {
  const list = (refs: string[]) => step.outputs.filter((o) => refs.includes(`${o.tx_id}:${o.index}`)).map((o) => o.index);
  const open = list(unspent);
  const unknown = list(unresolved);
  return (
    <>
      {open.length > 0 && <span className="muted"> (output {open.join(", ")} unspent)</span>}
      {unknown.length > 0 && <span className="muted"> (output {unknown.join(", ")} not checked)</span>}
    </>
  );
}

function Ribbon({ steps, focus, onFocus }: { steps: CovenantStep[]; focus: string | null; onFocus: (id: string | null) => void }) {
  const gap = Math.max(46, Math.min(110, 900 / steps.length));
  const width = gap * (steps.length + 1) + 90;
  const middle = 62;
  const max = Math.max(...steps.map((s) => Math.max(s.amount_in, s.amount_out)), 1);
  const thickness = (v: number) => (v === 0 ? 0 : 5 + (v / max) * 30);
  const index = useMemo(() => new Map(steps.map((s, i) => [s.tx_id, i])), [steps]);
  const px = (i: number) => gap * (i + 0.75);

  return (
    <div className="ribbon" tabIndex={0} role="img" aria-label={`${steps.length} covenant transactions in time order. The table below lists them.`}>
      <svg width={width} height={124}>
        {steps.flatMap((s, i) => s.inputs.map((ref) => {
          const from = index.get(ref.tx_id);
          const h = thickness(ref.amount) / 2;
          const x1 = px(i);
          if (from === undefined) {
            return <rect key={`${s.tx_id}${ref.tx_id}${ref.index}`} x={x1 - gap * 0.5} y={middle - h} width={gap * 0.5} height={h * 2} className="ribbon-open" />;
          }
          const x0 = px(from);
          const lift = i - from > 1 ? Math.min(46, 14 + (i - from) * 5) : 0;
          const mid = (x0 + x1) / 2;
          return lift
            ? <path key={`${s.tx_id}${ref.tx_id}${ref.index}`} d={`M${x0} ${middle}Q${mid} ${middle - lift * 2} ${x1} ${middle}`} className="ribbon-arc" />
            : <rect key={`${s.tx_id}${ref.tx_id}${ref.index}`} x={x0} y={middle - h} width={x1 - x0 + 0.5} height={h * 2} className="ribbon-flow" />;
        }))}
        {steps.map((s, i) => (
          <g key={s.tx_id} transform={`translate(${px(i)} ${middle})`} onMouseEnter={() => onFocus(s.tx_id)} onMouseLeave={() => onFocus(null)}>
            <rect x={-gap / 2} y={-middle} width={gap} height={124} fill="transparent" />
            <path d={s.action === "transition" ? "M0-6 6 0 0 6-6 0Z" : "M0-10 10 0 0 10-10 0Z"}
              className={`ribbon-node ${s.action} ${focus === s.tx_id ? "is-focus" : ""}`} />
            {i === steps.length - 1 && s.amount_out > 0 && <text x={14} y={4}>{formatKas(s.amount_out)} KAS</text>}
            {s.action !== "transition" && <text y={middle - 6} textAnchor="middle">{EVENT_LABEL[s.action]}</text>}
          </g>
        ))}
      </svg>
    </div>
  );
}
