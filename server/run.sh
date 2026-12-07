#!/usr/bin/env bash
# 在 WSL 里启动 AgentScope 2.0 Agent Service 后端
# 运行前先确保 Redis 在 8379 端口（Windows 侧：docker run -d --name agentscope-redis -p 8379:6379 redis:7）

set -e

# 仓库根目录的 .env（与 docker compose 共用），存在时自动加载
if [ -f ../.env ]; then
    set -a
    # shellcheck disable=SC1091
    . ../.env
    set +a
fi

# conda 环境名（用户自己建的）
ENV_NAME=${CONDA_ENV:-agentscope}

# 激活 conda 环境
source ~/anaconda3/etc/profile.d/conda.sh
conda activate "$ENV_NAME"

cd "$(dirname "$0")"

export REDIS_HOST=${REDIS_HOST:-127.0.0.1}
export REDIS_PORT=${REDIS_PORT:-8379}

mkdir -p ../workspaces

echo "==> AgentScope 2.0 Agent Service starting on http://0.0.0.0:8000"
echo "==> Redis: $REDIS_HOST:$REDIS_PORT"
echo "==> PostgreSQL: ${DATABASE_URL:-postgresql://studio:studio@127.0.0.1:15433/studio}"
echo "==> Blob store: ${STUDIO_BLOB_STORE:-s3} (${S3_ENDPOINT_URL:-http://127.0.0.1:9000})"
echo "==> Ctrl+C 退出"

exec python main.py
