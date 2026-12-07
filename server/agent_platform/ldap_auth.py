# -*- coding: utf-8 -*-
"""LDAP / AD 绑定登录。

通过环境变量配置：

- ``STUDIO_LDAP_URL``：ldap:// 或 ldaps:// 地址（配了即视为启用）；
- ``STUDIO_LDAP_BASE_DN``：搜索基准备 DN；
- ``STUDIO_LDAP_BIND_TEMPLATE``：含 ``{username}`` 的绑定 DN 模板，
  例如 ``uid={username},ou=people,dc=example,dc=com``；AD 场景可用
  ``{username}@ad.example.com`` 形式；
- ``STUDIO_LDAP_TIMEOUT``：连接/操作超时秒数，默认 5。

ldap3 在函数内 lazy import：未安装时视为「未配置」，登录流程优雅
降级回本地口令，不让依赖缺失变成全站故障。
"""

from __future__ import annotations

import logging

from . import config

logger = logging.getLogger(__name__)


def ldap_configured() -> bool:
    """是否具备 LDAP 登录条件：URL + 绑定模板都配了，且 ldap3 可导入。"""
    return config.provider_enabled("ldap")


def probe() -> bool | None:
    """连通性探测：能建立到 LDAP 服务器的连接即返回 True。

    未配置 / 依赖缺失返回 None，连接失败返回 False。这里只验证网络与
    LDAP 协议可达，不尝试用用户模板拼出的 DN 做 bind（模板里是用户
    账号，不是服务账号，拼出来不是合法 DN）。
    """
    if not ldap_configured():
        return None
    try:
        import ldap3

        server = ldap3.Server(
            config.get("ldap", "url").strip(),
            get_info=ldap3.NONE,
            connect_timeout=float(config.get("ldap", "timeout") or "5"),
        )
        conn = ldap3.Connection(server, auto_bind=False)
        if not conn.open():
            return False
        conn.unbind()
        return True
    except Exception:  # noqa: BLE001 - 探测失败交给前端展示
        logger.exception("ldap probe failed")
        return False


def ldap_bind_auth(username: str, password: str) -> bool | None:
    """用用户输入的口令直接 bind LDAP。

    返回 True=验证通过；False=凭证错误；None=未配置/连接失败/依赖缺失
    （调用方应把 None 当作「此路不通」，继续走本地校验并提示普通失败，
    不能把基础设施故障当成认证成功）。
    """
    if not ldap_configured():
        return None
    safe_name = username.replace("\\", "").replace("/", "").replace('"', "").replace("'", "").replace("(", "").replace(")", "")
    bind_dn = config.get("ldap", "bind_template").strip().format(username=safe_name)
    try:
        import ldap3

        server = ldap3.Server(
            config.get("ldap", "url").strip(),
            get_info=ldap3.NONE,
            connect_timeout=float(config.get("ldap", "timeout") or "5"),
        )
        conn = ldap3.Connection(
            server,
            user=bind_dn,
            password=password,
            auto_bind=True,
            authentication=ldap3.SIMPLE,
        )
        conn.unbind()
        return True
    except ldap3.core.exceptions.LDAPBindError:
        return False
    except Exception:  # noqa: BLE001 - 连接失败等基础设施问题不参与认证决策
        logger.exception("ldap bind failed for %s", username)
        return None
