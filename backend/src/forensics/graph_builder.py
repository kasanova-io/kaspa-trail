# ABOUTME: Transforms raw Kaspa transaction data into an address interaction graph.
# ABOUTME: Extracts nodes (addresses) and edges (fund flows) with pattern detection.

from collections import defaultdict
from typing import Any

from forensics.covenants import (
    center_delta,
    center_net,
    covenant_actions,
    covenant_entity,
    is_covenant_entity,
    net_flows,
)
from forensics.models import (
    AddressGraph,
    CenterDelta,
    CovenantAction,
    CovenantSummary,
    GraphEdge,
    GraphNode,
    TxSummary,
)

DUST_THRESHOLD = 100_000  # 0.001 KAS in sompi
SOMPI_PER_KAS = 100_000_000

# Protocol markers found after OP_FALSE OP_IF in P2SH redeem scripts
SCRIPT_PROTOCOL_MARKERS: dict[bytes, str] = {
    b"kasplex": "krc20",
    b"kns": "kns",
    b"krc721": "krc721",
    b"kspr": "krc721",
}

# Kasia encrypted message payload prefix
KASIA_PREFIX_HEX = bytes("ciph_msg:1:", "utf-8").hex()


def _truncate_address(address: str) -> str:
    """Truncate a kaspa address for display: keep prefix + first 4 chars ... last 4 chars."""
    prefix, _, payload = address.partition(":")
    if len(payload) <= 12:
        return address
    return f"{prefix}:{payload[:4]}...{payload[-4:]}"


def _detect_addr_type(address: str) -> str:
    """Detect address type from prefix. kaspa:q = P2PK, kaspa:p = P2SH."""
    if is_covenant_entity(address):
        return "covenant"
    _, _, payload = address.partition(":")
    if payload.startswith("p"):
        return "p2sh"
    return "p2pk"


def _is_round_amount(sompi: int) -> bool:
    """Check if amount is a round number of KAS (no fractional sompi)."""
    return sompi > 0 and sompi % SOMPI_PER_KAS == 0


def _detect_tx_patterns(
    tx: dict,
    input_addresses: set[str],
    output_addresses: list[str],
    output_amounts: list[int],
) -> dict[str, set[str]]:
    """Detect patterns in a single transaction. Returns {pattern: set of addresses}."""
    patterns: dict[str, set[str]] = defaultdict(set)

    n_inputs = len(input_addresses)
    n_outputs = len(output_addresses)

    # Fan-out: 1 input address, 5+ output addresses
    if n_inputs == 1 and n_outputs >= 5:
        for addr in input_addresses:
            patterns["fan_out"].add(addr)

    # Fan-in: 5+ input addresses, 1-2 output addresses
    if n_inputs >= 5 and n_outputs <= 2:
        for addr in output_addresses:
            patterns["fan_in"].add(addr)

    # Dust outputs
    for addr, amt in zip(output_addresses, output_amounts):
        if 0 < amt < DUST_THRESHOLD:
            patterns["dust"].add(addr)

    return patterns


def _detect_protocol_from_script(tx: dict) -> str | None:
    """Detect protocol from P2SH input signature scripts.

    Looks for OP_FALSE OP_IF (0x00 0x63) followed by a known protocol marker
    in the redeem script of P2SH inputs. This is how inscription reveals work.
    """
    for inp in tx.get("inputs") or []:
        prev_addr = inp.get("previous_outpoint_address", "")
        if not prev_addr.startswith(("kaspa:p", "kaspatest:p")):
            continue
        sig_script = inp.get("signature_script", "")
        if not sig_script:
            continue
        try:
            script_bytes = bytes.fromhex(sig_script)
            idx = script_bytes.find(b"\x00\x63")  # OP_FALSE OP_IF
            if idx < 0:
                continue
            remainder = script_bytes[idx:]
            for marker, protocol in SCRIPT_PROTOCOL_MARKERS.items():
                if marker in remainder:
                    return protocol
        except (ValueError, IndexError):
            continue
    return None


def _detect_kasia_from_payload(tx: dict) -> bool:
    """Detect Kasia messaging transactions from the transaction payload field."""
    payload = tx.get("payload", "")
    return bool(payload and payload.startswith(KASIA_PREFIX_HEX))


