# -*- coding: utf-8 -*-
"""官方 MCP Registry 来源适配器。

把 ``https://registry.modelcontextprotocol.io`` 的公开服务映射成
:class:`~agentscope.app.hub.MCPCard`。只保留能通过 HTTP 直连的
remote（``streamable-http`` / ``http``），纯 stdio/package 的服务会被跳过，
避免生成无法连接的卡片。

.. note:: 注册表没有单条详情接口（``/v0/servers/{name}`` 返回 404），
    :meth:`OfficialMCPRegistryHub.get_mcp` 复用列表接口按服务名搜索后
    再精确匹配，避免依赖不存在的路由。
"""
import re
from typing import Any

from agentscope.app.hub import HubError, MCPCard, MCPHubBase, MCPHubPage
from agentscope.mcp import HttpMCPConfig

DEFAULT_BASE_URL = "https://registry.modelcontextprotocol.io"

# 注册表要求带 User-Agent，否则可能被拒。
_USER_AGENT = "nexora/1.0"

# 能直连的 remote 类型。
_HTTP_REMOTE_TYPES = {"streamable-http", "streamable_http", "http"}

# 客户端名称要匹配 [a-zA-Z0-9_-]+。
_SLUG_INVALID = re.compile(r"[^a-zA-Z0-9_-]+")


def _slugify(raw_name: str) -> str:
    """把注册表里的服务名清洗成可安装的客户端名。

    Args:
        raw_name (`str`):
            注册表里的服务名，例如 ``ac.inference.sh/mcp``。

    Returns:
        `str`:
            只含 ``[a-zA-Z0-9_-]`` 的名称，空时回退为 ``"mcp"``。
    """
    last = raw_name.rsplit("/", 1)[-1]
    slug = _SLUG_INVALID.sub("-", last).strip("-")
    return slug or "mcp"


