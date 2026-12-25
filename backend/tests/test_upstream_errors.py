"""Exercise real clients and API routes with controlled upstream HTTP responses."""

import re
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from unittest.mock import AsyncMock

import httpx
import pytest

from forensics import main
from forensics.kaspa_client import KaspaClient, KasplexClient, KnsClient, retry_after_seconds

ADDRESS = "kaspa:qq3jlzhdke9vrelzlp2pjhy7pgfqnqj4290j5mex9sxpxg08pc60vaz7z6lds"
API = "https://kaspa.test"
COUNT_URL = f"{API}/addresses/{ADDRESS}/transactions-count"


@pytest.fixture
async def clients(monkeypatch):
    kaspa = KaspaClient(API)
    kns = KnsClient("https://kns.test")
    kasplex = KasplexClient("https://kasplex.test")
    monkeypatch.setattr(main, "client", kaspa, raising=False)
    monkeypatch.setattr(main, "kns_client", kns, raising=False)
    monkeypatch.setattr(main, "kasplex_client", kasplex, raising=False)
    yield kaspa
    await kaspa.close()
    await kns.close()
    await kasplex.close()


@pytest.fixture
def sleep(monkeypatch):
    sleep = AsyncMock()
    monkeypatch.setattr("forensics.kaspa_client.asyncio.sleep", sleep)
    return sleep


async def get_route(path):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://forensics.test"
    ) as client:
        return await client.get(path)


async def test_new_address_graph_recovers_from_rate_limit(clients, httpx_mock, sleep):
    httpx_mock.add_response(url=COUNT_URL, status_code=429, headers={"Retry-After": "1"})
    httpx_mock.add_response(url=COUNT_URL, json={"total": 0})
    httpx_mock.add_response(
        url=f"https://kasplex.test/v1/krc20/oplist?address={ADDRESS}&limit=50",
        json={"result": []},
    )
    httpx_mock.add_response(url=f"https://kns.test/api/v1/primary-name/{ADDRESS}", status_code=404)

    response = await get_route(f"/api/address/{ADDRESS}/graph?tx_limit=100")

    assert response.status_code == 200
    graph = response.json()
    assert graph["center"] == ADDRESS
    assert graph["tx_total"] == graph["tx_loaded"] == 0
    assert graph["transactions"] == graph["edges"] == []
    assert len(graph["nodes"]) == 1
    assert graph["nodes"][0]["id"] == ADDRESS
    sleep.assert_awaited_once_with(1.0)


async def test_persistent_rate_limit_is_visible_not_empty_graph(clients, httpx_mock, sleep):
    for _ in range(3):
        httpx_mock.add_response(url=COUNT_URL, status_code=429)

    response = await get_route(f"/api/address/{ADDRESS}/graph")

    assert response.status_code == 503
    assert response.headers["Retry-After"] == "30"
    assert response.json()["detail"] == "The Kaspa data limit is reached. Try again in 30 seconds."
    assert "tx_total" not in response.json()
    assert [call.args[0] for call in sleep.await_args_list] == [0.5, 1.0]


async def test_long_cooldown_is_not_retried_early(clients, httpx_mock, sleep):
    httpx_mock.add_response(url=COUNT_URL, status_code=429, headers={"Retry-After": "120"})

    response = await get_route(f"/api/address/{ADDRESS}/graph")

    assert response.status_code == 503
    assert response.headers["Retry-After"] == "120"
    assert "2 minutes" in response.json()["detail"]
    sleep.assert_not_awaited()


@pytest.mark.parametrize("status", [404, 500, 502])
async def test_other_upstream_errors_are_not_retried_or_treated_as_empty(
    clients, httpx_mock, sleep, status
):
    httpx_mock.add_response(url=COUNT_URL, status_code=status, text="private upstream error")

    response = await get_route(f"/api/address/{ADDRESS}/graph")

    assert response.status_code == 503
    assert "not available" in response.json()["detail"]
    assert "private upstream error" not in response.text
    sleep.assert_not_awaited()


@pytest.mark.parametrize("error,status", [(httpx.ReadTimeout, 504), (httpx.ConnectError, 503)])
async def test_transport_errors_have_readable_json(clients, httpx_mock, error, status):
    httpx_mock.add_exception(error("upstream failure"), url=COUNT_URL)

    response = await get_route(f"/api/address/{ADDRESS}/graph")

    assert response.status_code == status
    assert "Could not reach" in response.json()["detail"]