def _classify_tx_type(
    tx: dict,
    tx_id: str,
    input_addresses: set[str],
    output_addresses: list[str],
    output_amounts: list[int],
    krc20_ops: dict[str, str],
) -> str:
    """Classify a transaction by protocol type.

    Priority: KRC20 oplist > script detection > Kasia payload > fee heuristics.
    """
    # 1. Check KRC20 oplist first (exact match by reveal tx hash)
    tx_id_lower = tx_id.lower()
    if tx_id_lower in krc20_ops:
        return krc20_ops[tx_id_lower]

    # 2. Script-based detection from P2SH inputs (reveals)
    script_protocol = _detect_protocol_from_script(tx)
    if script_protocol == "krc721":
        return "krc721:transfer"
    if script_protocol == "kns":
        return "kns:reveal"
    if script_protocol == "krc20":
        # KRC20 reveal not in oplist — classify generically
        return "krc20:unknown"

    # 3. Kasia payload detection
    if _detect_kasia_from_payload(tx):
        return "kasia:message"

    # 4. Check for P2SH outputs (inscription commits)
    p2sh_outputs = [
        (addr, amt)
        for addr, amt in zip(output_addresses, output_amounts)
        if addr.startswith(("kaspa:p", "kaspatest:p"))
    ]

    if not p2sh_outputs:
        has_p2sh_input = any(a.startswith(("kaspa:p", "kaspatest:p")) for a in input_addresses)
        if has_p2sh_input:
            # P2SH reveal without script data — can't determine protocol
            return "p2sh:reveal"
        return "kas"

    # 5. Fee-based heuristics for P2SH commits
    kns_fees = {
        4200 * SOMPI_PER_KAS,
        2100 * SOMPI_PER_KAS,
        525 * SOMPI_PER_KAS,
        35 * SOMPI_PER_KAS,
    }

    for _addr, amt in p2sh_outputs:
        if amt in kns_fees:
            return "kns:create"

    for _addr, amt in p2sh_outputs:
        if amt == 1000 * SOMPI_PER_KAS:
            return "krc20:deploy"
        if amt == 1 * SOMPI_PER_KAS:
            return "krc20:mint"

    # P2SH output with unrecognized fee — could be KRC721 mint (custom royalty)
    return "p2sh:commit"


def _enrich_tx_type(
    tx_type: str,
    output_addresses: list[str],
    p2sh_op: dict[str, str],
) -> str:
    """Enrich a tx_type with the reveal's operation from the P2SH→op mapping.

    For krc20 types missing a ticker (e.g. "krc20:mint") or unclassified
    p2sh:commit types, replaces with the full op from the paired reveal
    transaction (e.g. "krc20:mint:KSNV"). The oplist is ground truth.
    """
    parts = tx_type.split(":")

    if (parts[0] == "krc20" and len(parts) == 2) or tx_type == "p2sh:commit":
        for addr in output_addresses:
            if addr in p2sh_op:
                return p2sh_op[addr]

    return tx_type


def _is_reveal(tx_type: str) -> bool:
    """Check if a tx_type represents a reveal transaction that should be hidden."""
    return tx_type in ("krc20:unknown", "p2sh:reveal")


def _covenant_tx_type(actions: list[CovenantAction]) -> str:
    """Name the transaction after its most significant covenant event."""
    order = ["genesis", "close", "transition"]
    main = min(actions, key=lambda a: (order.index(a.action), a.name is None))
    return f"covenant:{main.action}" + (f":{main.name}" if main.name else "")


def _summarize_covenants(summaries: list[TxSummary]) -> list[CovenantSummary]:
    """Collect covenants from transactions sorted newest first."""
    found: dict[str, CovenantSummary] = {}
    for tx in summaries:
        for action in tx.covenants:
            entry = found.get(action.covenant_id)
            if entry is None:
                entry = found[action.covenant_id] = CovenantSummary(
                    covenant_id=action.covenant_id,
                    name=action.name,
                    tx_count=0,
                    first_seen=tx.block_time,
                    last_seen=tx.block_time,
                    last_tx_id=tx.tx_id,
                    last_amount=action.amount_out,
                    actions={},
                )
            entry.tx_count += 1
            entry.first_seen = min(entry.first_seen, tx.block_time)
            entry.actions[action.action] = entry.actions.get(action.action, 0) + 1
    return sorted(found.values(), key=lambda c: c.tx_count, reverse=True)


