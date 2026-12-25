# ABOUTME: Tests that KRC20 operations are read only for the period of the loaded transactions.
# ABOUTME: The provider's list is newest first and can hold thousands of operations.

import asyncio

import httpx

from forensics.kaspa_client import KasplexClient

DAY = 86_400_000
NOW = 1_800_000_000_000


def client_with_pages(count: int):
    """One operation per hour, 50 on each page. Returns the client and its request log."""
    requests = []

    def answer(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params.get("next", 0))
        requests.append(page)
        rows = [
            {"hashRev": f"TX{n}", "op": "mint", "tick": "KASP", "mtsAdd": str(NOW - n * 3_600_000)}
            for n in range(page * 50, page * 50 + 50)
        ]
        return httpx.Response(
            200, json={"result": rows if page < count else [], "next": str(page + 1)}
        )

    client = KasplexClient()
    client._client = httpx.AsyncClient(
        base_url="https://tokens.test", transport=httpx.MockTransport(answer)
    )
    return client, requests


def test_reads_only_the_pages_of_the_period():
    client, requests = client_with_pages(100)
    ops = asyncio.run(client.get_operations("kaspa:qtest", NOW - DAY, NOW))
    assert requests == [0]
    assert ops["tx24"] == "krc20:mint:KASP"
    assert "tx26" not in ops


def test_an_older_period_continues_from_the_last_page():
    client, requests = client_with_pages(100)

    async def run():
        await client.get_operations("kaspa:qtest", NOW - DAY, NOW)
        return await client.get_operations("kaspa:qtest", NOW - 5 * DAY, NOW - 4 * DAY)

    ops = asyncio.run(run())
    assert requests == [0, 1, 2]
    assert "tx100" in ops
    assert "tx10" not in ops


def test_stops_at_the_end_of_the_list():
    client, requests = client_with_pages(2)
    ops = asyncio.run(client.get_operations("kaspa:qtest", 0, NOW))
    assert requests == [0, 1, 2]
    assert len(ops) == 100


def test_a_failed_list_gives_no_operations():
    client = KasplexClient()
    client._client = httpx.AsyncClient(
        base_url="https://tokens.test",
        transport=httpx.MockTransport(lambda _: httpx.Response(500)),
    )
    assert asyncio.run(client.get_operations("kaspa:qtest", 0, NOW)) == {}
