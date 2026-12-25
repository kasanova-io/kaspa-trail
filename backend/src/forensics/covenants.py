# ABOUTME: Reads KIP-20 covenant bindings from transactions and traces covenant state across them.
# ABOUTME: Also computes net flows, so value held by a covenant is not mistaken for a payment.

import hashlib
import struct
from collections import defaultdict
from typing import Any

from forensics.models import CovenantAction, CovenantStateRef, CovenantStep, TxFlow

COVENANT_PREFIX = "covenant:"


def covenant_entity(covenant_id: str) -> str:
    """Graph identity of a covenant. Its P2SH address changes with every state."""
    return f"{COVENANT_PREFIX}{covenant_id}"


def is_covenant_entity(entity: str) -> bool:
    return entity.startswith(COVENANT_PREFIX)


def input_covenant_id(inp: dict[str, Any]) -> str | None:
    resolved = inp.get("previous_outpoint_resolved") or {}
    return inp.get("covenant_id") or resolved.get("covenant_id") or None


def _outputs(tx: dict) -> list[dict]:
    return tx.get("outputs") or []


def _inputs(tx: dict) -> list[dict]:
    return tx.get("inputs") or []


def covenant_ids(tx: dict) -> list[str]:
    """Covenants the transaction spends or creates, in first-seen order."""
    found = [input_covenant_id(i) for i in _inputs(tx)]
    found += [o.get("covenant_id") for o in _outputs(tx)]
    return list(dict.fromkeys(c for c in found if c))


def compute_covenant_id(outpoint_tx: str, outpoint_index: int, outputs: list[dict]) -> str:
    """Recompute a covenant ID from its genesis outpoint and authorized outputs (KIP-20)."""
    digest = hashlib.blake2b(digest_size=32, key=b"CovenantID")
    digest.update(bytes.fromhex(outpoint_tx) + struct.pack("<IQ", outpoint_index, len(outputs)))
    for out in outputs:
        script = bytes.fromhex(out["script_public_key"])
        # The API omits the script version. Every standard script uses version 0.
        digest.update(struct.pack("<IQHQ", out["index"], out["amount"], 0, len(script)) + script)
    return digest.hexdigest()


def verify_genesis(tx: dict, covenant_id: str) -> bool | None:
    """True/False when the ID can be recomputed, None when the data is incomplete."""
    outputs = [o for o in _outputs(tx) if o.get("covenant_id") == covenant_id]
    authorizing = {o.get("covenant_authorizing_input") for o in outputs}
    if len(authorizing) != 1:
        return None
    index = authorizing.pop()
    source = next((i for i in _inputs(tx) if i.get("index") == index), None)
    if source is None:
        return None
    try:
        expected = compute_covenant_id(
            source["previous_outpoint_hash"],
            int(source["previous_outpoint_index"]),
            sorted(outputs, key=lambda o: o["index"]),
        )
    except (KeyError, TypeError, ValueError, struct.error):
        return None
    return expected == covenant_id


def covenant_actions(tx: dict, names: dict[str, str] | None = None) -> list[CovenantAction]:
    """Describe what the transaction does to each covenant it touches."""
    names = names or {}
    actions = []
    for covenant_id in covenant_ids(tx):
        spent = [i for i in _inputs(tx) if input_covenant_id(i) == covenant_id]
        created = [o for o in _outputs(tx) if o.get("covenant_id") == covenant_id]
        if not spent:
            action = "genesis"
        elif created:
            action = "transition"
        else:
            action = "close"
        actions.append(
            CovenantAction(
                covenant_id=covenant_id,
                name=names.get(covenant_id),
                action=action,
                amount_in=sum(i.get("previous_outpoint_amount") or 0 for i in spent),
                amount_out=sum(o.get("amount") or 0 for o in created),
            )
        )
    return actions


