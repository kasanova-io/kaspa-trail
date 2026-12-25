# ABOUTME: FastAPI application for Kaspa forensics API.
# ABOUTME: Exposes endpoints for address lookup, graph generation, pricing, and KNS resolution.

import asyncio
import logging
import math
import os
import re
from collections import defaultdict
from contextlib import asynccontextmanager
from typing import Literal

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from forensics.cache import TTLCache
from forensics.covenants import (
    covenant_actions,
    covenant_ids,
    covenant_step,
    is_covenant_entity,
)
from forensics.graph_builder import build_address_graph
from forensics.kaspa_client import (
    KaspaClient,
    KasplexClient,
    KccClient,
    KnsClient,
    KnsResponseError,
    retry_after_seconds,
)
from forensics.models import (
    AddressDetails,
    AddressGraph,
    AddressInfo,
    CovenantLineage,
    CovenantStateRef,
    CovenantStep,
    DomainHolding,
    PricePoint,
    TokenHolding,
    TransactionCovenants,
    UnspentPayment,
)
from forensics.node_client import NodeClient
from forensics.price import PriceClient

logger = logging.getLogger(__name__)

KASPA_ADDRESS_RE = re.compile(r"^kaspa:[a-z0-9]{61,63}$")
KNS_DOMAIN_RE = re.compile(r"^[a-z0-9\-]+\.kas$")
NAME_WAIT_SECONDS = 3.0  # names are optional, so they must not hold up the payments
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
DEFAULT_TX_LIMIT = 500
MAX_TX_LIMIT = 500
# A state address normally sees two transactions: the one that funds it and the one that spends it.
STATE_TX_LIMIT = 10
NOT_USED = "This transaction does not use that covenant"
# Larger addresses would make the node send tens of megabytes.
MAX_UNSPENT_TX_COUNT = 20_000
_tx_counts = TTLCache(default_ttl=60.0, max_size=500)
# One list of unspent outputs at a time, because each can take megabytes.
_unspent_slot = asyncio.Semaphore(1)
UNSPENT_WAIT_SECONDS = 10.0  # waiting for the slot included

client: KaspaClient
kns_client: KnsClient
kasplex_client: KasplexClient
kcc_client: KccClient
price_client: PriceClient
node_client = NodeClient()
address_names: dict[str, str] = {}
NAMES_RETRY_SECONDS = 60.0


async def _load_address_names() -> None:
    """Load the public names. The provider can refuse at the start, so try until it answers."""
    global address_names
    while True:
        try:
            address_names = await client.get_address_names()
            logger.info("Loaded %d address names", len(address_names))
            return
        except Exception as exc:
            logger.warning("Address names are not loaded, trying again: %r", exc)
            await asyncio.sleep(NAMES_RETRY_SECONDS)


@asynccontextmanager
async def lifespan(app: FastAPI):
    global client, kns_client, kasplex_client, kcc_client, price_client
    client = KaspaClient()
    kns_client = KnsClient()
    kasplex_client = KasplexClient()
    kcc_client = KccClient()
    price_client = PriceClient()
    names_task = asyncio.create_task(_load_address_names())
    yield
    names_task.cancel()
    await client.close()
    await kns_client.close()
    await kasplex_client.close()
    await kcc_client.close()
    await price_client.close()


app = FastAPI(
    title="Kaspa Forensics",
    description="Address graph analysis for the Kaspa blockchain",
    version="0.2.0",
    lifespan=lifespan,
)

_cors_origins = os.getenv("CORS_ORIGINS", "http://localhost:3000,http://localhost:3001")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in _cors_origins.split(",")],
    allow_methods=["GET"],
    allow_headers=["*"],
)


