# -*- coding: utf-8 -*-
"""AgentScope 2.0 Agent Service 后端入口。

最小可运行配置：
  - RedisStorage     : 持久化（agentscope 2.0.11 只有这一种 storage）
  - RedisMessageBus  : 多进程共享的消息总线（本地单进程也直接可用）
  - S3BlobStore      : 知识库文档存 MinIO/S3
  - LocalWorkspaceManager : agent 工作目录隔离
  - PostgreSQL       : 平台元数据（见 agent_platform/store.py）

运行：
  conda activate agentscope
  python main.py
然后打开前端，把 API endpoint 设成 http://localhost:8000
"""
import os
import shutil

import uvicorn
from agentscope.app import create_app
from agentscope.app.hub import ClawSkillHub, GitHubMCPHub
from agentscope.app.message_bus import RedisMessageBus
from agentscope.app.rag import CollectionPerKbManager, LocalBlobStore, S3BlobStore
from agentscope.app.storage import RedisStorage
from agentscope.app.workspace_manager import LocalWorkspaceManager
from agentscope.mcp import MCPClient, StdioMCPConfig
from agentscope.rag import QdrantStore
from fastapi.middleware.cors import CORSMiddleware

from agent_platform import (
    a2a_router,
    auth_router,
    custom_router,
    extensions_router,
    install_agent_access_middleware,
    install_audit_middleware,
    install_auth_middleware,
    install_memory_middleware,
    install_usage_watcher,
    neo4j_router,
    observability,
    openai_router,
)
from agent_platform import router as platform_router
from agent_platform import skill_evolve as skill_evolve_router
from agent_platform import store as platform_store
from agent_platform.hubs.custom import CustomMCPHub, CustomSkillHub
from agent_platform.hubs.local_skills import LocalSkillHub
from agent_platform.hubs.mcp_registry import OfficialMCPRegistryHub

# 结构化日志在 uvicorn logger 初始化之前挂上，这样启动期的日志也会被 JSON 化
observability.setup_json_logging()

# Redis 在 Docker Desktop 里跑，WSL 侧通过 127.0.0.1:8379 访问
REDIS_HOST = os.getenv("REDIS_HOST", "127.0.0.1")
REDIS_PORT = int(os.getenv("REDIS_PORT", "8379"))
REDIS_DB = int(os.getenv("REDIS_DB", "0"))
REDIS_PASSWORD = os.getenv("REDIS_PASSWORD") or None

storage = RedisStorage(
    host=REDIS_HOST, port=REDIS_PORT, db=REDIS_DB, password=REDIS_PASSWORD
)

# 消息总线放 Redis：多进程/多副本时事件才能跨进程可见。
message_bus = RedisMessageBus(
    host=REDIS_HOST, port=REDIS_PORT, db=REDIS_DB, password=REDIS_PASSWORD
)

# 工作目录隔离：每个 agent/session 在独立子目录里跑 tool 调用
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# ── MCP：UI 的 MCP 页面没有添加入口，这里预置，所有新工作区自动带上 ──
UVX = shutil.which("uvx") or "/snap/bin/uvx"

# uvx 首次启动会访问 PyPI 解析版本；受限网络/离线环境下会重试近一分钟，
# 足以把 /v1 的首次调用拖到超时。默认让 uv 走离线模式：直接命中本地缓存
# （通常 1 秒内起服务）；缓存缺失时立刻失败并跳过该 MCP，而不是卡住。
# 需要联网安装或升级 MCP 时设置 STUDIO_MCP_UV_OFFLINE=0。
_MCP_UV_ENV = (
    {"UV_OFFLINE": "1"}
    if os.getenv("STUDIO_MCP_UV_OFFLINE", "1").lower() not in ("0", "false", "no")
    else None
)

default_mcps = [
    MCPClient(
        name="time",
        is_stateful=True,
        mcp_config=StdioMCPConfig(
            command=UVX,
            args=["mcp-server-time"],
            env=_MCP_UV_ENV,
        ),
    ),
    MCPClient(
        name="fetch",
        is_stateful=True,
        mcp_config=StdioMCPConfig(
            command=UVX,
            args=["mcp-server-fetch"],
            env=_MCP_UV_ENV,
        ),
    ),
]

