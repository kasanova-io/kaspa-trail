# ABOUTME: Tests that the public address names load even when the provider refuses at the start.
# ABOUTME: Without a retry, a restart during a rate limit would leave every address unnamed.

import asyncio

from forensics import main


def test_names_are_requested_again_after_a_failure(monkeypatch):
    answers = [RuntimeError("limit"), {"kaspa:qtest": "Kraken"}]

    class Provider:
        async def get_address_names(self):
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

    monkeypatch.setattr(main, "client", Provider(), raising=False)
    monkeypatch.setattr(main, "address_names", {})
    monkeypatch.setattr(main, "NAMES_RETRY_SECONDS", 0)
    asyncio.run(main._load_address_names())
    assert main.address_names == {"kaspa:qtest": "Kraken"}
    assert answers == []