@app.exception_handler(httpx.HTTPStatusError)
async def upstream_status_error(request: Request, exc: httpx.HTTPStatusError):
    logger.warning("Upstream %s returned %d", exc.request.url.host, exc.response.status_code)
    if exc.response.status_code == 429:
        delay = retry_after_seconds(exc.response.headers.get("Retry-After"))
        wait = max(1, math.ceil(delay)) if delay is not None else 30
        minutes = math.ceil(wait / 60)
        wait_text = f"{wait} seconds" if wait <= 60 else f"{minutes} minutes"
        return JSONResponse(
            status_code=503,
            headers={"Retry-After": str(wait)},
            content={"detail": f"The Kaspa data limit is reached. Try again in {wait_text}."},
        )
    return JSONResponse(
        status_code=503,
        content={"detail": "The Kaspa data provider is not available. Try again in a minute."},
    )


@app.exception_handler(httpx.RequestError)
async def upstream_request_error(request: Request, exc: httpx.RequestError):
    logger.warning("Upstream %s failed: %s", exc.request.url.host, type(exc).__name__)
    return JSONResponse(
        status_code=504 if isinstance(exc, httpx.TimeoutException) else 503,
        content={"detail": "Could not reach the Kaspa data provider. Try again in a minute."},
    )


def _validate_address(address: str) -> None:
    if not KASPA_ADDRESS_RE.match(address):
        raise HTTPException(status_code=400, detail="Invalid Kaspa address format")


@app.get("/api/health")
async def health():
    return {"status": "ok", "known_names": len(address_names)}


class ResolveResponse(BaseModel):
    address: str
    domain: str


@app.get("/api/resolve/{domain}", response_model=ResolveResponse)
async def resolve_domain(domain: str):
    """Resolve a .kas domain to its owner address."""
    domain = domain.lower()
    if not KNS_DOMAIN_RE.match(domain):
        raise HTTPException(status_code=400, detail="Invalid KNS domain format")
    try:
        address = await kns_client.resolve_domain(domain)
        if address is not None and not KASPA_ADDRESS_RE.fullmatch(address):
            raise KnsResponseError
    except KnsResponseError as exc:
        raise HTTPException(
            status_code=503,
            detail="The .kas name lookup is not available. Try again, or enter a Kaspa address.",
        ) from exc
    if address is None:
        raise HTTPException(status_code=404, detail=f"Domain {domain} not found")
    return ResolveResponse(address=address, domain=domain)


@app.get("/api/address/{address}/info", response_model=AddressInfo)
async def get_address_info(address: str):
    _validate_address(address)
    balance, count_data = await asyncio.gather(_balance(address), client.get_tx_count(address))
    return AddressInfo(
        address=address,
        balance=balance,
        tx_count=count_data["total"],
    )


async def _history(address: str) -> tuple[int, int | None, int | None]:
    """Transaction count, and the times of the first and last transaction."""
    count = (await client.get_tx_count(address))["total"]
    if not count:
        return 0, None, None
    first, last = await asyncio.gather(
        client.get_full_transactions(address, limit=1, offset=count - 1, total=count),
        client.get_full_transactions(address, limit=1, offset=0, total=count),
    )
    return (
        count,
        first[0].get("block_time") if first else None,
        last[0].get("block_time") if last else None,
    )


async def _balance(address: str) -> int:
    """Balance from our node, or from the REST API when the node cannot answer."""
    balance = await node_client.get_balance(address)
    return balance if balance is not None else (await client.get_balance(address))["balance"]


@app.get("/api/address/{address}/unspent", response_model=list[UnspentPayment])
async def get_unspent_payments(address: str):
    """Amounts the address still holds, by transaction. Change is included.

    Empty when our node is not available.
    """
    _validate_address(address)
    total = _tx_counts.get(address)
    if total is None:
        total = (await client.get_tx_count(address))["total"]
        _tx_counts.set(address, total)
    if total > MAX_UNSPENT_TX_COUNT:
        return []
    try:
        async with asyncio.timeout(UNSPENT_WAIT_SECONDS), _unspent_slot:
            outputs = await node_client.get_unspent(address)
            times = (
                await node_client.get_times([o["daa_score"] for o in outputs]) if outputs else None
            )
            if not times:
                return []
            payments: dict[str, UnspentPayment] = {}
            for output, when in zip(outputs, times):
                payment = payments.setdefault(
                    output["tx_id"], UnspentPayment(tx_id=output["tx_id"], time=when, amount=0)
                )
                payment.amount += output["amount"]
            return sorted(payments.values(), key=lambda p: p.time, reverse=True)
    except TimeoutError:
        return []


