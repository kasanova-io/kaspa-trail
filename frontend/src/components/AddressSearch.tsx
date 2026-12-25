// ABOUTME: Search field for an address, a .kas name or a transaction ID.
// ABOUTME: Checks the format before it starts a lookup.

"use client";

import { useState } from "react";
import { isKnsDomain } from "@/lib/api";
import Icon from "./Icon";

interface AddressSearchProps {
  onSearch: (input: string) => void;
  loading: boolean;
  initialInput?: string;
  lookupError?: string;
  onEdit?: () => void;
  large?: boolean;
}

const KASPA_ADDR_RE = /^kaspa:[a-z0-9]{61,63}$/;
export const TX_ID_RE = /^[0-9a-f]{64}$/;

export default function AddressSearch({
  onSearch, loading, initialInput = "", lookupError, onEdit, large,
}: AddressSearchProps) {
  const [input, setInput] = useState(initialInput);
  const [error, setError] = useState("");
  const message = error || lookupError;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const value = input.trim().toLowerCase();
    if (KASPA_ADDR_RE.test(value) || isKnsDomain(value) || TX_ID_RE.test(value)) {
      setError("");
      onSearch(value);
      return;
    }
    setError("Enter a full kaspa: address, a .kas name or a 64-character transaction ID.");
  }

  return (
    <form onSubmit={handleSubmit} className={`search ${large ? "search-large" : ""}`} role="search">
      <div className="search-field">
        <Icon name="search" />
        <input type="text" spellCheck={false} autoComplete="off" autoCapitalize="none"
          aria-label="Address, .kas name or covenant transaction ID"
          aria-invalid={!!message} aria-describedby={message ? "search-error" : undefined}
          placeholder="Address, .kas name or covenant transaction ID" value={input} disabled={loading}
          onChange={(e) => { setInput(e.target.value); setError(""); onEdit?.(); }} />
        <button type="submit" className="button primary" disabled={loading || !input.trim()}>
          {loading ? "Loading…" : "Investigate"}
        </button>
      </div>
      {message && <p id="search-error" role="alert" className="alert">{message}</p>}
    </form>
  );
}
