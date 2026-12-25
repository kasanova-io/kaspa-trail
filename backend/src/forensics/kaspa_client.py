# ABOUTME: Async HTTP clients for Kaspa REST API, KNS API, and Kasplex API.
# ABOUTME: Fetches address data, transactions, known names, KNS domains, and KRC20 tokens.

import asyncio
import logging
import math
import os
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import httpx

from forensics.cache import TTLCache
from forensics.covenants import covenant_ids

logger = logging.getLogger(__name__)

KASPA_API_BASE = os.getenv("KASPA_API_URL", "https://api.kaspa.org")
KNS_API_BASE = os.getenv("KNS_API_URL", "https://api.knsdomains.org/mainnet")
KASPLEX_API_BASE = os.getenv("KASPLEX_API_URL", "https://api.kasplex.org")
KCC_API_BASE = os.getenv("KCC_API_URL", "https://kcc-api-production.up.railway.app")
REQUEST_TIMEOUT = float(os.getenv("REQUEST_TIMEOUT", "30.0"))


TX_CACHE_TTL = 3600.0  # 1 hour — confirmed transactions are immutable
PAGE_CACHE_TTL = 300.0
PENDING_CACHE_TTL = 60.0  # a page with a transaction that is not accepted yet
NAME_CACHE_TTL = 3600.0
TOKEN_PAGE = 50
KCC_CACHE_TTL = 3600.0  # 1 hour — tokens are registered rarely
KCC_RETRY_TTL = 60.0  # after a failed registry request
OPLIST_CACHE_TTL = 300.0  # 5 min — new ops may appear for active addresses
OPS_MAX_PAGES = 50
OPS_WAIT_SECONDS = 10.0
OPS_BEFORE_MS = 3_600_000  # the list is not strictly in time order
OPS_AFTER_MS = 86_400_000  # a reveal can come later than its commit
RATE_LIMIT_RETRIES = 2
MAX_RETRY_DELAY = 5.0


def retry_after_seconds(value: str | None) -> float | None:
    """Read Retry-After without shortening an upstream cooldown."""
    if not value:
        return None
    if value.isascii() and value.isdigit():
        delay = float(value)
        return delay if math.isfinite(delay) else None
    try:
        retry_at = parsedate_to_datetime(value)
        if retry_at.tzinfo is None:
            return None
        return max(0.0, (retry_at - datetime.now(timezone.utc)).total_seconds())
    except (ValueError, TypeError, OverflowError):
        return None


