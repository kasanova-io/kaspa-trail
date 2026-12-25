# ABOUTME: Tests covenant classification, net flows, genesis verification and lineage routes.
# ABOUTME: Uses real mainnet transactions (signature scripts removed) and synthetic edge cases.

import asyncio
import copy
import json
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from forensics import main
from forensics.covenants import (
    compute_covenant_id,
    covenant_actions,
    covenant_entity,
    net_flows,
    verify_genesis,
)
from forensics.graph_builder import build_address_graph
from forensics.kaspa_client import KaspaClient, KccClient

DONATION = "kaspa:qpy0rvs9mkfa66vnhre4dwsc4c0nu8jhvk0jlfzvq7x8pejjezpujpyrwecl6"
POOL_EXIT, SWAP, TOKEN = json.loads(
    (Path(__file__).parent / "covenant_transactions.json").read_text()
)
COVENANT = "ab" * 32
API = "https://kaspa.test"


def tx_id(n: int) -> str:
    return f"{n:064x}"


def tx(n, inputs, outputs, time=None):
    """inputs: (address, amount, covenant, prev_tx, prev_index); outputs: (address, amount, covenant)."""
    return {
        "transaction_id": tx_id(n),
        "block_time": time or n * 1000,
        "is_accepted": True,
        "inputs": [
            {
                "index": i,
                "previous_outpoint_address": a,
                "previous_outpoint_amount": amount,
                "covenant_id": c,
                "previous_outpoint_hash": tx_id(prev),
                "previous_outpoint_index": str(prev_index),
            }
            for i, (a, amount, c, prev, prev_index) in enumerate(inputs)
        ],
        "outputs": [
            {
                "index": i,
                "script_public_key_address": a,
                "amount": amount,
                "covenant_id": c,
                "covenant_authorizing_input": 0 if c else None,
                "script_public_key": "aa20" + f"{n:064x}" + "87",
            }
            for i, (a, amount, c) in enumerate(outputs)
        ],
    }


USER, STATE1, STATE2 = "kaspa:quser", "kaspa:pstate1", "kaspa:pstate2"


def genesis_tx():
    created = tx(1, [(USER, 1000, None, 90, 2)], [(STATE1, 400, COVENANT), (USER, 590, None)])
    real_id = compute_covenant_id(tx_id(90), 2, created["outputs"][:1])
    created["outputs"][0]["covenant_id"] = real_id
    return created, real_id


@pytest.mark.parametrize("sample", [SWAP, POOL_EXIT])
def test_covenant_payments_to_an_address_are_not_hidden(sample):
    graph = build_address_graph(DONATION, [sample], tx_total=1)
    assert len(graph.transactions) == 1
    summary = graph.transactions[0]
    assert summary.tx_type == "covenant:transition"
    assert summary.net > 0
    assert sum(f.amount for f in summary.flows if f.target == DONATION) == summary.net


def test_carried_pool_value_is_not_counted_as_a_payment():
    pool = max(SWAP["inputs"], key=lambda i: i["previous_outpoint_amount"])
    assert pool["previous_outpoint_amount"] > 70_000 * 10**8
    moved = [f for f in net_flows(SWAP, DONATION) if f.source != f.target]
    assert sum(f.amount for f in moved) < 200 * 10**8


def test_covenant_states_collapse_into_one_node():
    graph = build_address_graph(DONATION, [SWAP], tx_total=1)
    covenant_nodes = {n.id for n in graph.nodes if n.addr_type == "covenant"}
    assert covenant_nodes == {covenant_entity(c.covenant_id) for c in graph.covenants}
    assert len(covenant_nodes) == 2
    assert not [n for n in graph.nodes if n.addr_type == "p2sh"]


def test_registered_token_name_is_used():
    covenant_id = next(o["covenant_id"] for o in TOKEN["outputs"] if o["covenant_id"])
    graph = build_address_graph(
        DONATION, [TOKEN], tx_total=1, covenant_names={covenant_id: "CRUMBS"}
    )
    assert graph.transactions[0].tx_type == "covenant:transition:CRUMBS"
    assert graph.covenants[0].name == "CRUMBS"
    assert covenant_entity(covenant_id) in {n.id for n in graph.nodes if n.name == "CRUMBS"}


def test_actions():
    genesis, covenant_id = genesis_tx()
    moved = tx(2, [(STATE1, 400, covenant_id, 1, 0)], [(STATE2, 390, covenant_id)])
    closed = tx(3, [(STATE2, 390, covenant_id, 2, 0)], [(USER, 380, None)])
    assert [covenant_actions(t)[0].action for t in (genesis, moved, closed)] == [
        "genesis",
        "transition",
        "close",
    ]