@pytest.mark.parametrize(
    "method,path,payload",
    [
        ("get_balance", f"/addresses/{ADDRESS}/balance", {"balance": 0}),
        ("get_tx_count", f"/addresses/{ADDRESS}/transactions-count", {"total": 0}),
        (
            "get_full_transactions",
            f"/addresses/{ADDRESS}/full-transactions?limit=50&offset=0&resolve_previous_outpoints=light",
            [],
        ),
    ],
)
async def test_address_reads_share_retry_handling(
    clients, httpx_mock, sleep, method, path, payload
):
    httpx_mock.add_response(url=API + path, status_code=429, headers={"Retry-After": "invalid"})
    httpx_mock.add_response(url=API + path, json=payload)

    assert await getattr(clients, method)(ADDRESS) == payload
    sleep.assert_awaited_once_with(0.5)


async def test_transaction_page_failure_does_not_leave_unawaited_enrichment(clients, httpx_mock):
    httpx_mock.add_response(url=COUNT_URL, json={"total": 1})
    httpx_mock.add_response(
        url=f"{API}/addresses/{ADDRESS}/full-transactions?limit=500&offset=0&resolve_previous_outpoints=light",
        status_code=429,
        headers={"Retry-After": "60"},
    )

    response = await get_route(f"/api/address/{ADDRESS}/graph")

    assert response.status_code == 503
    assert "60 seconds" in response.json()["detail"]


def test_retry_after_http_date():
    value = format_datetime(datetime.now(timezone.utc) + timedelta(seconds=120), usegmt=True)
    assert 118 <= retry_after_seconds(value) <= 120


@pytest.mark.parametrize("value", [None, "", "garbage", "-1", "NaN", "inf", "9" * 400])
def test_invalid_retry_after_uses_fallback(value):
    assert retry_after_seconds(value) is None


@pytest.mark.parametrize(
    "status,body",
    [
        (200, "<html>Unavailable</html>"),
        (404, "<html>Unknown route</html>"),
        (200, '{"success":false,"message":"maintenance"}'),
        (200, '{"success":true,"data":[]}'),
        (200, '{"success":true,"data":{"owner":"unknown"}}'),
        (200, '{"success":true,"data":{"owner":"' + ADDRESS + '","asset":"different.kas"}}'),
        (200, '{"success":true,"data":{"owner":"' + ADDRESS + '"}}'),
        (200, '{"success":true,"data":{"asset":"fixture.kas","owner":"unknown"}}'),
        (200, '{"success":true,"data":null}'),
        (200, '{"success":false,"error":"Primary name not found"}'),
        (502, "unavailable"),
    ],
)
async def test_kns_outage_is_not_an_absent_domain(clients, httpx_mock, status, body):
    httpx_mock.add_response(
        url="https://kns.test/api/v1/fixture.kas/owner", status_code=status, text=body
    )
    response = await get_route("/api/resolve/fixture.kas")
    assert response.status_code == 503
    assert "not available" in response.json()["detail"].lower()
    assert "<html>" not in response.json()["detail"]


async def test_kns_valid_owner_and_verified_absence(clients, httpx_mock):
    url = "https://kns.test/api/v1/fixture.kas/owner"
    httpx_mock.add_response(
        url=url, json={"success": True, "data": {"asset": "fixture.kas", "owner": ADDRESS}}
    )
    httpx_mock.add_response(url=url, json={"success": False, "error": "Domain not found"})
    assert (await get_route("/api/resolve/Fixture.kas")).json() == {
        "domain": "fixture.kas",
        "address": ADDRESS,
    }
    assert (await get_route("/api/resolve/fixture.kas")).status_code == 404