async def _names_within(addresses: list[str], seconds: float) -> dict[str, str]:
    """Names found in the given time. The client keeps them, so a repeat request finds more."""
    names: dict[str, str] = {}
    task = asyncio.create_task(kns_client.get_primary_names_batch(addresses, names))
    await asyncio.wait({task}, timeout=seconds)
    task.cancel()
    return dict(names)


@app.get("/api/address/{address}/graph", response_model=AddressGraph)
async def get_address_graph(
    address: str,
    tx_limit: int = Query(default=DEFAULT_TX_LIMIT, ge=1, le=MAX_TX_LIMIT),
    tx_offset: int = Query(default=0, ge=0),
):
    """Build address interaction graph. Supports progressive loading via tx_limit/tx_offset."""
    _validate_address(address)
    count_data = await client.get_tx_count(address)
    tx_total = count_data["total"]
    _tx_counts.set(address, tx_total)

    # The page is not cut to the count: a payment that arrives in between moves the oldest row down.
    all_transactions = (
        await client.get_full_transactions(
            address, limit=tx_limit, offset=tx_offset, total=tx_total
        )
        if tx_offset < tx_total
        else []
    )
    if tx_offset:
        # Counted after the page, so a payment that arrives in between cannot hide an old one.
        tx_total = (await client.get_tx_count(address))["total"]

    times = [tx["block_time"] for tx in all_transactions if tx.get("block_time")]
    krc20_ops = (
        await kasplex_client.get_operations(address, min(times), max(times)) if times else {}
    )

    # Build P2SH address → full op mapping from reveal transactions.
    # Reveals spend FROM P2SH addresses; commits send TO them.
    # Maps P2SH address → full op value (e.g. "krc20:mint:KSNV") so commits
    # can be attributed to specific tokens and operations.
    p2sh_op: dict[str, str] = {}

    def _extract_p2sh_mappings(tx: dict) -> None:
        """Extract P2SH address → op mappings from a reveal transaction."""
        tx_id = tx.get("transaction_id", "").lower()
        op_value = krc20_ops.get(tx_id)
        if not op_value:
            return
        for inp in tx.get("inputs") or []:
            addr = inp.get("previous_outpoint_address", "")
            if addr.startswith(("kaspa:p", "kaspatest:p")):
                p2sh_op[addr] = op_value

    # Extract mapping from reveals already in the loaded set
    for tx in all_transactions:
        _extract_p2sh_mappings(tx)

    # Collect P2SH output addresses from loaded commits that still need attribution
    unmatched_p2sh: set[str] = set()
    for tx in all_transactions:
        for out in tx.get("outputs") or []:
            addr = out.get("script_public_key_address", "")
            if out.get("covenant_id"):
                continue  # a covenant state is never a token commit
            if addr.startswith(("kaspa:p", "kaspatest:p")) and addr not in p2sh_op:
                unmatched_p2sh.add(addr)

    # Fetch missing reveals incrementally, stopping once all P2SH outputs are matched.
    if unmatched_p2sh:
        loaded_tx_ids = {
            tx["transaction_id"].lower() for tx in all_transactions if "transaction_id" in tx
        }
        missing_reveals = [tid for tid in krc20_ops if tid not in loaded_tx_ids]
        if missing_reveals:
            batch_size = 100
            for i in range(0, len(missing_reveals), batch_size):
                batch = missing_reveals[i : i + batch_size]
                reveal_txs = await client.get_transactions_by_hash(batch)
                for tx in reveal_txs:
                    _extract_p2sh_mappings(tx)
                    tx_id = tx.get("transaction_id", "").lower()
                    op_value = krc20_ops.get(tx_id)
                    if op_value:
                        for inp in tx.get("inputs") or []:
                            addr = inp.get("previous_outpoint_address", "")
                            if addr in unmatched_p2sh:
                                unmatched_p2sh.discard(addr)
                if not unmatched_p2sh:
                    break

    has_covenants = any(covenant_ids(tx) for tx in all_transactions)
    covenant_names = await kcc_client.get_covenant_names() if has_covenants else {}

    graph = build_address_graph(
        address,
        all_transactions,
        tx_total=tx_total,
        names=address_names,
        krc20_ops=krc20_ops,
        p2sh_op=p2sh_op,
        covenant_names=covenant_names,
    )

    # Enrich nodes with KNS primary names (for addresses that don't already have a name)
    unnamed_addresses = [n.id for n in graph.nodes if not n.name and not is_covenant_entity(n.id)]
    if unnamed_addresses:
        value: dict[str, int] = defaultdict(int)
        for edge in graph.edges:
            value[edge.source] += edge.total_amount
            value[edge.target] += edge.total_amount
        unnamed_addresses.sort(key=lambda a: value[a], reverse=True)
        kns_names = await _names_within(unnamed_addresses, NAME_WAIT_SECONDS)
        for node in graph.nodes:
            if not node.name and node.id in kns_names:
                node.name = kns_names[node.id]
                node.label = kns_names[node.id]

    return graph


