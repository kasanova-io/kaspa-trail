"""Exercise the node client against a local WebSocket server."""

import asyncio
import json
from contextlib import asynccontextmanager

import pytest
from websockets.asyncio.server import serve

from forensics import node_client
from forensics.node_client import NodeClient

INFO = {"networkId": "mainnet", "isSynced": True, "hasUtxoIndex": True}
UTXO = {
    "outpoint": {"transactionId": "a", "index": 1},
    "utxoEntry": {"amount": 7, "blockDaaScore": 5},
}


@asynccontextmanager
async def node(answers):
    """A node that gives these answers by method. A missing method is never answered."""
    asked = []

    async def handle(socket):
        async for message in socket:
            request = json.loads(message)
            asked.append(request["method"])
            if request["method"] in answers:
                answer = {"id": request["id"], "params": answers[request["method"]]}
                await socket.send(json.dumps(answer))

    async with serve(handle, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        yield NodeClient(f"ws://127.0.0.1:{port}"), asked


async def test_reads_balance_and_outputs():
    answers = {
        "getServerInfo": INFO,
        "getBalanceByAddress": {"balance": 12},
        "getUtxosByAddresses": {"entries": [UTXO]},
    }
    async with node(answers) as (client, _):
        assert await client.get_balance("x") == 12
        assert await client.get_unspent("x") == [
            {"tx_id": "a", "index": 1, "amount": 7, "daa_score": 5}
        ]


@pytest.mark.parametrize("params", [None, {}, [], {"balance": None, "entries": None}])
async def test_unusable_answers_are_not_facts(params):
    answers = {
        "getServerInfo": INFO,
        "getBalanceByAddress": params,
        "getUtxosByAddresses": params,
    }
    async with node(answers) as (client, _):
        assert await client.get_balance("x") is None
        assert await client.get_unspent("x") is None


@pytest.mark.parametrize("info", [None, {**INFO, "isSynced": False}, {**INFO, "networkId": "x"}])
async def test_an_unsuitable_node_is_asked_once(info):
    async with node({"getServerInfo": info}) as (client, asked):
        assert await client.get_balance("x") is None
        assert await client.get_balance("x") is None
        assert asked == ["getServerInfo"]


async def test_a_silent_node_does_not_queue_visitors(monkeypatch):
    monkeypatch.setattr(node_client, "NODE_TIMEOUT", 0.2)
    async with node({}) as (client, _):
        async with asyncio.timeout(2):
            balances = await asyncio.gather(*(client.get_balance("x") for _ in range(12)))
        assert balances == [None] * 12


async def test_a_stopped_node_is_not_asked_again():
    client = NodeClient("ws://127.0.0.1:1")
    assert await client.get_balance("x") is None
    assert client._status[0] > 0
