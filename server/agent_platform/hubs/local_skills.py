# -*- coding: utf-8 -*-
"""本地技能目录来源适配器。

扫描 ``skills`` 根目录的一级子目录，把每个含 ``SKILL.md`` 的目录当作一个
技能。根目录可用环境变量 ``STUDIO_SKILLS_DIR`` 覆盖，默认是
``<repo>/server/skills``。
"""
import io
import os
import re
import zipfile
from typing import AsyncIterator

from agentscope.app.hub import (
    SkillArchive,
    SkillCard,
    SkillHubBase,
    SkillHubPage,
)

# card_id 只允许单段安全文件名。
_CARD_ID_PATTERN = re.compile(r"[A-Za-z0-9_.-]+")

# 流式下载每块大小。
_CHUNK_SIZE = 64 * 1024

# <repo>/server/skills，按文件位置定位，不依赖 cwd。
_DEFAULT_SKILLS_DIR = os.path.join(
    os.path.dirname(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    ),
    "skills",
)


def _find_skill_md(directory: str) -> str | None:
    """在目录中查找 ``SKILL.md``（大小写不敏感）。

    Args:
        directory (`str`):
            技能目录。

    Returns:
        `str | None`:
            ``SKILL.md`` 的路径，找不到时返回 ``None``。
    """
    try:
        for entry in os.listdir(directory):
            if (
                entry.lower() == "skill.md"
                and os.path.isfile(os.path.join(directory, entry))
            ):
                return os.path.join(directory, entry)
    except OSError:
        return None
    return None


def _extract_description(text: str) -> str:
    """从 ``SKILL.md`` 提取描述。

    优先取 YAML frontmatter 里的 ``description:``；没有时取第一行非空、
    非标题文本。结果截断到 200 字。

    Args:
        text (`str`):
            ``SKILL.md`` 的内容。

    Returns:
        `str`:
            提取到的描述，可能为空串。
    """
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    body_start = 0

    if lines and lines[0].strip() == "---":
        closing = None
        for index in range(1, len(lines)):
            if lines[index].strip() == "---":
                closing = index
                break
            key, separator, value = lines[index].partition(":")
            if separator and key.strip().lower() == "description":
                description = value.strip().strip("\"'")
                if description:
                    return description[:200]
        body_start = closing + 1 if closing is not None else 0

    for line in lines[body_start:]:
        stripped = line.strip()
        if stripped and not stripped.startswith("#"):
            return stripped[:200]
    return ""


def _is_within(path: str, root: str) -> bool:
    """判断真实路径是否在根目录内。

    Args:
        path (`str`):
            待检查的路径。
        root (`str`):
            根目录。

    Returns:
        `bool`:
            ``path`` 的真实路径位于 ``root`` 之下时返回 ``True``。
    """
    real_root = os.path.realpath(root)
    real_path = os.path.realpath(path)
    return real_path == real_root or real_path.startswith(real_root + os.sep)


async def _stream_bytes(data: bytes) -> AsyncIterator[bytes]:
    """把内存中的二进制按块异步输出。

    Args:
        data (`bytes`):
            完整的归档字节。

    Yields:
        `bytes`:
            每块最多 :data:`_CHUNK_SIZE` 字节。
    """
    for start in range(0, len(data), _CHUNK_SIZE):
        yield data[start : start + _CHUNK_SIZE]