def test_genesis_id_is_verified_and_tampering_detected():
    genesis, covenant_id = genesis_tx()
    assert verify_genesis(genesis, covenant_id) is True
    forged = copy.deepcopy(genesis)
    forged["outputs"][0]["amount"] += 1
    assert verify_genesis(forged, covenant_id) is False
    genesis["outputs"][0].pop("script_public_key")
    assert verify_genesis(genesis, covenant_id) is None


def test_multiple_payers_do_not_inflate_the_total():
    payment = tx(
        5, [("kaspa:qa", 100, None, 1, 0), ("kaspa:qb", 301, None, 2, 0)], [(DONATION, 400, None)]
    )
    graph = build_address_graph(DONATION, [payment], tx_total=1)
    assert sum(e.total_amount for e in graph.edges) == 400


def test_hidden_reveal_still_counts_toward_balance():
    reveal = tx(6, [("kaspa:pcommit", 500, None, 1, 0)], [(DONATION, 450, None)])
    graph = build_address_graph(DONATION, [reveal], tx_total=1)
    assert graph.transactions == []
    assert [d.net for d in graph.center_deltas] == [450]


@pytest.fixture
async def api(monkeypatch, httpx_mock):
    kaspa, kcc = KaspaClient(API), KccClient("https://kcc.test")
    monkeypatch.setattr(main, "client", kaspa, raising=False)
    monkeypatch.setattr(main, "kcc_client", kcc, raising=False)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://forensics.test"
    ) as client:
        yield client
    await kaspa.close()
    await kcc.close()


def registry(httpx_mock, tokens=()):
    httpx_mock.add_response(url="https://kcc.test/v1/tokens", json={"tokens": list(tokens)})


def state_url(state):
    return f"{API}/addresses/{state}/full-transactions?limit=10&resolve_previous_outpoints=light"


def search(httpx_mock, *txs):
    httpx_mock.add_response(
        url=f"{API}/transactions/search?resolve_previous_outpoints=light", json=list(txs)
    )


async def test_lineage_reaches_verified_genesis(api, httpx_mock):
    genesis, covenant_id = genesis_tx()
    moved = tx(2, [(STATE1, 400, covenant_id, 1, 0)], [(STATE2, 390, covenant_id)])
    search(httpx_mock, moved)
    search(httpx_mock, genesis)
    registry(httpx_mock, [{"covenantId": covenant_id, "symbol": "TEST"}])

    body = (await api.get(f"/api/covenant/{covenant_id}/lineage?tx_id={tx_id(2)}")).json()

    assert body["name"] == "TEST"
    assert [s["action"] for s in body["steps"]] == ["genesis", "transition"]
    assert body["steps"][0]["id_verified"] is True
    assert body["older"] == []


async def test_lineage_limit_returns_where_to_continue(api, httpx_mock):
    _, covenant_id = genesis_tx()
    search(httpx_mock, tx(2, [(STATE1, 400, covenant_id, 1, 0)], [(STATE2, 390, covenant_id)]))
    registry(httpx_mock)
    body = (await api.get(f"/api/covenant/{covenant_id}/lineage?tx_id={tx_id(2)}&limit=1")).json()
    assert len(body["steps"]) == 1
    assert body["older"] == [tx_id(1)]


async def test_newer_lineage_finds_spender_and_unspent_state(api, httpx_mock):
    genesis, covenant_id = genesis_tx()
    moved = tx(2, [(STATE1, 400, covenant_id, 1, 0)], [(STATE2, 390, covenant_id)])
    search(httpx_mock, genesis)
    for state, txs in ((STATE1, [moved, genesis]), (STATE2, [moved])):
        httpx_mock.add_response(
            url=f"{API}/addresses/{state}/full-transactions?limit=10&resolve_previous_outpoints=light",
            json=txs,
        )
    registry(httpx_mock)
    path = f"/api/covenant/{covenant_id}/lineage?state={tx_id(1)}:0&direction=newer"
    body = (await api.get(path)).json()
    assert [s["tx_id"] for s in body["steps"]] == [tx_id(2)]
    assert body["unspent"] == [f"{tx_id(2)}:0"]
    assert body["unresolved"] == []


async def test_newer_lineage_needs_a_known_state(api, httpx_mock):
    genesis, covenant_id = genesis_tx()
    path = f"/api/covenant/{covenant_id}/lineage?direction=newer"
    assert (await api.get(path)).status_code == 400
    assert (await api.get(f"{path}&state=abc:0")).status_code == 400
    search(httpx_mock, genesis)
    assert (await api.get(f"{path}&state={tx_id(1)}:99")).status_code == 404