class OfficialMCPRegistryHub(MCPHubBase):
    """基于官方 MCP Registry 的 MCP 来源。"""

    def __init__(
        self,
        hub_id: str = "mcp-registry",
        display_name: str = "官方 MCP Registry",
        description: str = "registry.modelcontextprotocol.io 上的公开 MCP 服务",
        icon_url: str | None = None,
        *,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 15.0,
    ) -> None:
        """初始化来源。

        Args:
            hub_id (`str`, defaults to `"mcp-registry"`):
                在路由中寻址该来源的稳定标识。
            display_name (`str`, defaults to `"官方 MCP Registry"`):
                用户可见的来源名称。
            description (`str`, optional):
                用户可见的来源描述。
            icon_url (`str | None`, optional):
                来源图标。
            base_url (`str`, defaults to `"https://registry.modelcontextprotocol.io"`):
                注册表的基地址。
            timeout (`float`, defaults to `15.0`):
                单次请求的超时时间（秒）。
        """
        super().__init__(hub_id, display_name, description, icon_url)
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    async def _fetch(self, path: str, params: dict[str, Any]) -> dict:
        """请求注册表并返回 JSON。

        Args:
            path (`str`):
                :attr:`base_url` 下的路径。
            params (`dict`):
                查询参数。

        Returns:
            `dict`:
                解析后的响应体。

        Raises:
            `HubError`:
                网络异常、非成功状态码或响应不是合法 JSON 时。
        """
        import httpx

        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(
                    f"{self.base_url}{path}",
                    params=params,
                    headers={
                        "User-Agent": _USER_AGENT,
                        "Accept": "application/json",
                    },
                )
        except httpx.HTTPError as exc:
            raise HubError(
                self.hub_id,
                502,
                f"请求官方 MCP Registry 失败: {exc}",
            ) from exc

        if response.status_code >= 400:
            raise HubError(self.hub_id, response.status_code, response.text)

        try:
            return response.json()
        except ValueError as exc:
            raise HubError(
                self.hub_id,
                response.status_code,
                "官方 MCP Registry 返回的内容不是合法 JSON",
            ) from exc

    def _to_card(self, entry: dict) -> MCPCard | None:
        """把一条注册表记录映射成卡片。

        Args:
            entry (`dict`):
                ``servers`` 列表中的一条记录。

        Returns:
            `MCPCard | None`:
                卡片；没有可直连的 HTTP remote 时返回 ``None``。
        """
        server = entry.get("server") or {}
        raw_name = str(server.get("name") or "")

        # 注册表会为同一服务返回多个版本；只保留最新版，否则卡片 id 会重复，
        # 前端列表 key 和详情请求都会串到别的版本上。
        official = (entry.get("_meta") or {}).get(
            "io.modelcontextprotocol.registry/official",
        ) or {}
        if official.get("isLatest") is False:
            return None

        remote_url = None
        for remote in server.get("remotes") or []:
            if not isinstance(remote, dict):
                continue
            if (
                remote.get("type") in _HTTP_REMOTE_TYPES
                and remote.get("url")
            ):
                remote_url = remote["url"]
                break
        if not remote_url:
            return None

        owner = raw_name.split("/", 1)[0] if "/" in raw_name else None

        return MCPCard(
            hub_id=self.hub_id,
            # 路由会把 %2F 解码，卡片 id 不能含 "/"。
            id=raw_name.replace("/", "__") or _slugify(raw_name),
            name=_slugify(raw_name),
            display_name=server.get("title") or raw_name or None,
            description=server.get("description") or "",
            version=server.get("version"),
            author=owner,
            url=None,
            icon_url=None,
            is_stateful=True,
            auth="none",
            config_template=HttpMCPConfig(url=remote_url),
        )

    async def list_mcps(
        self,
        user_id: str,
        q: str | None = None,
        cursor: str | None = None,
        limit: int = 20,
    ) -> MCPHubPage:
        """浏览注册表的 MCP 服务。

        Args:
            user_id (`str`):
                用户标识（注册表无需，按接口保留）。
            q (`str | None`, optional):
                关键词，交给注册表的 ``search`` 参数。
            cursor (`str | None`, optional):
                上一页返回的游标。
            limit (`int`, defaults to `20`):
                每页最多条数。

        Returns:
            `MCPHubPage`:
                本页卡片与下一页游标。

        Raises:
            `HubError`:
                注册表请求失败时。
        """
        params: dict[str, Any] = {"limit": limit}
        if cursor:
            params["cursor"] = cursor
        if q:
            params["search"] = q

        cards: list[MCPCard] = []
        seen_ids: set[str] = set()
        seen_names: dict[str, int] = {}
        next_cursor: str | None = None

        # 注册表分页在本地过滤（只要 HTTP remote、只要最新版）之后可能
        # 剩不下几张卡，甚至整页为空。空页 + 还有游标会让前端以为
        # "加载更多没反应"，所以少于 limit 时自动往后补几页。
        for _ in range(5):
            payload = await self._fetch("/v0/servers", params)

            for entry in payload.get("servers") or []:
                if not isinstance(entry, dict):
                    continue
                try:
                    card = self._to_card(entry)
                except Exception:  # noqa: BLE001 - 单条映射失败跳过整页
                    continue
                if card is None:
                    continue
                if card.id in seen_ids:
                    continue
                seen_ids.add(card.id)

                # 不同服务的安装名可能清洗成同一个 slug，需要去重。
                count = seen_names.get(card.name, 0) + 1
                seen_names[card.name] = count
                if count > 1:
                    card.name = f"{card.name}-{count}"
                cards.append(card)

            metadata = payload.get("metadata") or {}
            next_cursor = metadata.get("nextCursor") or None
            if len(cards) >= limit or not next_cursor:
                break

            params = {"limit": limit, "cursor": next_cursor}
            if q:
                params["search"] = q

        return MCPHubPage(cards=cards, next_cursor=next_cursor)

    async def get_mcp(self, user_id: str, card_id: str) -> MCPCard:
        """按卡片 id 获取单个 MCP。

        注册表没有单条详情接口，这里用服务名最后一段搜索后精确匹配。

        Args:
            user_id (`str`):
                用户标识（注册表无需，按接口保留）。
            card_id (`str`):
                卡片 id，即服务名把 ``/`` 换成 ``__``。

        Returns:
            `MCPCard`:
                匹配到的卡片。

        Raises:
            `KeyError`:
                注册表里没有匹配的卡片时。
            `HubError`:
                注册表请求失败时。
        """
        needle = card_id.rsplit("__", 1)[-1]
        payload = await self._fetch(
            "/v0/servers",
            {"search": needle, "limit": 100},
        )

        for entry in payload.get("servers") or []:
            if not isinstance(entry, dict):
                continue
            try:
                card = self._to_card(entry)
            except Exception:  # noqa: BLE001 - 单条映射失败跳过
                continue
            if card is not None and card.id == card_id:
                return card

        raise KeyError(card_id)