class LocalSkillHub(SkillHubBase):
    """基于服务器本地目录的技能来源。"""

    def __init__(
        self,
        hub_id: str = "local-skills",
        display_name: str = "本地技能",
        description: str = "服务器 skills 目录中的技能",
        icon_url: str | None = None,
        *,
        root: str | None = None,
    ) -> None:
        """初始化来源。

        Args:
            hub_id (`str`, defaults to `"local-skills"`):
                在路由中寻址该来源的稳定标识。
            display_name (`str`, defaults to `"本地技能"`):
                用户可见的来源名称。
            description (`str`, optional):
                用户可见的来源描述。
            icon_url (`str | None`, optional):
                来源图标。
            root (`str | None`, optional):
                技能根目录，默认读 ``STUDIO_SKILLS_DIR`` 或
                ``<repo>/server/skills``。
        """
        super().__init__(hub_id, display_name, description, icon_url)
        self.root = root or os.getenv("STUDIO_SKILLS_DIR") or _DEFAULT_SKILLS_DIR

    def _skill_names(self) -> list[str]:
        """列出根目录下所有技能名。

        Returns:
            `list[str]`:
            排序后的技能目录名。
        """
        if not os.path.isdir(self.root):
            return []

        names = []
        try:
            entries = sorted(os.listdir(self.root))
        except OSError:
            return []
        for entry in entries:
            path = os.path.join(self.root, entry)
            if not os.path.isdir(path):
                continue
            # 不跟随指向根目录外的符号链接。
            if not _is_within(path, self.root):
                continue
            if _find_skill_md(path):
                names.append(entry)
        return names

    def _resolve(self, card_id: str) -> str:
        """把 card_id 解析成安全的技能目录。

        Args:
            card_id (`str`):
                技能目录名。

        Returns:
            `str`:
                技能目录的真实路径。

        Raises:
            `KeyError`:
                名称非法、越出根目录或不是有效技能时。
        """
        if not _CARD_ID_PATTERN.fullmatch(card_id):
            raise KeyError(card_id)

        root = os.path.realpath(self.root)
        path = os.path.realpath(os.path.join(self.root, card_id))
        if path == root or not path.startswith(root + os.sep):
            raise KeyError(card_id)
        if not os.path.isdir(path):
            raise KeyError(card_id)
        if not _find_skill_md(path):
            raise KeyError(card_id)
        return path

    def _build_card(self, name: str, markdown: bool) -> SkillCard | None:
        """构造一张技能卡片。

        Args:
            name (`str`):
                技能目录名。
            markdown (`bool`):
                是否带上 ``SKILL.md`` 内容。

        Returns:
            `SkillCard | None`:
                卡片，目录无效时返回 ``None``。
        """
        try:
            directory = self._resolve(name)
        except KeyError:
            return None

        skill_md = _find_skill_md(directory)
        if skill_md is None:
            return None

        try:
            with open(skill_md, encoding="utf-8", errors="replace") as file:
                text = file.read()
        except OSError:
            text = ""

        return SkillCard(
            hub_id=self.hub_id,
            id=name,
            name=name,
            description=_extract_description(text),
            markdown=text if markdown else None,
        )

    async def list_skills(
        self,
        user_id: str,
        q: str | None = None,
        cursor: str | None = None,
        limit: int = 20,
    ) -> SkillHubPage:
        """浏览本地技能。

        Args:
            user_id (`str`):
                用户标识（本地目录无需，按接口保留）。
            q (`str | None`, optional):
                关键词，对名称和描述做大小写不敏感子串过滤。
            cursor (`str | None`, optional):
                上一页的偏移量。
            limit (`int`, defaults to `20`):
                每页最多条数。

        Returns:
            `SkillHubPage`:
                本页卡片与下一页游标。
        """
        try:
            offset = max(0, int(cursor)) if cursor else 0
        except (TypeError, ValueError):
            offset = 0

        cards: list[SkillCard] = []
        for name in self._skill_names():
            card = self._build_card(name, markdown=False)
            if card is None:
                continue
            if q:
                needle = q.lower()
                haystack = f"{card.name} {card.description}".lower()
                if needle not in haystack:
                    continue
            cards.append(card)

        page = cards[offset : offset + limit]
        next_offset = offset + limit
        next_cursor = str(next_offset) if next_offset < len(cards) else None
        return SkillHubPage(cards=page, next_cursor=next_cursor)

    async def get_skill(self, user_id: str, card_id: str) -> SkillCard:
        """获取单个技能及其 ``SKILL.md``。

        Args:
            user_id (`str`):
                用户标识（本地目录无需，按接口保留）。
            card_id (`str`):
                技能目录名。

        Returns:
            `SkillCard`:
                带 ``markdown`` 的卡片。

        Raises:
            `KeyError`:
                没有该技能时。
        """
        card = self._build_card(card_id, markdown=True)
        if card is None:
            raise KeyError(card_id)
        return card

    async def download(
        self,
        user_id: str,
        card_id: str,
        version: str | None = None,
    ) -> SkillArchive:
        """把技能目录打包为 ZIP。

        Args:
            user_id (`str`):
                用户标识（本地目录无需，按接口保留）。
            card_id (`str`):
                技能目录名。
            version (`str | None`, optional):
                版本号。本地目录只有一份内容，忽略此参数。

        Returns:
            `SkillArchive`:
                ZIP 格式及按块输出的字节流。

        Raises:
            `KeyError`:
                没有该技能时。
        """
        directory = self._resolve(card_id)

        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for foldername, dirnames, filenames in os.walk(directory):
                dirnames.sort()
                for filename in sorted(filenames):
                    full_path = os.path.join(foldername, filename)
                    if not _is_within(full_path, directory):
                        continue
                    arcname = os.path.relpath(full_path, directory)
                    archive.write(full_path, arcname)

        return SkillArchive("zip", _stream_bytes(buffer.getvalue()))
