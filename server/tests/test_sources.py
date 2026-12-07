# -*- coding: utf-8 -*-
"""自定义聚合 Hub 的单测：用 MockTransport 模拟远程清单，不连数据库/网络。"""

from __future__ import annotations

import asyncio

import httpx
import pytest
from agentscope.app.hub import HubError

from agent_platform.hubs.custom import CustomMCPHub, CustomSkillHub


def _source(name: str, url: str, kind: str = "mcp") -> dict:
    return {
        "id": f"src_{name}",
        "kind": kind,
        "name": name,
        "display_name": name,
        "url": url,
        "headers": {},
    }


def _fake_sources(monkeypatch, hub, sources: list[dict]) -> None:
    async def _load(kind: str) -> list[dict]:
        assert kind == hub_kind(hub)
        return sources

    monkeypatch.setattr(hub, "_load_sources", _load)


def hub_kind(hub) -> str:
    return "mcp" if isinstance(hub, CustomMCPHub) else "skill"


def _mcp_transport() -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        host = request.url.host
        if host == "alpha.test":
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "name": "weather",
                            "display_name": "Weather",
                            "description": "forecast service",
                            "url": "https://alpha.test/mcp",
                            "transport": "streamable-http",
                        },
                        # 不支持 stdio，应被跳过。
                        {
                            "name": "local-only",
                            "url": "stdio://local",
                            "transport": "stdio",
                        },
                    ],
                },
            )
        if host == "beta.test":
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "name": "calc",
                            "display_name": "Calculator",
                            "description": "math",
                            "url": "https://beta.test/mcp",
                            "transport": "http",
                        },
                    ],
                },
            )
        return httpx.Response(500, text="upstream exploded")

    return httpx.MockTransport(handler)


def test_custom_mcp_hub_aggregates_and_skips_failed_source(monkeypatch):
    hub = CustomMCPHub(transport=_mcp_transport())
    _fake_sources(
        monkeypatch,
        hub,
        [
            _source("alpha", "https://alpha.test/manifest.json"),
            _source("beta", "https://beta.test/manifest.json"),
            _source("broken", "https://broken.test/manifest.json"),
        ],
    )

    page = asyncio.run(hub.list_mcps("user"))

    ids = [card.id for card in page.cards]
    assert ids == ["alpha--weather", "beta--calc"]
    assert len(set(ids)) == len(ids)
    assert page.next_cursor is None

    card = asyncio.run(hub.get_mcp("user", "alpha--weather"))
    assert card.id == "alpha--weather"
    assert card.name == "weather"
    assert card.config_template.url == "https://alpha.test/mcp"


def test_custom_mcp_hub_filters_and_paginates(monkeypatch):
    hub = CustomMCPHub(transport=_mcp_transport())
    _fake_sources(
        monkeypatch,
        hub,
        [
            _source("alpha", "https://alpha.test/manifest.json"),
            _source("beta", "https://beta.test/manifest.json"),
        ],
    )

    filtered = asyncio.run(hub.list_mcps("user", q="weather"))
    assert [card.id for card in filtered.cards] == ["alpha--weather"]

    first = asyncio.run(hub.list_mcps("user", limit=1))
    assert len(first.cards) == 1
    assert first.next_cursor == "1"
    second = asyncio.run(hub.list_mcps("user", cursor="1", limit=1))
    assert len(second.cards) == 1
    assert second.next_cursor is None


def test_custom_mcp_hub_get_mcp_raises_on_unknown_card(monkeypatch):
    hub = CustomMCPHub(transport=_mcp_transport())
    _fake_sources(
        monkeypatch,
        hub,
        [_source("alpha", "https://alpha.test/manifest.json")],
    )

    with pytest.raises(KeyError):
        asyncio.run(hub.get_mcp("user", "alpha--missing"))


def test_custom_skill_hub_lists_and_streams_download(monkeypatch):
    payload = b"x" * (150 * 1024)  # 超过一个 64KiB 分块

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/manifest.json":
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "name": "my-skill",
                            "display_name": "My Skill",
                            "description": "does something",
                            "download_url": "https://skills.test/my-skill.zip",
                            "version": "1.0.0",
                            "author": "me",
                        },
                        # 缺少 download_url，应被跳过。
                        {"name": "no-archive", "display_name": "No Archive"},
                    ],
                },
            )
        return httpx.Response(200, content=payload)

    hub = CustomSkillHub(transport=httpx.MockTransport(handler))
    _fake_sources(
        monkeypatch,
        hub,
        [_source("catalog", "https://skills.test/manifest.json", kind="skill")],
    )

    page = asyncio.run(hub.list_skills("user"))
    assert [card.id for card in page.cards] == ["catalog--my-skill"]
    assert page.cards[0].metadata["download_url"] == "https://skills.test/my-skill.zip"

    async def download() -> tuple:
        archive = await hub.download("user", "catalog--my-skill")
        chunks = [chunk async for chunk in archive.stream]
        return archive, chunks

    archive, chunks = asyncio.run(download())
    assert archive.format == "zip"
    assert len(chunks) > 1
    assert b"".join(chunks) == payload


def test_custom_skill_hub_rejects_unsafe_download_url(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "items": [
                    {
                        "name": "evil",
                        "download_url": "file:///etc/passwd",
                    },
                ],
            },
        )

    hub = CustomSkillHub(transport=httpx.MockTransport(handler))
    _fake_sources(
        monkeypatch,
        hub,
        [_source("evil-src", "https://evil.test/manifest.json", kind="skill")],
    )

    with pytest.raises(HubError):
        asyncio.run(hub.download("user", "evil-src--evil"))
