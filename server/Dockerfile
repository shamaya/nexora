# ── 后端运行镜像（CPU-only，轻量版）─────────────────────────────────────────
# 目标：移除所有 CUDA / NVIDIA / Triton 依赖，把 site-packages 从 ~6.1GB
# 压到 ~600MB。核心技巧：先从 pytorch.org/whl/cpu 装 CPU-only torch，
# 后续 agentscope / sentence-transformers 等拉 torch 时会发现已满足，
# 就不会触发 cuda-toolkit + nvidia-* + triton 这条巨型依赖链。
FROM python:3.11-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/app/server \
    # 关键：给 transformers / sentence-transformers 一个明确的 CPU 指令
    TORCH_CUDA_ARCH_LIST="" \
    CUDA_VISIBLE_DEVICES=""

# uv（从官方镜像提取，避免 curl 装最新版）
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv
COPY --from=ghcr.io/astral-sh/uv:latest /uvx /usr/local/bin/uvx

# psycopg-binary 有 wheel，不需要 libpq-dev；agentscope 里 sklearn / numpy
# 等是 wheel，apt 依赖尽量最小。curl 仅用于健康检查。
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# ── ① 先装 CPU-only torch（关键步骤，钉死 torch 版本避免后续拉 CUDA 包）──
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu \
    torch==2.5.1

# ── ② 再装其余业务依赖（requirements.txt 不再包含 torch 相关）────────
# PIP_INDEX_URL 默认清华源：国内直连 files.pythonhosted.org 长超时不可用。
# 海外环境可用 --build-arg PIP_INDEX_URL=https://pypi.org/simple 覆盖。
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
COPY server/requirements.txt ./server/requirements.txt
RUN pip install --no-cache-dir --retries 10 --timeout 120 \
        -i "$PIP_INDEX_URL" -r ./server/requirements.txt

# 源码 + 内置 skills
COPY server/ ./server/
COPY skills/ ./skills/

# 运行时目录（工作区、向量库、知识库 blobs）
RUN mkdir -p /app/workspaces /app/data/blobs /app/data/qdrant

WORKDIR /app/server

# 默认假设 compose 内部服务名互联；生产上用 .env 覆盖
ENV REDIS_HOST=redis \
    REDIS_PORT=6379 \
    REDIS_DB=0 \
    DATABASE_URL=postgresql://studio:studio@postgres:5432/studio \
    DB_POOL_SIZE=10 \
    S3_ENDPOINT_URL=http://minio:9000 \
    S3_BUCKET=agentscope \
    S3_ACCESS_KEY=studio \
    S3_SECRET_KEY=studio-secret \
    STUDIO_BLOB_STORE=s3 \
    STUDIO_MCP_UV_OFFLINE=1

EXPOSE 8000

HEALTHCHECK --interval=15s --timeout=3s --start-period=45s --retries=5 \
  CMD curl -fsS http://localhost:8000/readyz || curl -fsS http://localhost:8000/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "main.py"]
