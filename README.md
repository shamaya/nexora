# Nexora

基于 AgentScope 2.0 的可视化智能体工作台：FastAPI 后端 + React 前端，支持多智能体编排、
技能与 MCP 管理、评测与版本快照，并对外提供 OpenAI 兼容接口与 A2A 接入。

## 功能

- 智能体会话与多智能体编排
- 技能中心、MCP 与自定义资源管理
- 数据集评测、提示词 / 技能进化实验
- API Key、预算、审计、成员与访问控制
- OpenAI 兼容 `/v1` 与 A2A 0.3 对外接入

## 结构

```
server/   # FastAPI 后端（WSL 运行）
  main.py
  run.sh
web/      # React 前端（pnpm dev）
```

## 首次登录

仓库**不包含默认管理员账号**，避免把固定口令带进生产环境。首次打开前端时
注册的账号会自动成为管理员；初始化完成后注册入口关闭，其余成员由管理员
在「成员管理」里创建。

生产部署请显式设置 `STUDIO_AUTH_SECRET`（32 字节以上随机串）；未设置时
后端会在 `data/auth_secret` 自动生成并持久化。

## 前置

- WSL：Python 3.11+，agentscope 2.x（conda 环境 `agentscope`）
- Docker Desktop：PostgreSQL 16 + Redis 7 + MinIO（仓库根目录 `docker-compose.yml`）
- Windows：Node.js ≥20，pnpm

后端额外依赖：

```bash
pip install "psycopg[binary]" psycopg_pool aioboto3
```

## 1. 起基础设施（仓库根目录）

```powershell
copy .env.example .env     # 端口与口令都在这里；默认值可直接用
docker compose up -d       # 起 PostgreSQL + Redis
docker compose --profile s3 up -d   # 需要对象存储时再加 MinIO
```

| 服务 | 地址 | 说明 |
|---|---|---|
| PostgreSQL | `127.0.0.1:15433` | 平台元数据（版本/成员/API Key/预算/评测/审计/用量） |
| Redis 7 | `127.0.0.1:8379` | AgentScope storage、消息总线、限流；AOF 持久化 |
| MinIO（可选） | `127.0.0.1:9000` | 知识库文档对象存储，控制台 `http://127.0.0.1:9001` |

MinIO 用本地已存在的 `minio/minio:latest`（官方 2025 年下架后不再提供
新版本，可通过 `MINIO_IMAGE` 换成 bitnami/minio 或自有镜像）。
起好对象存储后，知识库文档即落盘到 MinIO；若要退回本地目录，在 `.env`
设 `STUDIO_BLOB_STORE=local` 即可，无需改代码。

若本机还留着旧的 `agentscope-redis` 单容器，先导出再交给 compose（只需一次）：

```powershell
mkdir data\redis -Force
docker exec agentscope-redis redis-cli SAVE
docker cp agentscope-redis:/data/dump.rdb data\redis\dump.rdb
docker rm -f agentscope-redis
docker compose up -d redis
```

### 从 SQLite 迁移历史数据（只需一次）

旧版本把平台数据放在 `data/platform.db`。切到 PostgreSQL 后执行：

```bash
cd server
python scripts/migrate_sqlite_to_pg.py      # 幂等：重复执行只会跳过已存在的行
```

平台元数据由 `agent_platform/store.py` 统一走 PG；查询层仍用 `?` 占位符，
进库前自动翻译成 `%s`，路由代码无需关心方言。

## 2. 起后端（WSL）

```bash
cd server
chmod +x run.sh
./run.sh
# 监听 0.0.0.0:8000；存在 ../.env 时会自动加载
```

也可以直接 `python main.py`，此时使用内置默认连接串（与 compose 默认值一致）。
用 `STUDIO_BLOB_STORE=local` 可让知识库文档退回本地 `data/blobs` 目录。

## 3. 起前端（Windows PowerShell 或 WSL）

```bash
cd web
pnpm install
pnpm dev
# 打开浏览器，在设置里把 API endpoint 设成 http://localhost:8000
```

## 常见端口

| 端口 | 服务 |
|---|---|
| 8000 | FastAPI Agent Service |
| 5173 | Vite Web UI dev |
| 8379 | Redis（Docker → WSL） |
| 15433 | PostgreSQL（Docker → WSL） |
| 9000 / 9001 | MinIO S3 API / 控制台 |

## 数据与存储

| 数据 | 位置 | 说明 |
|---|---|---|
| 平台元数据 | PostgreSQL | 通过 `DATABASE_URL` 配置 |
| agent / 会话 / 消息 | Redis | `RedisStorage`，AOF 持久化 |
| 消息总线 | Redis | `RedisMessageBus`，支持多进程/多副本 |
| 知识库文档 | `data/blobs` 或 MinIO/S3 | `STUDIO_BLOB_STORE` 切换；S3 走 path-style |
| 向量索引 | `data/qdrant` | 本地文件，单机有效 |
| agent 工作目录 | `workspaces/` | 本地目录，随节点变化 |

> 向量索引与工作目录仍是节点本地状态；多副本部署时需把两者换成共享存储
> （Qdrant Server、共享卷或对象存储），否则跨副本不可见。

## 质量门禁

```powershell
./scripts/check.ps1                 # 后端 ruff + 单测；前端 eslint + 类型检查
./scripts/check.ps1 -Integration    # 额外跑接口回归（需后端已在 8000 启动）
./scripts/check.ps1 -Build          # 额外执行一次前端生产构建
```

后端测试位于 `server/tests`：`test_units.py` 不依赖服务，`test_api.py` 需要
可登录的管理员账号，默认读取 `STUDIO_TEST_USER` / `STUDIO_TEST_PASSWORD`
（缺省 `111` / `123456`），服务不可达时自动跳过。后端解释器默认用
`/home/suhm/anaconda3/envs/agentscope/bin/python`，可用 `STUDIO_PYTHON` 覆盖。

## License

[MIT](LICENSE)
