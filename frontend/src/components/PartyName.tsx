// ABOUTME: Shows an address or covenant the same way everywhere.
// ABOUTME: A diamond marks a covenant and a square marks a script address.

import { COVENANT_PREFIX, shortId } from "@/lib/analysis";

interface PartyNameProps { id: string; name?: string | null; center?: string }

export default function PartyName({ id, name, center }: PartyNameProps) {
  const covenant = id.startsWith(COVENANT_PREFIX);
  const script = !covenant && id.split(":")[1]?.startsWith("p");
  return (
    <span className="party" title={id}>
      {(covenant || script) && <span className={`mark ${covenant ? "mark-covenant" : "mark-script"}`} aria-hidden="true" />}
      {id === center ? <span className="party-name">This address</span> : name ? (
        <><span className="party-name">{name}</span>{covenant && <span className="muted">covenant</span>}</>
      ) : (
        <><span className="hash">{shortId(id)}</span>{covenant && <span className="muted">covenant</span>}</>
      )}
    </span>
  );
}