class KaspaClient:
    def __init__(self, base_url: str = KASPA_API_BASE):
        self._base_url = base_url
        self._client = httpx.AsyncClient(base_url=base_url, timeout=REQUEST_TIMEOUT)
        self._tx_cache = TTLCache(default_ttl=TX_CACHE_TTL, max_size=5000)
        # A page can hold 500 transactions, so only a few are kept.
        self._page_cache = TTLCache(default_ttl=PAGE_CACHE_TTL, max_size=20)

    async def _get(self, path: str, **kwargs) -> httpx.Response:
        return await self._request("GET", path, **kwargs)

    async def _request(self, method: str, path: str, **kwargs) -> httpx.Response:
        for attempt in range(RATE_LIMIT_RETRIES + 1):
            resp = await self._client.request(method, path, **kwargs)
            if resp.status_code != 429 or attempt == RATE_LIMIT_RETRIES:
                resp.raise_for_status()
                return resp
            delay = retry_after_seconds(resp.headers.get("Retry-After"))
            if delay is None:
                delay = 0.5 * 2**attempt
            if delay > MAX_RETRY_DELAY:
                # Let the caller retry later instead of holding the request open
                # or retrying before the provider's stated cooldown expires.
                resp.raise_for_status()
            await asyncio.sleep(delay)
        raise AssertionError("Unreachable retry state")

    async def get_balance(self, address: str) -> dict:
        resp = await self._get(f"/addresses/{address}/balance")
        return resp.json()

    async def get_tx_count(self, address: str) -> dict:
        resp = await self._get(f"/addresses/{address}/transactions-count")
        return resp.json()

    async def get_full_transactions(
        self,
        address: str,
        limit: int = 50,
        offset: int = 0,
        total: int | None = None,
    ) -> list[dict]:
        # A new payment moves every offset, so a page is only valid for one transaction count.
        cache_key = f"txs:{address}:{total}:{limit}:{offset}"
        pages = self._page_cache if limit > 1 else self._tx_cache
        cached = pages.get(cache_key) if total is not None else None
        if cached is not None:
            return cached
        resp = await self._get(
            f"/addresses/{address}/full-transactions",
            params={
                "limit": limit,
                "offset": offset,
                "resolve_previous_outpoints": "light",
            },
        )
        result = resp.json()
        if result and total is not None:
            settled = all(tx.get("is_accepted") for tx in result)
            pages.set(cache_key, result, ttl=None if settled else PENDING_CACHE_TTL)
        for tx in result:
            # Lineage tracing looks these up by ID.
            if covenant_ids(tx):
                self._remember(tx)
        return result

    def _remember(self, tx: dict) -> None:
        """Keep an accepted transaction. One that is not accepted yet can still change."""
        if tx.get("is_accepted"):
            self._tx_cache.set(f"tx:{tx['transaction_id'].lower()}", tx)

    async def get_state_transactions(self, address: str, limit: int) -> list[dict]:
        """Newest transactions of a covenant state address. Not cached: it can be spent next."""
        resp = await self._get(
            f"/addresses/{address}/full-transactions",
            params={"limit": limit, "resolve_previous_outpoints": "light"},
        )
        return resp.json()

    async def find_transactions(self, tx_ids: list[str]) -> dict[str, dict]:
        """Fetch transactions by ID and report upstream failures to the caller."""
        found = {}
        for tx_id in tx_ids:
            cached = self._tx_cache.get(f"tx:{tx_id}")
            if cached is not None:
                found[tx_id] = cached
        missing = [t for t in tx_ids if t not in found]
        if missing:
            resp = await self._request(
                "POST",
                "/transactions/search",
                json={"transactionIds": missing},
                params={"resolve_previous_outpoints": "light"},
            )
            for tx in resp.json():
                tx_id = tx["transaction_id"].lower()
                self._remember(tx)
                found[tx_id] = tx
        return found

    async def get_transactions_by_hash(self, tx_ids: list[str]) -> list[dict]:
        """Fetch full transaction data for specific transaction hashes.

        Uses the /transactions/search endpoint for batch retrieval.
        Results are cached individually.
        """
        uncached: list[str] = []
        results: dict[str, dict] = {}

        for tx_id in tx_ids:
            key = tx_id.lower()
            cached = self._tx_cache.get(f"tx:{key}")
            if cached is not None:
                results[key] = cached
            else:
                uncached.append(tx_id)

        if uncached:
            # Kaspa API accepts POST /transactions/search with list of tx IDs.
            # Batch in chunks of 100 to avoid 422 errors from the API.
            batch_size = 100
            for i in range(0, len(uncached), batch_size):
                batch = uncached[i : i + batch_size]
                try:
                    resp = await self._client.post(
                        "/transactions/search",
                        json={"transactionIds": batch},
                        params={"resolve_previous_outpoints": "light"},
                    )
                    resp.raise_for_status()
                    for tx in resp.json():
                        tid = tx.get("transaction_id", "")
                        if tid:
                            key = tid.lower()
                            self._remember(tx)
                            results[key] = tx
                except Exception:
                    logger.warning(
                        "Failed to fetch batch of %d transactions by hash",
                        len(batch),
                        exc_info=True,
                    )

        return [results[tid.lower()] for tid in tx_ids if tid.lower() in results]

    async def get_address_names(self) -> dict[str, str]:
        """Fetch all known address names. Returns {address: name} mapping."""
        resp = await self._get("/addresses/names")
        entries = resp.json()
        return {e["address"]: e["name"] for e in entries if "address" in e and "name" in e}

    async def close(self):
        await self._client.aclose()