def test_searched_covenant_state_does_not_pay_its_own_covenant():
    state = next(
        i for i in POOL_EXIT["inputs"] if i.get("covenant_id") and i["previous_outpoint_amount"]
    )
    center = state["previous_outpoint_address"]
    covenant = f"covenant:{state['covenant_id']}"
    flows = net_flows(POOL_EXIT, center)
    assert all(covenant not in (f.source, f.target) for f in flows)
    moved = sum(f.amount for f in flows if f.source != f.target and f.source == center)
    assert 0 <= moved < state["previous_outpoint_amount"] / 10


async def test_transaction_lookup_distinguishes_covenant_id(api, httpx_mock):
    search(httpx_mock)
    registry(httpx_mock, [{"covenantId": COVENANT, "symbol": "NACHO"}])
    response = await api.get(f"/api/transaction/{COVENANT}/covenants")
    assert response.status_code == 404
    assert "NACHO covenant ID" in response.json()["detail"]


async def test_upstream_failure_is_not_reported_as_missing(api, httpx_mock):
    httpx_mock.add_response(status_code=429, headers={"Retry-After": "120"})
    response = await api.get(f"/api/transaction/{tx_id(1)}/covenants")
    assert response.status_code == 503


async def test_registry_failure_does_not_block_tracing(api, httpx_mock):
    genesis, covenant_id = genesis_tx()
    search(httpx_mock, genesis)
    httpx_mock.add_response(url="https://kcc.test/v1/tokens", status_code=500)
    response = await api.get(f"/api/covenant/{covenant_id}/lineage?tx_id={tx_id(1)}")
    assert response.status_code == 200
    assert response.json()["name"] is None


async def test_slow_names_do_not_hold_up_the_graph(monkeypatch):
    async def slow(addresses, results):
        results[addresses[0]] = "first.kas"
        await asyncio.sleep(30)

    monkeypatch.setattr(
        main, "kns_client", SimpleNamespace(get_primary_names_batch=slow), raising=False
    )
    assert await main._names_within(["a", "b"], 0.01) == {"a": "first.kas"}


def test_uncertain_payments_are_marked_and_never_exceed_what_a_payer_lost():
    mixed = tx(
        7,
        [("kaspa:qa", 3, None, 1, 0), ("kaspa:qb", 3, None, 2, 0), ("kaspa:qc", 3, None, 3, 0)],
        [("kaspa:qx", 5, None), ("kaspa:qy", 4, None)],
    )
    flows = net_flows(mixed)
    assert all(f.estimated for f in flows)
    for payer in ("kaspa:qa", "kaspa:qb", "kaspa:qc"):
        assert sum(f.amount for f in flows if f.source == payer) == 3
    assert sum(f.amount for f in flows if f.target == "kaspa:qx") == 5
    simple = tx(8, [("kaspa:qa", 9, None, 1, 0)], [("kaspa:qx", 5, None), ("kaspa:qy", 4, None)])
    assert not any(f.estimated for f in net_flows(simple))


async def test_rejected_transactions_are_not_covenant_history(api, httpx_mock):
    genesis, covenant_id = genesis_tx()
    moved = tx(2, [(STATE1, 400, covenant_id, 1, 0)], [(STATE2, 390, covenant_id)])
    genesis["is_accepted"] = False
    registry(httpx_mock)
    httpx_mock.add_response(method="POST", json=[moved])
    httpx_mock.add_response(method="POST", json=[genesis])
    page = (await api.get(f"/api/covenant/{covenant_id}/lineage?tx_id={tx_id(2)}")).json()
    assert [s["tx_id"] for s in page["steps"]] == [tx_id(2)]
    assert page["older"] == []
    assert page["missing"] == [tx_id(1)]
    # It can still be accepted later, so it is not cached.
    httpx_mock.add_response(method="POST", json=[genesis])
    response = await api.get(f"/api/transaction/{tx_id(1)}/covenants")
    assert response.status_code == 404
    assert "not accepted" in response.json()["detail"]


async def test_address_pages_are_only_reused_for_the_same_count(httpx_mock):
    kaspa = KaspaClient(API)
    httpx_mock.add_response(json=[{"transaction_id": "a"}])
    httpx_mock.add_response(json=[{"transaction_id": "b"}])
    first = await kaspa.get_full_transactions("kaspa:qa", limit=1, offset=0, total=5)
    assert await kaspa.get_full_transactions("kaspa:qa", limit=1, offset=0, total=5) == first
    assert await kaspa.get_full_transactions("kaspa:qa", limit=1, offset=0, total=6) != first
    await kaspa.close()