# ── Skill：skills/ 下每个含 SKILL.md 的子目录都会灌进每个新工作区 ──
SKILLS_ROOT = os.path.join(BASE_DIR, "skills")
skill_paths = [
    os.path.join(SKILLS_ROOT, d)
    for d in sorted(os.listdir(SKILLS_ROOT))
    if os.path.isfile(os.path.join(SKILLS_ROOT, d, "SKILL.md"))
] if os.path.isdir(SKILLS_ROOT) else []

workspace_manager = LocalWorkspaceManager(
    basedir=os.path.join(BASE_DIR, "workspaces"),
    ttl=3600.0,
    default_mcps=default_mcps,
    skill_paths=skill_paths,
)

# 知识库：必须显式传入 knowledge_base_manager，否则 /knowledge_bases/ 返回 503，
# 前端每个页面都会弹 "Knowledge base feature is disabled"。
DATA_DIR = os.path.join(BASE_DIR, "data")
knowledge_base_manager = CollectionPerKbManager(
    storage=storage,
    vector_store=QdrantStore(path=os.path.join(DATA_DIR, "qdrant")),
)


def _build_blob_store():
    """知识库文档存储：默认本地目录，设 STUDIO_BLOB_STORE=s3 切到 MinIO/S3。"""
    if os.getenv("STUDIO_BLOB_STORE", "local").lower() != "s3":
        return LocalBlobStore(os.path.join(DATA_DIR, "blobs"))

    from aiobotocore.config import AioConfig

    return S3BlobStore(
        bucket=os.getenv("S3_BUCKET", "agentscope"),
        endpoint_url=os.getenv("S3_ENDPOINT_URL", "http://127.0.0.1:9000"),
        region_name=os.getenv("S3_REGION", "us-east-1"),
        aws_access_key_id=os.getenv("S3_ACCESS_KEY") or None,
        aws_secret_access_key=os.getenv("S3_SECRET_KEY") or None,
        use_ssl=os.getenv("S3_USE_SSL", "false").lower() in ("1", "true", "yes"),
        # MinIO 只支持 path-style（否则会去解析 bucket.127.0.0.1 这种域名）
        config=AioConfig(s3={"addressing_style": "path"}),
    )


async def _ensure_s3_bucket() -> None:
    """S3/MinIO bucket 不存在时自动创建（幂等）。

    Docker 部署下不再单独起 minio-init 容器；这个函数在后端启动早期
    调用一次，让对象存储"自举"——用户只需要设好 S3 环境变量就能跑。
    """
    if os.getenv("STUDIO_BLOB_STORE", "local").lower() != "s3":
        return

    import aioboto3

    bucket = os.getenv("S3_BUCKET", "agentscope")
    endpoint = os.getenv("S3_ENDPOINT_URL", "http://127.0.0.1:9000")
    region = os.getenv("S3_REGION", "us-east-1")
    access = os.getenv("S3_ACCESS_KEY") or None
    secret = os.getenv("S3_SECRET_KEY") or None

    session = aioboto3.Session(
        aws_access_key_id=access, aws_secret_access_key=secret, region_name=region
    )
    async with session.client("s3", endpoint_url=endpoint) as s3:
        try:
            await s3.head_bucket(Bucket=bucket)
            return  # 已存在
        except Exception as exc:
            # HeadBucket 失败（404 / 403）都尝试创建；MinIO 对已存在 bucket
            # 会在 head_bucket 时抛 ClientError 带 404/403 里的任一种。
            _ = exc
        try:
            await s3.create_bucket(Bucket=bucket)
            print(f"[s3] bucket '{bucket}' ready at {endpoint}")
        except Exception as create_exc:
            # 仍然失败（比如权限不足）只 warning，不阻塞启动；blob_store
            # 后续真正用 bucket 时会再报错给用户。
            print(f"[s3] failed to ensure bucket '{bucket}': {create_exc}")


blob_store = _build_blob_store()

app = create_app(
    storage=storage,
    message_bus=message_bus,
    workspace_manager=workspace_manager,
    knowledge_base_manager=knowledge_base_manager,
    blob_store=blob_store,
    # UI 的「MCP 中心 / 技能中心」需要一个可浏览的来源，否则显示"暂无可用来源"。
    # 每个中心注册三个来源：内置 + 新增（官方 MCP Registry / 本地 skills 目录）
    # + 管理员在来源管理里配置的聚合来源。
    mcp_hubs=[GitHubMCPHub(), OfficialMCPRegistryHub(), CustomMCPHub()],
    skill_hubs=[ClawSkillHub(), LocalSkillHub(), CustomSkillHub()],
)

