# -*- coding: utf-8 -*-
"""不依赖数据库和网络的后端单测：纯函数与安全边界。"""

from __future__ import annotations

import csv
import io

import pytest
from fastapi import HTTPException

from agent_platform import auth
from agent_platform.router import (
    _blocks_to_text,
    _csv_response,
    _load_json,
    _require_json_object,
    _tool_url_problem,
)


def _csv_rows(response) -> tuple[str, list[list[str]]]:
    text = response.body.decode("utf-8")
    return text, list(csv.reader(io.StringIO(text.lstrip("\ufeff"))))


# ─── CSV 导出：BOM、文件名、公式注入中和 ──────────────────────────────────────


def test_csv_response_has_bom_and_attachment_header():
    response = _csv_response(["a", "b"], [[1, "x"]], "demo.csv")
    assert response.body.startswith("\ufeff".encode())
    assert response.media_type == "text/csv; charset=utf-8"
    assert 'filename="demo.csv"' in response.headers["content-disposition"]


@pytest.mark.parametrize("raw", ["=1+1", "+x", "-x", "@SUM(A1)", "\tx", "\rx"])
def test_csv_response_escapes_formula_prefixes(raw):
    _, rows = _csv_rows(_csv_response(["v"], [[raw]], "x.csv"))
    assert rows[1][0] == "'" + raw


def test_csv_response_keeps_plain_values_and_non_strings():
    _, rows = _csv_rows(_csv_response(["v"], [["hello"], [42]], "x.csv"))
    assert rows[1][0] == "hello"
    assert rows[2][0] == "42"


# ─── 自定义工具 URL：SSRF 拦截 ────────────────────────────────────────────────


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:8000/docs",
        "http://foo.localhost/",
        "http://metadata.internal/",
        "http://printer.local/",
        "http://127.0.0.1/",
        "http://10.1.2.3/",
        "http://192.168.1.10/",
        "http://169.254.169.254/latest/meta-data",
        "http://0.0.0.0/",
        "http://[::1]/",
    ],
)
def test_tool_url_rejects_local_targets(url):
    assert _tool_url_problem(url) is not None


@pytest.mark.parametrize(
    "url", ["https://example.com/api", "http://8.8.8.8/", "https://api.github.com"]
)
def test_tool_url_allows_public_targets(url):
    assert _tool_url_problem(url) is None


def test_tool_url_rejects_bad_scheme_and_empty_host():
    assert "http" in _tool_url_problem("ftp://example.com")
    assert _tool_url_problem("http://") is not None


def test_require_json_object():
    assert _require_json_object(None, "headers") == {}
    assert _require_json_object({"a": "b"}, "headers") == {"a": "b"}
    for bad in (["x"], "text", 3):
        with pytest.raises(HTTPException) as exc:
            _require_json_object(bad, "headers")
        assert exc.value.status_code == 400


# ─── 通用小工具 ──────────────────────────────────────────────────────────────


def test_load_json_falls_back_on_invalid_text():
    assert _load_json('{"a": 1}', {}) == {"a": 1}
    assert _load_json("not json", {}) == {}
    assert _load_json(None, {"d": 1}) == {"d": 1}


def test_blocks_to_text_only_keeps_text_blocks():
    content = [
        {"type": "text", "text": "hello"},
        {"type": "image", "url": "x"},
        {"type": "text", "text": "world"},
    ]
    assert _blocks_to_text(content) == "hello\nworld"
    assert _blocks_to_text("plain") == "plain"


# ─── 口令与令牌 ──────────────────────────────────────────────────────────────


def test_password_hash_roundtrip():
    stored = auth.hash_password("s3cret!")
    assert auth.verify_password("s3cret!", stored)
    assert not auth.verify_password("wrong", stored)
    assert not auth.verify_password("s3cret!", "garbage")


def test_token_roundtrip_and_tamper():
    token = auth.issue_token("alice")
    assert auth.verify_token(f"Bearer {token}") == "alice"
    assert auth.verify_token(f"Bearer {token[:-2]}xx") is None
    assert auth.verify_token(None) is None
    assert auth.verify_token("Basic abc") is None


def test_token_expiry(monkeypatch):
    monkeypatch.setattr(auth, "TOKEN_TTL", -10)
    token = auth.issue_token("alice")
    assert auth.verify_token(f"Bearer {token}") is None