class FakeNode:
    def __init__(self, outputs):
        self.outputs = outputs

    async def get_balance(self, address):
        return sum(o["amount"] for o in self.outputs)

    async def get_unspent(self, address):
        return self.outputs

    async def get_times(self, scores):
        return [s * 100 for s in scores]


async def test_unspent_payments_come_from_our_node(api, httpx_mock, monkeypatch):
    outputs = [
        {"tx_id": "a", "index": 0, "amount": 5, "daa_score": 1},
        {"tx_id": "a", "index": 3, "amount": 2, "daa_score": 1},
        {"tx_id": "b", "index": 0, "amount": 9, "daa_score": 4},
    ]
    monkeypatch.setattr(main, "node_client", FakeNode(outputs))
    main._tx_counts.set(DONATION, 3)
    body = (await api.get(f"/api/address/{DONATION}/unspent")).json()
    assert body == [
        {"tx_id": "b", "time": 400, "amount": 9},
        {"tx_id": "a", "time": 100, "amount": 7},
    ]
    assert await main._balance(DONATION) == 16
    main._tx_counts.set(DONATION, main.MAX_UNSPENT_TX_COUNT + 1)
    assert (await api.get(f"/api/address/{DONATION}/unspent")).json() == []


async def test_node_decides_that_a_state_is_unspent_without_a_provider_request(
    api, httpx_mock, monkeypatch
):
    genesis, covenant_id = genesis_tx()
    search(httpx_mock, genesis)
    registry(httpx_mock)
    held = [{"tx_id": tx_id(1), "index": 0, "amount": 400, "daa_score": 1}]
    monkeypatch.setattr(main, "node_client", FakeNode(held))
    path = f"/api/covenant/{covenant_id}/lineage?direction=newer&state={tx_id(1)}:0"
    body = (await api.get(path)).json()
    assert body["unspent"] == [f"{tx_id(1)}:0"]
    assert body["unresolved"] == []


async def test_without_a_node_the_rest_api_answers(api, httpx_mock):
    httpx_mock.add_response(url=f"{API}/addresses/{DONATION}/balance", json={"balance": 12})
    assert await main._balance(DONATION) == 12


async def test_many_outputs_of_one_address_need_one_look(api, httpx_mock, monkeypatch):
    genesis, covenant_id = genesis_tx()
    split = tx(2, [(STATE1, 400, covenant_id, 1, 0)], [(STATE2, 10, covenant_id)] * 40)
    search(httpx_mock, genesis)
    httpx_mock.add_response(url=state_url(STATE1), json=[split, genesis])
    registry(httpx_mock)
    looks = []

    class Node(FakeNode):
        async def get_unspent(self, address):
            looks.append(address)
            return self.outputs

    held = [{"tx_id": tx_id(2), "index": i, "amount": 10, "daa_score": 1} for i in range(40)]
    monkeypatch.setattr(main, "node_client", Node(held))
    path = f"/api/covenant/{covenant_id}/lineage?direction=newer&limit=2&state={tx_id(1)}:0"
    body = (await api.get(path)).json()
    assert looks == [STATE1, STATE2]
    assert len(body["unspent"]) == 40


async def test_an_empty_history_does_not_prove_an_unspent_output(api, httpx_mock):
    genesis, covenant_id = genesis_tx()
    search(httpx_mock, genesis)
    httpx_mock.add_response(url=state_url(STATE1), json=[])
    registry(httpx_mock)
    path = f"/api/covenant/{covenant_id}/lineage?direction=newer&state={tx_id(1)}:0"
    body = (await api.get(path)).json()
    assert body["unspent"] == []
    assert body["unresolved"] == [f"{tx_id(1)}:0"]


async def test_a_transaction_the_provider_lacks_is_missing_not_wrong(api, httpx_mock):
    _, covenant_id = genesis_tx()
    search(httpx_mock)
    registry(httpx_mock)
    response = await api.get(f"/api/covenant/{covenant_id}/lineage?tx_id={tx_id(1)}")
    assert response.status_code == 200
    assert response.json()["missing"] == [tx_id(1)]


def test_a_missing_input_amount_makes_the_split_an_estimate():
    payment = tx(
        5, [("kaspa:qa", 100, None, 1, 0), ("kaspa:qb", 0, None, 2, 0)], [(USER, 396, None)]
    )
    payment["inputs"][1]["previous_outpoint_amount"] = None
    assert net_flows(payment) == []  # 100 sompi cannot pay 396
    payment["outputs"][0]["amount"] = 90
    assert [(f.source, f.amount, f.estimated) for f in net_flows(payment)] == [
        ("kaspa:qa", 90, True)
    ]