@app.get("/api/address/{address}/details", response_model=AddressDetails)
async def get_address_details(address: str):
    """Fetch detailed address info: balance, tx timestamps, KNS domains, KRC20 tokens."""
    _validate_address(address)

    domains_incomplete = False

    async def optional_domain_info(lookup, fallback):
        nonlocal domains_incomplete
        try:
            return await lookup(address)
        except (httpx.HTTPError, KnsResponseError):
            domains_incomplete = True
            return fallback

    tokens_incomplete = False

    async def optional_tokens():
        nonlocal tokens_incomplete
        try:
            return await kasplex_client.get_token_balances(address)
        except (httpx.HTTPError, ValueError):
            tokens_incomplete = True
            return []

    async def balance_and_history():
        """The balance can come from our node, so a provider limit must not hide it."""
        held = await node_client.get_balance(address)
        try:
            return (
                held if held is not None else (await client.get_balance(address))["balance"],
                *await _history(address),
            )
        except httpx.HTTPError:
            if held is None:
                raise
            return held, None, None, None

    # Fetch everything concurrently
    (
        (balance, tx_count, first_tx_time, last_tx_time),
        primary_name,
        (domains_raw, partial_page),
        tokens_raw,
    ) = await asyncio.gather(
        balance_and_history(),
        optional_domain_info(kns_client.get_primary_name, None),
        optional_domain_info(kns_client.get_domains_by_owner, ([], True)),
        optional_tokens(),
    )

    return AddressDetails(
        address=address,
        balance=balance,
        tx_count=tx_count,
        first_tx_time=first_tx_time,
        last_tx_time=last_tx_time,
        primary_domain=primary_name,
        domains_incomplete=domains_incomplete or partial_page,
        tokens_incomplete=tokens_incomplete,
        domains=[DomainHolding(name=d["name"], status=d["status"]) for d in domains_raw],
        tokens=[
            TokenHolding(tick=t["tick"], balance=t["balance"], decimals=t["decimals"])
            for t in tokens_raw
        ],
    )