class KnsResponseError(Exception):
    """The registrar did not return a usable answer."""


class KnsClient:
    def __init__(self, base_url: str = KNS_API_BASE):
        self._client = httpx.AsyncClient(base_url=base_url, timeout=REQUEST_TIMEOUT)
        self._names = TTLCache(default_ttl=NAME_CACHE_TTL, max_size=20_000)  # "" means no name
        self._name_slots = asyncio.Semaphore(20)  # shared by all visitors

    async def _data(self, path: str, *, absent: str | None = None, **kwargs) -> dict | None:
        response = await self._client.get(path, **kwargs)
        if response.status_code not in (200, 404):
            response.raise_for_status()
            raise KnsResponseError
        try:
            body = response.json()
        except ValueError as exc:
            raise KnsResponseError from exc
        if not isinstance(body, dict):
            raise KnsResponseError
        data = body.get("data")
        if (
            absent is not None
            and body.get("success") is False
            and body.get("error") == absent
            and data is None
        ):
            return None
        if (
            response.status_code != 200
            or body.get("success") is not True
            or not isinstance(data, dict)
        ):
            raise KnsResponseError
        return data

    async def resolve_domain(self, domain: str) -> str | None:
        """Only an explicit empty result means no owner."""
        data = await self._data(f"/api/v1/{domain}/owner", absent="Domain not found")
        if data is None:
            return None
        asset = data.get("asset")
        if (
            not isinstance(asset, str)
            or asset.lower() != domain
            or not isinstance(data.get("owner"), str)
        ):
            raise KnsResponseError
        return data["owner"]

    async def get_primary_name(self, address: str) -> str | None:
        data = await self._data(f"/api/v1/primary-name/{address}", absent="Primary name not found")
        if data is None:
            return None
        if data.get("ownerAddress") != address:
            raise KnsResponseError
        if "domain" in data and data["domain"] is None:
            return None
        domain = data.get("domain")
        if (
            not isinstance(domain, dict)
            or not isinstance(domain.get("fullName"), str)
            or not domain["fullName"].strip()
        ):
            raise KnsResponseError
        return domain["fullName"]

    async def get_primary_names_batch(
        self, addresses: list[str], results: dict[str, str] | None = None
    ) -> dict[str, str]:
        """Fetch primary names for multiple addresses concurrently.
        Returns {address: "name.kas"} for addresses that have primary names.
        Pass `results` to read the names that are ready before all lookups finish.
        """
        results = {} if results is None else results

        async def fetch_one(addr: str):
            name = self._names.get(addr)
            if name is None:
                async with self._name_slots:
                    name = await self.get_primary_name(addr) or ""
                self._names.set(addr, name)
            if name:
                results[addr] = name

        await asyncio.gather(*(fetch_one(a) for a in addresses), return_exceptions=True)
        return results

    async def get_domains_by_owner(self, address: str) -> tuple[list[dict], bool]:
        """Return verified domain rows and whether the response is partial."""
        data = await self._data("/api/v1/assets", params={"owner": address, "type": "domain"})
        if data is None or not isinstance(data.get("assets"), list):
            raise KnsResponseError
        domains = []
        for item in data["assets"]:
            if (
                not isinstance(item, dict)
                or not isinstance(item.get("asset"), str)
                or not item["asset"].strip()
                or item.get("owner") != address
                or item.get("isDomain") is not True
                or not isinstance(item.get("status", "default"), str)
            ):
                raise KnsResponseError
            domains.append({"name": item["asset"], "status": item.get("status", "default")})
        pagination = data.get("pagination")
        total = pagination.get("totalItems") if isinstance(pagination, dict) else None
        return domains, type(total) is not int or total != len(domains)

    async def close(self):
        await self._client.aclose()


