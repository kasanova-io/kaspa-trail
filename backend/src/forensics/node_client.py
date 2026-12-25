# ABOUTME: Reads balances and unspent outputs from our own Kaspa node over wRPC JSON.
# ABOUTME: Every method returns None when the node cannot answer, so callers use the REST API.

import asyncio
import json
import logging
import os
import time
from collections.abc import Callable
from typing import Any

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

logger = logging.getLogger(__name__)

NODE_URL = os.getenv("KASPA_NODE_URL", "")
NODE_TIMEOUT = 5.0
STATUS_TTL = 60.0
MAX_MESSAGE = 4 * 1024 * 1024  # about 10,000 unspent outputs


class NodeClient:
    def __init__(self, url: str = NODE_URL):
        self._url = url
        self._slots = asyncio.Semaphore(4)
        self._status: tuple[float, bool] = (0.0, False)

    async def _ask(self, method: str, params: dict, read: Callable[[dict], Any]) -> Any | None:
        """Send one request and read its answer. None when the node gives no usable answer."""
        try:
            async with (
                asyncio.timeout(NODE_TIMEOUT),
                self._slots,
                connect(self._url, max_size=MAX_MESSAGE, close_timeout=1) as socket,
            ):
                await socket.send(json.dumps({"id": 1, "method": method, "params": params}))
                while (answer := json.loads(await socket.recv())).get("id") != 1:
                    pass
            if answer.get("error"):
                raise ValueError(answer["error"])
            return read(answer["params"])
        except TimeoutError:
            self._status = (0.0, False)  # check the node again before the next request
            logger.warning("Kaspa node did not answer %s in time", method)
        except OSError as exc:
            self._status = (time.monotonic(), False)
            logger.warning("Kaspa node connection failed: %s", exc)
        except (WebSocketException, ValueError, KeyError, TypeError, AttributeError) as exc:
            logger.warning("Kaspa node gave no usable answer to %s: %r", method, exc)
        return None

    async def _ready(self) -> bool:
        """Use the node only when it follows mainnet, is in sync and indexes addresses."""
        if not self._url:
            return False
        checked, ready = self._status
        if checked and time.monotonic() - checked < STATUS_TTL:
            return ready
        fields = ("networkId", "isSynced", "hasUtxoIndex")
        info = await self._ask("getServerInfo", {}, lambda p: [p.get(f) for f in fields])
        ready = bool(info) and info[0] == "mainnet" and bool(info[1] and info[2])
        if info and not ready:
            logger.warning("Kaspa node is not used: %s", dict(zip(fields, info)))
        self._status = (time.monotonic(), ready)
        return ready

    async def get_balance(self, address: str) -> int | None:
        if not await self._ready():
            return None
        return await self._ask(
            "getBalanceByAddress", {"address": address}, lambda p: int(p["balance"])
        )

    async def get_unspent(self, address: str) -> list[dict[str, Any]] | None:
        """Unspent outputs as {tx_id, index, amount, daa_score}."""
        if not await self._ready():
            return None
        return await self._ask(
            "getUtxosByAddresses",
            {"addresses": [address]},
            lambda p: [
                {
                    "tx_id": entry["outpoint"]["transactionId"],
                    "index": int(entry["outpoint"].get("index") or 0),
                    "amount": int(entry["utxoEntry"]["amount"]),
                    "daa_score": int(entry["utxoEntry"]["blockDaaScore"]),
                }
                for entry in p["entries"]
            ],
        )

    async def get_times(self, daa_scores: list[int]) -> list[int] | None:
        """Estimated time (unix ms) of each DAA score."""
        if not daa_scores:
            return []
        times = await self._ask(
            "getDaaScoreTimestampEstimate",
            {"daaScores": daa_scores},
            lambda p: [int(t) for t in p["timestamps"]],
        )
        return times if times and len(times) == len(daa_scores) else None