@app.get("/api/transaction/{tx_id}/covenants", response_model=TransactionCovenants)
async def get_transaction_covenants(tx_id: str):
    """List the covenants a transaction touches."""
    tx_id = tx_id.lower()
    if not HASH_RE.match(tx_id):
        raise HTTPException(status_code=400, detail="Invalid transaction ID format")
    tx = (await client.find_transactions([tx_id])).get(tx_id)
    names = await kcc_client.get_covenant_names()
    if tx is None:
        if tx_id in names:
            raise HTTPException(
                status_code=404,
                detail=f"This is the {names[tx_id]} covenant ID. "
                f"Enter a transaction ID that uses {names[tx_id]} to trace it.",
            )
        raise HTTPException(
            status_code=404,
            detail="No transaction has this ID. If it is a covenant ID, "
            "enter a transaction that uses the covenant.",
        )
    if tx.get("is_accepted") is False:
        raise HTTPException(
            status_code=404, detail="This transaction was not accepted by the network."
        )
    return TransactionCovenants(
        tx_id=tx_id, block_time=tx.get("block_time") or 0, covenants=covenant_actions(tx, names)
    )


def _uses_covenant(tx: dict | None, covenant_id: str) -> bool:
    """True for an accepted transaction that spends or creates outputs of this covenant."""
    return bool(tx) and tx.get("is_accepted") is not False and covenant_id in covenant_ids(tx)


async def _older_steps(
    covenant_id: str, start: list[str], limit: int
) -> tuple[list[CovenantStep], list[str], list[str]]:
    """Follow spent covenant outputs back toward genesis."""
    steps: list[CovenantStep] = []
    missing: list[str] = []
    seen: set[str] = set()
    queue = start
    while queue and len(steps) < limit:
        batch, queue = queue[: limit - len(steps)], queue[limit - len(steps) :]
        seen.update(batch)
        found = await client.find_transactions(batch)
        for tx_id in batch:
            tx = found.get(tx_id)
            if tx is not None and tx_id in start and not _uses_covenant(tx, covenant_id):
                raise HTTPException(status_code=404, detail=NOT_USED)
            if not _uses_covenant(tx, covenant_id):
                missing.append(tx_id)
                continue
            step = covenant_step(tx, covenant_id)
            steps.append(step)
            queue += [
                ref.tx_id for ref in step.inputs if ref.tx_id not in seen and ref.tx_id not in queue
            ]
        queue = list(dict.fromkeys(queue))
    return steps, queue, missing


async def _held(address: str, refs: list[CovenantStateRef]) -> set[tuple[str, int]] | None:
    """Which of these outputs our node lists as unspent. None when it cannot answer."""
    try:
        async with asyncio.timeout(UNSPENT_WAIT_SECONDS), _unspent_slot:
            outputs = await node_client.get_unspent(address)
            if outputs is None:
                return None
            return {(o["tx_id"], o["index"]) for o in outputs} & {(r.tx_id, r.index) for r in refs}
    except TimeoutError:
        return None


async def _newer_steps(
    covenant_id: str, start: list[CovenantStateRef], limit: int
) -> tuple[list[CovenantStep], list[str], list[str]]:
    """Follow covenant outputs forward to the transactions that spend them."""
    steps: list[CovenantStep] = []
    unspent: list[str] = []
    unresolved: list[str] = []
    seen: set[str] = set()
    queue = list(start)
    requests = 0
    while queue and requests < limit:
        # Outputs of one address need only one look at that address.
        address = queue[0].address
        refs = [r for r in queue if r.address == address]
        queue = [r for r in queue if r.address != address]
        requests += 1
        held = await _held(address, refs)
        spent = [r for r in refs if held is None or (r.tx_id, r.index) not in held]
        unspent += [f"{r.tx_id}:{r.index}" for r in refs if r not in spent]
        if not spent:
            continue
        txs = [
            tx
            for tx in await client.get_state_transactions(address, STATE_TX_LIMIT)
            if tx.get("is_accepted")
        ]
        for ref in spent:
            spender = next(
                (
                    tx
                    for tx in txs
                    if any(
                        i.get("previous_outpoint_hash") == ref.tx_id
                        and int(i.get("previous_outpoint_index") or 0) == ref.index
                        for i in tx.get("inputs") or []
                    )
                ),
                None,
            )
            if spender is None:
                # Without the node, "unspent" needs the full short history of the address.
                proven = (
                    held is None
                    and len(txs) < STATE_TX_LIMIT
                    and any(tx["transaction_id"] == ref.tx_id for tx in txs)
                )
                (unspent if proven else unresolved).append(f"{ref.tx_id}:{ref.index}")
            elif spender["transaction_id"] not in seen:
                seen.add(spender["transaction_id"])
                step = covenant_step(spender, covenant_id)
                steps.append(step)
                queue += step.outputs
    return steps, unspent, unresolved