@pytest.mark.parametrize(
    "failure",
    [
        "primary",
        "domains",
        "both",
        "wrong_primary",
        "blank",
        "wrong_owner",
        "inscription",
        "partial",
        "neither",
    ],
)
async def test_optional_kns_failure_preserves_details(clients, httpx_mock, failure):
    httpx_mock.add_response(url=COUNT_URL, json={"total": 0})
    httpx_mock.add_response(url=f"{API}/addresses/{ADDRESS}/balance", json={"balance": 100})
    httpx_mock.add_response(
        url=f"https://kasplex.test/v1/krc20/address/{ADDRESS}/tokenlist", json={"result": []}
    )
    primary = f"https://kns.test/api/v1/primary-name/{ADDRESS}"
    domains = f"https://kns.test/api/v1/assets?owner={ADDRESS}&type=domain"
    if failure in ("primary", "both"):
        httpx_mock.add_response(url=primary, text="<html>Registrar</html>")
    else:
        httpx_mock.add_response(
            url=primary,
            json={
                "success": True,
                "data": {
                    "ownerAddress": "elsewhere" if failure == "wrong_primary" else ADDRESS,
                    "domain": {"fullName": " " if failure == "blank" else "fixture.kas"},
                },
            },
        )
    if failure in ("domains", "both"):
        httpx_mock.add_exception(httpx.ConnectError("offline"), url=domains)
    else:
        httpx_mock.add_response(
            url=domains,
            json={
                "success": True,
                "data": {
                    "assets": [
                        {
                            "asset": "fixture.kas",
                            "owner": "elsewhere" if failure == "wrong_owner" else ADDRESS,
                            "isDomain": failure != "inscription",
                        }
                    ],
                    "pagination": {"totalItems": 2 if failure == "partial" else 1},
                },
            },
        )
    response = await get_route(f"/api/address/{ADDRESS}/details")
    assert response.status_code == 200
    details = response.json()
    assert details["balance"] == 100
    assert details["domains_incomplete"] is (failure != "neither")
    assert details["primary_domain"] == (
        None if failure in ("primary", "both", "wrong_primary", "blank") else "fixture.kas"
    )
    assert details["domains"] == (
        []
        if failure in ("domains", "both", "wrong_owner", "inscription")
        else [{"name": "fixture.kas", "status": "default"}]
    )


@pytest.mark.parametrize("status", [200, 404])
async def test_absent_primary_name_is_not_an_outage(clients, httpx_mock, status):
    httpx_mock.add_response(
        url=f"https://kns.test/api/v1/primary-name/{ADDRESS}",
        status_code=status,
        json={"success": False, "error": "Primary name not found"},
    )
    assert await main.kns_client.get_primary_name(ADDRESS) is None


async def test_balance_from_our_node_survives_a_provider_limit(clients, httpx_mock, monkeypatch):
    class Node:
        async def get_balance(self, address):
            return 77

    monkeypatch.setattr(main, "node_client", Node())
    httpx_mock.add_response(url=COUNT_URL, status_code=429, headers={"Retry-After": "300"})
    httpx_mock.add_response(
        url=f"https://kasplex.test/v1/krc20/address/{ADDRESS}/tokenlist", status_code=500
    )
    httpx_mock.add_response(url=f"https://kns.test/api/v1/primary-name/{ADDRESS}", status_code=404)
    httpx_mock.add_response(
        url=re.compile(r"https://kns\.test/api/v1/assets.*"),
        json={"success": True, "data": {"assets": []}},
    )
    body = (await get_route(f"/api/address/{ADDRESS}/details")).json()
    assert body["balance"] == 77
    assert body["first_tx_time"] is None
    assert body["tokens_incomplete"] is True


async def test_a_page_with_a_pending_transaction_is_kept_for_a_short_time(clients, httpx_mock):
    kept = []
    clients._page_cache.set = lambda key, value, ttl=None: kept.append(ttl)
    for accepted in (True, False):
        httpx_mock.add_response(
            url=re.compile(r".*/full-transactions.*"),
            json=[{"transaction_id": "a", "is_accepted": accepted, "inputs": [], "outputs": []}],
        )
        await clients.get_full_transactions(ADDRESS, limit=100, total=1)
    assert kept == [None, 60.0]


async def test_names_are_asked_once(httpx_mock):
    kns = KnsClient("https://kns.test")
    httpx_mock.add_response(
        url=f"https://kns.test/api/v1/primary-name/{ADDRESS}",
        status_code=404,
        json={"success": False, "error": "Primary name not found"},
    )
    assert await kns.get_primary_names_batch([ADDRESS]) == {}
    assert await kns.get_primary_names_batch([ADDRESS]) == {}
    assert len(httpx_mock.get_requests()) == 1
    await kns.close()
