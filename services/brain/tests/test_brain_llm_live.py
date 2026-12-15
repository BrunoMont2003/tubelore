"""Opt-in live test of the real `claude` CLI (your login): set TUBELORE_LIVE_CLAUDE=1."""

import pytest
from tubelore_brain.llm import ClaudeCliClient

pytestmark = pytest.mark.live


async def test_claude_cli_live_roundtrip():
    client = ClaudeCliClient(timeout_s=120)
    text = await client.complete(
        model="cli:claude",
        messages=[
            {"role": "system", "content": "Reply with exactly one word."},
            {"role": "user", "content": "Say: pong"},
        ],
    )
    assert "pong" in text.lower()