class KasplexClient:
    def __init__(self, base_url: str = KASPLEX_API_BASE):
        self._client = httpx.AsyncClient(base_url=base_url, timeout=REQUEST_TIMEOUT)
        self._ops_cache = TTLCache(default_ttl=OPLIST_CACHE_TTL, max_size=200)

    async def get_token_balances(self, address: str) -> list[dict]:
        """Get KRC20 token balances for an address."""
        result: list[dict] = []
        params: dict[str, str] = {}
        for _ in range(10):
            resp = await self._client.get(f"/v1/krc20/address/{address}/tokenlist", params=params)
            resp.raise_for_status()
            data = resp.json()
            page = data.get("result") or []
            result += page
            # The cursor is also set on the last page, so a short page is what ends the list.
            if len(page) < TOKEN_PAGE or not data.get("next"):
                break
            params = {"next": data["next"]}
        return [
            {
                "tick": t.get("tick", ""),
                "balance": t.get("balance", "0"),
                "decimals": int(t.get("dec", "0")),
            }
            for t in result
            if int(t.get("balance", "0")) > 0
        ]

    async def get_operations(self, address: str, since: int, until: int) -> dict[str, str]:
        """KRC20 operations of a period (unix ms) as {reveal_tx_hash: "krc20:op:tick"}.

        The list is newest first, so pages are read only until they are older than the period.
        """
        cache_key = f"ops:{address}"
        # Operations by hash as (label, time), the next cursor, and the time reached.
        ops, cursor, reached = self._ops_cache.get(cache_key) or ({}, "", math.inf)
        since -= OPS_BEFORE_MS
        until += OPS_AFTER_MS
        try:
            async with asyncio.timeout(OPS_WAIT_SECONDS):
                for _ in range(OPS_MAX_PAGES):
                    if reached < since or cursor is None:
                        break
                    params: dict[str, str | int] = {"address": address, "limit": 50}
                    if cursor:
                        params["next"] = cursor
                    resp = await self._client.get("/v1/krc20/oplist", params=params)
                    resp.raise_for_status()
                    data = resp.json()
                    page = data.get("result") or []
                    ops = dict(ops)
                    for item in page:
                        hash_rev, op, tick = (item.get(k) or "" for k in ("hashRev", "op", "tick"))
                        when = int(item.get("mtsAdd") or until)
                        reached = min(reached, when)
                        if hash_rev and op:
                            label = f"krc20:{op}" + (f":{tick}" if tick else "")
                            ops[hash_rev.lower()] = (label, when)
                    cursor = (data.get("next") or None) if page else None
                    self._ops_cache.set(cache_key, (ops, cursor, reached))
                else:
                    logger.warning("KRC20 operations of %s are not all read", address[:20])
        except Exception:
            logger.warning("Failed to fetch KRC20 ops for %s", address[:20], exc_info=True)
        return {h: label for h, (label, when) in ops.items() if since <= when <= until}

    async def close(self):
        await self._client.aclose()


class KccClient:
    """Names of registered KCC20 tokens. Covenants work without it."""

    def __init__(self, base_url: str = KCC_API_BASE):
        self._client = httpx.AsyncClient(base_url=base_url, timeout=min(REQUEST_TIMEOUT, 5.0))
        self._cache = TTLCache(default_ttl=KCC_CACHE_TTL, max_size=1)

    async def get_covenant_names(self) -> dict[str, str]:
        """Return {covenant_id: symbol}, or an empty mapping when unavailable."""
        cached = self._cache.get("names")
        if cached is not None:
            return cached
        try:
            resp = await self._client.get("/v1/tokens")
            resp.raise_for_status()
            names = {t["covenantId"].lower(): t["symbol"] for t in resp.json()["tokens"]}
            self._cache.set("names", names)
            return names
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
            logger.warning("KCC token registry unavailable", exc_info=True)
            self._cache.set("names", {}, ttl=KCC_RETRY_TTL)
            return {}

    async def close(self):
        await self._client.aclose()
