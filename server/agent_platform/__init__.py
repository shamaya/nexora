# -*- coding: utf-8 -*-
"""平台扩展接口包。"""

from .auth import auth_router, install_auth_middleware
from .custom_resources import router as custom_router
from .neo4j_router import router as neo4j_router
from .router import (
    install_agent_access_middleware,
    install_audit_middleware,
    install_memory_middleware,
    install_usage_watcher,
    openai_router,
    router,
)
from .agent_extensions import router as extensions_router
from .a2a import router as a2a_router

__all__ = [
    "router",
    "custom_router",
    "openai_router",
    "auth_router",
    "neo4j_router",
    "extensions_router",
    "a2a_router",
    "install_audit_middleware",
    "install_usage_watcher",
    "install_memory_middleware",
    "install_agent_access_middleware",
    "install_auth_middleware",
]
