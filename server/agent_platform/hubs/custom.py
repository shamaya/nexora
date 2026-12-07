# -*- coding: utf-8 -*-
"""数据库驱动的自定义来源聚合 Hub。

管理员在「可视化来源管理」里维护的远程清单地址保存在
``resource_sources`` 表，本模块把其中启用中的来源聚合成 MCP 中心 /
技能中心里的一页卡片。来源配置在每次调用时从数据库读取，不缓存，
因此界面上的增删改立即生效。

远程清单格式（``GET <url>``，返回 JSON）：

MCP::

    {
      "items": [
        {
          "name": "weather",
          "display_name": "Weather",
          "description": "...",
          "url": "https://host/mcp",
          "transport": "streamable-http",
          "headers": {"X-Key": "..."}
        }
      ]
    }

    只接受 ``transport`` 为 ``streamable-http`` / ``streamable_http`` /
    ``http`` / ``sse`` 的条目；``sse`` 也映射成 :class:`HttpMCPConfig`。

Skill::

    {
      "items": [
        {
          "name": "my-skill",
          "display_name": "...",
          "description": "...",
          "download_url": "https://.../skill.zip",
          "version": "1.0.0",
          "author": "..."
        }
      ]
    }

卡片 id 形如 ``<来源名>--<条目名>``，保证跨来源唯一；单个来源请求失败
只跳过该来源，不影响整页。
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any, AsyncIterator
from urllib.parse import urlparse

import httpx
from agentscope.app.hub import (
    HubError,
    MCPCard,
    MCPHubBase,
    MCPHubPage,
    SkillArchive,
    SkillCard,
    SkillHubBase,
    SkillHubPage,
)
from agentscope.mcp import HttpMCPConfig

from .. import store

# 清单请求统一标识，部分注册表要求带 User-Agent。
_USER_AGENT = "nexora/1.0"

# 能通过 HTTP 直连的远程 MCP 传输类型。
_HTTP_TRANSPORTS = {"streamable-http", "streamable_http", "http", "sse"}

# 卡片 id 的来源名与条目名分隔符（来源名只含 [a-z0-9_-]，不会冲突）。
_ID_SEPARATOR = "--"

# 安装名要匹配模型侧工具名规则 [a-zA-Z0-9_-]+。
_SLUG_INVALID = re.compile(r"[^a-zA-Z0-9_-]+")

# 流式下载每块大小。
_CHUNK_SIZE = 64 * 1024

# 云元数据地址：即便允许内网来源，也不应被远程清单引导去访问。
_META_IPS = {"169.254.169.254", "fe80::ff:fe00:5"}


def _slugify(raw_name: str) -> str:
    """把清单里的名称清洗成可安装的名称。

    Args:
        raw_name (`str`):
            清单条目的 ``name``。

    Returns:
        `str`:
            只含 ``[a-zA-Z0-9_-]`` 的名称，空时回退为 ``"item"``。
    """
    slug = _SLUG_INVALID.sub("-", str(raw_name or "")).strip("-")
    return slug or "item"


def _parse_headers(raw: Any) -> dict[str, str]:
    """把数据库里的 headers 列解析成字典。

    Args:
        raw (`Any`):
            JSON 文本或已解析的字典。

    Returns:
        `dict[str, str]`:
            键值都是字符串的字典；非法内容按空字典处理。
    """
    if isinstance(raw, dict):
        data = raw
    else:
        try:
            data = json.loads(raw) if raw else {}
        except ValueError:
            data = {}
    if not isinstance(data, dict):
        return {}
    return {
        str(key): str(value)
        for key, value in data.items()
        if value is not None
    }


def _query_sources(kind: str) -> list[dict[str, Any]]:
    """同步读取启用中的来源（在 ``asyncio.to_thread`` 里执行）。

    Args:
        kind (`str`):
            ``mcp`` 或 ``skill``。

    Returns:
        `list[dict[str, Any]]`:
            来源配置行，``headers`` 已解析为字典。
    """
    rows = store.query(
        "SELECT id, kind, name, display_name, url, headers FROM resource_sources"
        " WHERE kind = ? AND enabled = 1 ORDER BY name",
        (kind,),
    )
    for row in rows:
        row["headers"] = _parse_headers(row.get("headers"))
    return rows


def _manifest_url_problem(url: str) -> str | None:
    """检查清单/下载地址的基础安全性。

    来源由管理员配置，允许指向内网；这里只拦非 http(s) 与云元数据地址。

    Args:
        url (`str`):
            待检查的地址。

    Returns:
        `str | None`:
            风险说明；合法时返回 ``None``。
    """
    parsed = urlparse(url or "")
    if parsed.scheme not in ("http", "https"):
        return "url must start with http:// or https://"
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return "url must include a host"
    if host in _META_IPS:
        return "url must not target a cloud metadata address"
    return None


async def _fetch_manifest(
    hub_id: str,
    source: dict[str, Any],
    transport: httpx.AsyncBaseTransport | None,
) -> list[dict[str, Any]]:
    """拉取一个来源的清单并取出 ``items``。

    Args:
        hub_id (`str`):
            调用方 Hub 的 id，用于构造 :class:`HubError`。
        source (`dict[str, Any]`):
            来源配置，至少包含 ``url`` 与 ``headers``。
        transport (`httpx.AsyncBaseTransport | None`):
            自定义传输层，测试时注入 ``httpx.MockTransport``。

    Returns:
        `list[dict[str, Any]]`:
            清单里的条目列表，非对象条目被忽略。

    Raises:
        `HubError`:
            网络异常、非成功状态码或响应不是合法 JSON 时。
    """
    headers = {"User-Agent": _USER_AGENT, "Accept": "application/json"}
    headers.update(source.get("headers") or {})

    try:
        async with httpx.AsyncClient(
            timeout=15,
            follow_redirects=True,
            transport=transport,
        ) as client:
            response = await client.get(source["url"], headers=headers)
    except httpx.HTTPError as exc:
        raise HubError(hub_id, 502, f"请求来源失败: {exc}") from exc

    if response.status_code >= 400:
        raise HubError(hub_id, response.status_code, response.text)

    try:
        payload = response.json()
    except ValueError as exc:
        raise HubError(
            hub_id,
            response.status_code,
            "来源返回的内容不是合法 JSON",
        ) from exc

    items = payload.get("items") if isinstance(payload, dict) else None
    return [item for item in items or [] if isinstance(item, dict)]


class CustomMCPHub(MCPHubBase):
    """把管理员配置的远程 MCP 清单聚合成一个来源。"""

    def __init__(
        self,
        hub_id: str = "custom-mcp",
        display_name: str = "自定义来源",
        description: str = "管理员在来源管理中配置的 MCP 清单",
        icon_url: str | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        """初始化来源。

        Args:
            hub_id (`str`, defaults to `"custom-mcp"`):
                在路由中寻址该来源的稳定标识。
            display_name (`str`, defaults to `"自定义来源"`):
                用户可见的来源名称。
            description (`str`, optional):
                用户可见的来源描述。
            icon_url (`str | None`, optional):
                来源图标。
            transport (`httpx.AsyncBaseTransport | None`, optional):
                自定义传输层，供单元测试注入。
        """
        super().__init__(hub_id, display_name, description, icon_url)
        self._transport = transport

    async def _load_sources(self, kind: str) -> list[dict[str, Any]]:
        """读取数据库里启用中的来源（可被测试覆盖）。

        Args:
            kind (`str`):
                ``mcp`` 或 ``skill``。

        Returns:
            `list[dict[str, Any]]`:
            来源配置列表。
        """
        return await asyncio.to_thread(_query_sources, kind)

    def _to_card(
        self,
        source: dict[str, Any],
        item: dict[str, Any],
    ) -> MCPCard | None:
        """把一条清单条目映射成卡片。

        Args:
            source (`dict[str, Any]`):
                条目所属来源。
            item (`dict[str, Any]`):
                清单条目。

        Returns:
            `MCPCard | None`:
                卡片；缺少必要字段或传输类型不受支持时返回 ``None``。
        """
        raw_name = str(item.get("name") or "").strip()
        url = str(item.get("url") or "").strip()
        transport = str(item.get("transport") or "").strip().lower()
        if not raw_name or not url or transport not in _HTTP_TRANSPORTS:
            return None

        slug = _slugify(raw_name)
        headers = _parse_headers(item.get("headers"))
        return MCPCard(
            hub_id=self.hub_id,
            id=f"{source['name']}{_ID_SEPARATOR}{slug}",
            name=slug,
            display_name=item.get("display_name") or raw_name,
            description=str(item.get("description") or ""),
            version=item.get("version"),
            author=item.get("author"),
            icon_url=item.get("icon_url"),
            is_stateful=True,
            auth="none",
            config_template=HttpMCPConfig(url=url, headers=headers or None),
        )

    async def _cards_of(self, source: dict[str, Any]) -> list[MCPCard]:
        """拉取单个来源并映射成卡片列表。

        Args:
            source (`dict[str, Any]`):
                来源配置。

        Returns:
            `list[MCPCard]`:
            该来源的卡片。
        """
        items = await _fetch_manifest(self.hub_id, source, self._transport)
        cards: list[MCPCard] = []
        seen: set[str] = set()
        for item in items:
            card = self._to_card(source, item)
            if card is None or card.id in seen:
                continue
            seen.add(card.id)
            cards.append(card)
        return cards

    async def _collect(self, sources: list[dict[str, Any]]) -> list[MCPCard]:
        """并发拉取所有来源，单个失败只跳过该来源。

        Args:
            sources (`list[dict[str, Any]]`):
                来源配置列表。

        Returns:
            `list[MCPCard]`:
            所有成功来源的卡片。
        """
        results = await asyncio.gather(
            *(self._cards_of(source) for source in sources),
            return_exceptions=True,
        )
        cards: list[MCPCard] = []
        for result in results:
            if isinstance(result, BaseException):
                continue
            cards.extend(result)
        return cards

    async def list_mcps(
        self,
        user_id: str,
        q: str | None = None,
        cursor: str | None = None,
        limit: int = 20,
    ) -> MCPHubPage:
        """浏览所有启用来源聚合后的 MCP 卡片。

        Args:
            user_id (`str`):
                用户标识（来源对所有用户一致，按接口保留）。
            q (`str | None`, optional):
                关键词，对 name / display_name / description 做本地过滤。
            cursor (`str | None`, optional):
                上一页返回的整数偏移量。
            limit (`int`, defaults to `20`):
                每页最多条数。

        Returns:
            `MCPHubPage`:
                本页卡片与下一页游标；所有来源都失败时返回空页。
        """
        try:
            offset = max(0, int(cursor)) if cursor else 0
        except (TypeError, ValueError):
            offset = 0

        sources = await self._load_sources("mcp")
        cards = await self._collect(sources)

        if q:
            needle = q.lower()
            cards = [
                card
                for card in cards
                if needle
                in " ".join(
                    filter(
                        None,
                        [
                            card.name,
                            card.display_name,
                            card.description,
                        ],
                    )
                ).lower()
            ]

        page = cards[offset : offset + limit]
        next_offset = offset + limit
        next_cursor = str(next_offset) if next_offset < len(cards) else None
        return MCPHubPage(cards=page, next_cursor=next_cursor)

    async def get_mcp(self, user_id: str, card_id: str) -> MCPCard:
        """按卡片 id 重新拉取所属来源并精确匹配。

        Args:
            user_id (`str`):
                用户标识（按接口保留）。
            card_id (`str`):
                形如 ``<来源名>--<条目名>`` 的卡片 id。

        Returns:
            `MCPCard`:
                匹配到的卡片。

        Raises:
            `KeyError`:
                来源不存在、未启用或清单里没有该条目时。
            `HubError`:
                来源请求失败时。
        """
        source_name, _, slug = card_id.partition(_ID_SEPARATOR)
        sources = await self._load_sources("mcp")
        source = next((s for s in sources if s["name"] == source_name), None)
        if source is None or not slug:
            raise KeyError(card_id)

        for card in await self._cards_of(source):
            if card.id == card_id:
                return card
        raise KeyError(card_id)


class CustomSkillHub(SkillHubBase):
    """把管理员配置的远程技能清单聚合成一个来源。"""

    def __init__(
        self,
        hub_id: str = "custom-skills",
        display_name: str = "自定义技能",
        description: str = "管理员在来源管理中配置的技能清单",
        icon_url: str | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        """初始化来源。

        Args:
            hub_id (`str`, defaults to `"custom-skills"`):
                在路由中寻址该来源的稳定标识。
            display_name (`str`, defaults to `"自定义技能"`):
                用户可见的来源名称。
            description (`str`, optional):
                用户可见的来源描述。
            icon_url (`str | None`, optional):
                来源图标。
            transport (`httpx.AsyncBaseTransport | None`, optional):
                自定义传输层，供单元测试注入。
        """
        super().__init__(hub_id, display_name, description, icon_url)
        self._transport = transport

    async def _load_sources(self, kind: str) -> list[dict[str, Any]]:
        """读取数据库里启用中的来源（可被测试覆盖）。

        Args:
            kind (`str`):
                ``mcp`` 或 ``skill``。

        Returns:
            `list[dict[str, Any]]`:
            来源配置列表。
        """
        return await asyncio.to_thread(_query_sources, kind)

    def _to_card(
        self,
        source: dict[str, Any],
        item: dict[str, Any],
    ) -> SkillCard | None:
        """把一条清单条目映射成技能卡片。

        Args:
            source (`dict[str, Any]`):
                条目所属来源。
            item (`dict[str, Any]`):
                清单条目。

        Returns:
            `SkillCard | None`:
                卡片；缺少 name / download_url 时返回 ``None``。
        """
        raw_name = str(item.get("name") or "").strip()
        download_url = str(item.get("download_url") or "").strip()
        if not raw_name or not download_url:
            return None

        slug = _slugify(raw_name)
        return SkillCard(
            hub_id=self.hub_id,
            id=f"{source['name']}{_ID_SEPARATOR}{slug}",
            name=slug,
            display_name=item.get("display_name") or raw_name,
            description=str(item.get("description") or ""),
            version=item.get("version"),
            author=item.get("author"),
            icon_url=item.get("icon_url"),
            url=item.get("url"),
            metadata={"download_url": download_url},
        )

    async def _cards_of(self, source: dict[str, Any]) -> list[SkillCard]:
        """拉取单个来源并映射成卡片列表。

        Args:
            source (`dict[str, Any]`):
                来源配置。

        Returns:
            `list[SkillCard]`:
            该来源的卡片。
        """
        items = await _fetch_manifest(self.hub_id, source, self._transport)
        cards: list[SkillCard] = []
        seen: set[str] = set()
        for item in items:
            card = self._to_card(source, item)
            if card is None or card.id in seen:
                continue
            seen.add(card.id)
            cards.append(card)
        return cards

    async def _collect(self, sources: list[dict[str, Any]]) -> list[SkillCard]:
        """并发拉取所有来源，单个失败只跳过该来源。

        Args:
            sources (`list[dict[str, Any]]`):
                来源配置列表。

        Returns:
            `list[SkillCard]`:
            所有成功来源的卡片。
        """
        results = await asyncio.gather(
            *(self._cards_of(source) for source in sources),
            return_exceptions=True,
        )
        cards: list[SkillCard] = []
        for result in results:
            if isinstance(result, BaseException):
                continue
            cards.extend(result)
        return cards

    async def _find_item(
        self,
        card_id: str,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """按卡片 id 重新拉取所属来源并定位原始条目。

        Args:
            card_id (`str`):
                形如 ``<来源名>--<条目名>`` 的卡片 id。

        Returns:
            `tuple[dict[str, Any], dict[str, Any]]`:
            来源配置与清单条目。

        Raises:
            `KeyError`:
                来源不存在、未启用或清单里没有该条目时。
            `HubError`:
                来源请求失败时。
        """
        source_name, _, slug = card_id.partition(_ID_SEPARATOR)
        sources = await self._load_sources("skill")
        source = next((s for s in sources if s["name"] == source_name), None)
        if source is None or not slug:
            raise KeyError(card_id)

        items = await _fetch_manifest(self.hub_id, source, self._transport)
        for item in items:
            card = self._to_card(source, item)
            if card is not None and card.id == card_id:
                return source, item
        raise KeyError(card_id)

    async def list_skills(
        self,
        user_id: str,
        q: str | None = None,
        cursor: str | None = None,
        limit: int = 20,
    ) -> SkillHubPage:
        """浏览所有启用来源聚合后的技能卡片。

        Args:
            user_id (`str`):
                用户标识（按接口保留）。
            q (`str | None`, optional):
                关键词，对 name / display_name / description 做本地过滤。
            cursor (`str | None`, optional):
                上一页返回的整数偏移量。
            limit (`int`, defaults to `20`):
                每页最多条数。

        Returns:
            `SkillHubPage`:
                本页卡片与下一页游标；所有来源都失败时返回空页。
        """
        try:
            offset = max(0, int(cursor)) if cursor else 0
        except (TypeError, ValueError):
            offset = 0

        sources = await self._load_sources("skill")
        cards = await self._collect(sources)

        if q:
            needle = q.lower()
            cards = [
                card
                for card in cards
                if needle
                in " ".join(
                    filter(
                        None,
                        [
                            card.name,
                            card.display_name,
                            card.description,
                        ],
                    )
                ).lower()
            ]

        page = cards[offset : offset + limit]
        next_offset = offset + limit
        next_cursor = str(next_offset) if next_offset < len(cards) else None
        return SkillHubPage(cards=page, next_cursor=next_cursor)

    async def get_skill(self, user_id: str, card_id: str) -> SkillCard:
        """按卡片 id 获取技能详情。

        清单里没有 ``SKILL.md`` 正文，``markdown`` 保持 ``None``。

        Args:
            user_id (`str`):
                用户标识（按接口保留）。
            card_id (`str`):
                形如 ``<来源名>--<条目名>`` 的卡片 id。

        Returns:
            `SkillCard`:
                匹配到的卡片。

        Raises:
            `KeyError`:
                来源不存在、未启用或清单里没有该条目时。
            `HubError`:
                来源请求失败时。
        """
        source, item = await self._find_item(card_id)
        card = self._to_card(source, item)
        if card is None:
            raise KeyError(card_id)
        return card

    async def download(
        self,
        user_id: str,
        card_id: str,
        version: str | None = None,
    ) -> SkillArchive:
        """打开技能条目的下载地址并按块流式返回。

        Args:
            user_id (`str`):
                用户标识（按接口保留）。
            card_id (`str`):
                形如 ``<来源名>--<条目名>`` 的卡片 id。
            version (`str | None`, optional):
                指定版本；远程清单只有一份下载地址，忽略此参数。

        Returns:
            `SkillArchive`:
                ZIP 格式及按 64KiB 分块输出的字节流。

        Raises:
            `KeyError`:
                没有该技能时。
            `HubError`:
                下载地址不合法或上游返回失败时。
        """
        source, item = await self._find_item(card_id)
        download_url = str(item.get("download_url") or "").strip()
        problem = _manifest_url_problem(download_url)
        if problem:
            raise HubError(self.hub_id, 400, problem)

        headers = {"User-Agent": _USER_AGENT}
        headers.update(source.get("headers") or {})
        return SkillArchive("zip", self._stream(download_url, headers))

    async def _stream(
        self,
        url: str,
        headers: dict[str, str],
    ) -> AsyncIterator[bytes]:
        """流式读取下载地址。

        Args:
            url (`str`):
                下载地址。
            headers (`dict[str, str]`):
                请求头。

        Yields:
            `bytes`:
            每块最多 :data:`_CHUNK_SIZE` 字节。

        Raises:
            `HubError`:
                上游返回失败时。
        """
        async with httpx.AsyncClient(
            timeout=15,
            follow_redirects=True,
            transport=self._transport,
        ) as client:
            async with client.stream("GET", url, headers=headers) as response:
                if response.status_code >= 400:
                    body = (await response.aread()).decode(
                        "utf-8",
                        errors="replace",
                    )
                    raise HubError(
                        self.hub_id,
                        response.status_code,
                        body,
                    )
                async for chunk in response.aiter_bytes(_CHUNK_SIZE):
                    yield chunk