def build_address_graph(
    center: str,
    transactions: list[dict[str, Any]],
    tx_total: int,
    names: dict[str, str] | None = None,
    krc20_ops: dict[str, str] | None = None,
    p2sh_op: dict[str, str] | None = None,
    covenant_names: dict[str, str] | None = None,
) -> AddressGraph:
    """Build an address interaction graph from raw transaction data.

    Edges carry the net value each participant paid to another. A covenant is one
    participant under its covenant ID. Reveal transactions (from oplist and script
    detection) are excluded from edges, nodes, and the transaction list.
    """
    krc20_ops = krc20_ops or {}
    p2sh_op = p2sh_op or {}

    # Pre-compute sets for filtering and enrichment
    reveal_tx_ids = set(krc20_ops.keys())
    krc20_tokens = sorted({v.split(":")[2] for v in krc20_ops.values() if len(v.split(":")) >= 3})

    edge_map: dict[tuple[str, str], dict] = defaultdict(
        lambda: {
            "total_amount": 0,
            "tx_count": 0,
            "tx_ids": [],
            "block_times": [],
            "tx_types": defaultdict(int),
        }
    )
    node_tx_counts: dict[str, int] = defaultdict(int)
    node_net_flow: dict[str, int] = defaultdict(int)
    node_patterns: dict[str, set[str]] = defaultdict(set)
    tx_summaries: list[TxSummary] = []
    center_deltas: list[CenterDelta] = []

    for tx in transactions:
        if not tx.get("is_accepted", False):
            continue

        tx_id = tx["transaction_id"]

        block_time = tx.get("block_time") or 0
        net = center_delta(tx, center)
        center_deltas.append(CenterDelta(tx_id=tx_id, block_time=block_time, net=net))
        actions = covenant_actions(tx, covenant_names)

        # Skip oplist reveals — they're the second half of commit-reveal pairs
        if tx_id.lower() in reveal_tx_ids and not actions:
            continue

        input_addresses = set()
        for inp in tx.get("inputs") or []:
            addr = inp.get("previous_outpoint_address")
            if addr:
                input_addresses.add(addr)

        output_addresses: list[str] = []
        output_amounts: list[int] = []
        for out in tx.get("outputs") or []:
            out_addr = out.get("script_public_key_address")
            out_amount = out.get("amount", 0)
            if not out_addr:
                continue
            output_addresses.append(out_addr)
            output_amounts.append(out_amount)

        if actions:
            tx_type = _covenant_tx_type(actions)
        else:
            tx_type = _classify_tx_type(
                tx, tx_id, input_addresses, output_addresses, output_amounts, krc20_ops
            )
            # Skip script-detected reveals not in oplist
            if _is_reveal(tx_type):
                continue
            # Enrich with ticker from P2SH→op mapping before building edges
            tx_type = _enrich_tx_type(tx_type, output_addresses, p2sh_op)

        flows = net_flows(tx, center)
        for flow in flows:
            edge = edge_map[(flow.source, flow.target)]
            edge["total_amount"] += flow.amount
            edge["block_times"].append(block_time)
            edge["tx_ids"].append(tx_id)
            edge["tx_count"] += 1
            edge["tx_types"][tx_type] += 1

        tx_summaries.append(
            TxSummary(
                tx_id=tx_id,
                block_time=block_time,
                inputs=sorted(input_addresses),
                outputs=output_addresses,
                amounts=output_amounts,
                tx_type=tx_type,
                net=center_net(tx, center),
                flows=flows,
                covenants=actions,
            )
        )

        participants = {f.source for f in flows} | {f.target for f in flows}
        for participant in participants or set(output_addresses):
            node_tx_counts[participant] += 1
        for flow in flows:
            if flow.source != flow.target:
                node_net_flow[flow.target] += flow.amount
                node_net_flow[flow.source] -= flow.amount

        if actions:
            continue  # covenant states are not payers or payees

        # Detect patterns
        tx_patterns = _detect_tx_patterns(tx, input_addresses, output_addresses, output_amounts)
        for pattern, addrs in tx_patterns.items():
            for addr in addrs:
                node_patterns[addr].add(pattern)

    all_addresses = set(node_tx_counts.keys())
    all_addresses.add(center)

    names = dict(names or {})
    for covenant_id, symbol in (covenant_names or {}).items():
        names[covenant_entity(covenant_id)] = symbol
    nodes = []
    for addr in all_addresses:
        name = names.get(addr)
        nodes.append(
            GraphNode(
                id=addr,
                label=name if name else _truncate_address(addr),
                name=name,
                addr_type=_detect_addr_type(addr),
                balance=max(0, node_net_flow.get(addr, 0)),
                tx_count=node_tx_counts.get(addr, 0),
                is_center=(addr == center),
                patterns=sorted(node_patterns.get(addr, set())),
            )
        )

    edges = []
    for (source, target), data in edge_map.items():
        block_times = data["block_times"]
        is_change = source == target
        edges.append(
            GraphEdge(
                id=f"{source}->{target}",
                source=source,
                target=target,
                total_amount=data["total_amount"],
                tx_count=data["tx_count"],
                tx_ids=data["tx_ids"],
                is_change=is_change,
                first_seen=min(block_times) if block_times else 0,
                last_seen=max(block_times) if block_times else 0,
                tx_types=dict(data["tx_types"]),
            )
        )

    tx_summaries.sort(key=lambda t: t.block_time, reverse=True)

    return AddressGraph(
        center=center,
        nodes=nodes,
        edges=edges,
        transactions=tx_summaries,
        tx_total=tx_total,
        tx_loaded=len(transactions),
        krc20_tokens=krc20_tokens,
        covenants=_summarize_covenants(tx_summaries),
        center_deltas=center_deltas,
    )