async def _covenant_states(covenant_id: str, refs: list[str]) -> list[CovenantStateRef]:
    """Look up covenant outputs given as "tx:index"."""
    found = await client.find_transactions(list(dict.fromkeys(r.split(":")[0] for r in refs)))
    states = {
        f"{o.tx_id}:{o.index}": o
        for tx in found.values()
        if _uses_covenant(tx, covenant_id)
        for o in covenant_step(tx, covenant_id).outputs
    }
    known = [states[r] for r in refs if r in states]
    if found and not known:
        raise HTTPException(status_code=404, detail=NOT_USED)
    return known


@app.get("/api/covenant/{covenant_id}/lineage", response_model=CovenantLineage)
async def get_covenant_lineage(
    covenant_id: str,
    tx_id: list[str] = Query(default=[], max_length=20),
    state: list[str] = Query(default=[], max_length=20),
    direction: Literal["older", "newer"] = "older",
    limit: int = Query(default=10, ge=1, le=25),
):
    """Trace a covenant back from transactions, or forward from "tx:index" output states."""
    covenant_id = covenant_id.lower()
    start = [t.lower() for t in tx_id]
    refs = [r.lower() for r in state]
    valid_refs = all(re.fullmatch(r"[0-9a-f]{64}:\d{1,10}", r) for r in refs)
    if not HASH_RE.match(covenant_id) or not all(HASH_RE.match(t) for t in start) or not valid_refs:
        raise HTTPException(status_code=400, detail="Invalid covenant or transaction ID format")
    if not (start if direction == "older" else refs):
        raise HTTPException(status_code=400, detail="Give a starting point for this direction")

    unspent: list[str] = []
    unresolved: list[str] = []
    older: list[str] = []
    missing: list[str] = []
    if direction == "older":
        steps, older, missing = await _older_steps(covenant_id, start, limit)
    else:
        states = await _covenant_states(covenant_id, refs)
        steps, unspent, unresolved = await _newer_steps(covenant_id, states, limit)
        found = {f"{s.tx_id}:{s.index}" for s in states}
        unresolved += [r for r in refs if r not in found]
    steps.sort(key=lambda s: s.block_time)
    names = await kcc_client.get_covenant_names()
    return CovenantLineage(
        covenant_id=covenant_id,
        name=names.get(covenant_id),
        steps=steps,
        older=older,
        unspent=unspent,
        unresolved=unresolved,
        missing=missing,
    )


@app.get("/api/price/range", response_model=list[PricePoint])
async def get_price_range(
    from_ts: int = Query(..., description="Start timestamp in unix ms"),
    to_ts: int = Query(..., description="End timestamp in unix ms"),
):
    """Get historical KAS/USD prices for a time range."""
    max_range_ms = 365 * 24 * 60 * 60 * 1000  # 1 year
    if to_ts <= from_ts or to_ts - from_ts > max_range_ms:
        raise HTTPException(status_code=400, detail="Invalid or excessive price range")
    prices = await price_client.get_price_range(from_ts, to_ts)
    return [PricePoint(timestamp=ts, price_usd=p) for ts, p in prices]


@app.get("/api/price/current")
async def get_current_price():
    """Get current KAS/USD price."""
    price = await price_client.get_current_price()
    if price is None:
        raise HTTPException(status_code=503, detail="Price unavailable")
    return {"price_usd": price}