# ── 平台扩展：版本、成员、API Key、价格预算、评测、审计 ──
#
# 中间件顺序：FastAPI 栈结构 = 先注册的在最外层。顺序锁死，调序会破坏行为：
#   audit        → 所有请求都记一笔（成功/失败都算）
#   usage_watcher→ /chat/ 监听器记账；依赖 request.body，必须在最后写流之前
#   memory       → 改写 /chat/ 请求体里的历史消息，放在 ACL 之前，否则无权请求也会做记忆注入
#   agent_access → 先拒掉无权访问的智能体，省掉下游开销
#   auth         → 最后注册 = 最外层，未认证请求根本进不到业务中间件
platform_store.init_db()
install_audit_middleware(app)
install_usage_watcher(app)
install_memory_middleware(app)
install_agent_access_middleware(app)
install_auth_middleware(app)
app.include_router(auth_router)
app.include_router(platform_router)
app.include_router(skill_evolve_router.router)
app.include_router(custom_router)
app.include_router(neo4j_router)
app.include_router(extensions_router)
app.include_router(a2a_router)
app.include_router(openai_router)

# 可观测性端点：/metrics /readyz 不带进 OpenAPI 文档（内部用）。
# agentscope.create_app() 自带 /health（覆盖 storage/message_bus 等框架组件），
# 我们新增的 /readyz 覆盖平台组件（PG / Redis / MinIO），两者互补。
app.add_route(
    "/metrics", observability.metrics_endpoint, include_in_schema=False
)
app.add_route(
    "/readyz", observability.health_endpoint, include_in_schema=False
)

# 前端跑在 5173，后端在 8000，属于跨域。
# allow_origins 来自环境变量 STUDIO_CORS_ORIGINS（逗号分隔）；
# 默认值兼容本地开发（localhost / 127.0.0.1 / LAN 上的其它机器）。
# 生产环境务必收窄到具体域名，不要保留 *。
_DEFAULT_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:5174",
]
_ORIGINS_RAW = os.getenv("STUDIO_CORS_ORIGINS", "").strip()
allow_origins = (
    [o.strip() for o in _ORIGINS_RAW.split(",") if o.strip()]
    if _ORIGINS_RAW
    else _DEFAULT_ORIGINS
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=allow_origins,
    allow_credentials=False,  # False 才能保留 allow_origins 非空列表
    allow_methods=["*"],
    allow_headers=[
        "*",  # FastAPI 反射 / 第三方（OpenTelemetry 等）都可能加自定义头
    ],
    max_age=3600,
)


# ── 安全响应头 ────────────────────────────────────────────────────────────────
# 反向代理（Nginx/Traefik/Ingress）若已经设置了 HSTS / CSP，后端可以跳过；
# 环境变量 STUDIO_SET_SECURITY_HEADERS=0 关闭。
# 另外反向代理需要把 X-Forwarded-Proto / X-Forwarded-For 正确透传给后端
# 才能让 auth._client_ip() 拿到真实 IP、HTTPS 请求让后端知道自己是 HTTPS。
if os.getenv("STUDIO_SET_SECURITY_HEADERS", "1") not in ("0", "false", "no"):

    @app.middleware("http")
    async def _security_headers(request, call_next):
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault(
            "Referrer-Policy", "strict-origin-when-cross-origin"
        )
        # 前端用 Vite dev server（http://localhost:5173），CSP 暂时只阻断
        # 内联脚本；生产构建部署后可进一步收紧。
        response.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self' 'unsafe-inline'"
            "'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src"
            "'self' data:; font-src 'self' data:; connect-src 'self'"
            " ws://localhost:5173 ws://127.0.0.1:5173",
        )
        return response


# ── 可观测性中间件 ────────────────────────────────────────────────────────────
# 最外层（最后注册）：连鉴权失败的请求也会计入 stats；/metrics /health
# 在 middleware 内部显式跳过，避免自观测递归。
observability.install_observability_middleware(app)

if __name__ == "__main__":
    import asyncio

    # 启动前自举：确保 MinIO / S3 bucket 存在（docker 部署下无 minio-init 容器）
    asyncio.run(_ensure_s3_bucket())

    # Windows / WSL 下别开 reload：reload 会强制 SelectorEventLoop，
    # agentscope 内置工具依赖子进程，起不来。
    uvicorn.run(
        "main:app",
        host="0.0.0.0",
        port=8000,
        reload=False,
    )