def _split(total: int, weights: list[int]) -> list[int]:
    """Split an integer amount by weight. No part exceeds its weight unless the total does."""
    scale = sum(weights)
    parts = [total * w // scale for w in weights]
    rest = total - sum(parts)
    for i, weight in enumerate(weights):
        if rest and (parts[i] < weight or total > scale):
            parts[i] += 1
            rest -= 1
    return parts


def _totals(tx: dict, center: str) -> tuple[dict[str, int], dict[str, int]]:
    """Value spent and received by each participant."""
    states = [(i.get("previous_outpoint_address"), input_covenant_id(i)) for i in _inputs(tx)]
    states += [(o.get("script_public_key_address"), o.get("covenant_id")) for o in _outputs(tx)]
    own_covenants = {c for address, c in states if c and address == center}

    def entity(address: str | None, covenant_id: str | None) -> str | None:
        if covenant_id and covenant_id not in own_covenants:
            return covenant_entity(covenant_id)
        return center if covenant_id else address

    spent: dict[str, int] = defaultdict(int)
    received: dict[str, int] = defaultdict(int)
    for inp in _inputs(tx):
        who = entity(inp.get("previous_outpoint_address"), input_covenant_id(inp))
        if who:
            spent[who] += inp.get("previous_outpoint_amount") or 0
    for out in _outputs(tx):
        who = entity(out.get("script_public_key_address"), out.get("covenant_id"))
        if who:
            received[who] += out.get("amount") or 0
    return spent, received


def center_net(tx: dict, center: str) -> int:
    """Value the searched party gained or lost, without covenant value it carried forward."""
    spent, received = _totals(tx, center)
    return received.get(center, 0) - spent.get(center, 0)


def net_flows(tx: dict, center: str = "") -> list[TxFlow]:
    """Who paid whom in this transaction, after change and carried covenant value.

    A covenant is one participant under its ID. Value that returns to the same
    participant is reported as a flow to itself. The rest moves from participants
    that lost value to participants that gained it, in proportion to the loss.
    If the searched address is a state of a covenant, it stands for that covenant.
    """
    spent, received = _totals(tx, center)

    flows = [
        TxFlow(source=who, target=who, amount=min(amount, received[who]))
        for who, amount in spent.items()
        if min(amount, received.get(who, 0)) > 0
    ]
    payers = {w: a - received.get(w, 0) for w, a in spent.items() if a > received.get(w, 0)}
    if not payers and spent and not any(spent.values()):
        payers = dict.fromkeys(spent, 1)  # input amounts unavailable
    if not payers:
        return flows
    gains = {w: a - spent.get(w, 0) for w, a in received.items() if a > spent.get(w, 0)}
    incomplete = any(i.get("previous_outpoint_amount") is None for i in _inputs(tx))
    if incomplete and any(spent.values()) and sum(payers.values()) < sum(gains.values()):
        return flows  # the known payers did not supply this much, so the payer is unknown
    estimated = incomplete or (len(payers) > 1 and len(gains) > 1)
    left = dict(payers)
    for who, gained in gains.items():
        weights = left if sum(left.values()) >= gained else payers
        parts = dict(zip(weights, _split(gained, list(weights.values()))))
        for source, part in parts.items():
            left[source] = max(0, left[source] - part)
            if part > 0 and source != who:
                flows.append(TxFlow(source=source, target=who, amount=part, estimated=estimated))
    return flows


def center_delta(tx: dict, center: str) -> int:
    """Balance change of the searched address in this transaction."""
    gained = sum(
        o.get("amount") or 0 for o in _outputs(tx) if o.get("script_public_key_address") == center
    )
    lost = sum(
        i.get("previous_outpoint_amount") or 0
        for i in _inputs(tx)
        if i.get("previous_outpoint_address") == center
    )
    return gained - lost


def covenant_step(tx: dict, covenant_id: str) -> CovenantStep:
    """One transaction in a covenant's history."""
    action = next(a for a in covenant_actions(tx) if a.covenant_id == covenant_id)
    spent = [i for i in _inputs(tx) if input_covenant_id(i) == covenant_id]
    created = [o for o in _outputs(tx) if o.get("covenant_id") == covenant_id]
    entity = covenant_entity(covenant_id)
    return CovenantStep(
        tx_id=tx["transaction_id"],
        block_time=tx.get("block_time") or 0,
        action=action.action,
        amount_in=action.amount_in,
        amount_out=action.amount_out,
        inputs=[
            CovenantStateRef(
                tx_id=i["previous_outpoint_hash"],
                index=int(i["previous_outpoint_index"]),
                address=i.get("previous_outpoint_address") or "",
                amount=i.get("previous_outpoint_amount") or 0,
            )
            for i in spent
        ],
        outputs=[
            CovenantStateRef(
                tx_id=tx["transaction_id"],
                index=o["index"],
                address=o.get("script_public_key_address") or "",
                amount=o.get("amount") or 0,
            )
            for o in created
        ],
        flows=[f for f in net_flows(tx) if f.source != f.target and entity in (f.source, f.target)],
        other_covenants=[c for c in covenant_ids(tx) if c != covenant_id],
        id_verified=verify_genesis(tx, covenant_id) if action.action == "genesis" else None,
    )
