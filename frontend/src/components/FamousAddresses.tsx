// ABOUTME: Start page choice of well-known addresses, with a picture of the selected one.
// ABOUTME: Selecting changes the picture. The picture and the name below it open the address.

"use client";

import { useEffect, useState } from "react";
import SampleGel from "./SampleGel";
import { FAMOUS } from "@/lib/famous";
import { SAMPLE, type Sample } from "@/lib/sample";

const NONE: Sample[] = [];

export default function FamousAddresses({ onOpen }: { onOpen: (address: string) => void }) {
  const [selected, setSelected] = useState(FAMOUS[0]);
  const [payments, setPayments] = useState<Record<string, Sample[]>>({ [FAMOUS[0].address]: SAMPLE });

  useEffect(() => {
    import("@/lib/famousPayments").then((m) => setPayments((p) => ({ ...p, ...m.FAMOUS_PAYMENTS })), () => {});
  }, []);

  const open = () => onOpen(selected.address);
  const link = <button className="link" onClick={open}>{selected.name}</button>;

  return (
    <>
      <div className="tabs famous" role="group" aria-label="Well-known addresses">
        {FAMOUS.map((f) => (
          <button key={f.address} aria-pressed={f === selected} onClick={(e) => {
            setSelected(f);
            e.currentTarget.scrollIntoView({ block: "nearest", inline: "center" });
          }}>{f.name}</button>
        ))}
      </div>
      <SampleGel name={selected.name} payments={payments[selected.address] ?? NONE} onOpen={open} />
      <p className="home-example">
        {selected === FAMOUS[0]
          ? <>Higher bands are larger payments. Split bands moved a covenant. These are the {link} until December 24, 2026.</>
          : <>Higher bands are larger amounts. This is what {selected.article}{link} still held on December 25, 2026, placed by the date it arrived.</>}
      </p>
    </>
  );
}
