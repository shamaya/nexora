# ── 前端多阶段构建 ────────────────────────────────────────────────────────────
# Stage 1: pnpm + vite build
FROM node:22-alpine AS build
RUN corepack enable && corepack prepare pnpm@latest --activate

# 先拷 workspace 定义和 lockfile，最大化缓存命中
WORKDIR /app/web
COPY web/pnpm-workspace.yaml ./
COPY web/pnpm-lock.yaml ./
COPY web/package.json ./
COPY web/backend/package.json ./backend/
COPY web/frontend/package.json ./frontend/

# pnpm install --frozen-lockfile 需要先有完整 lockfile + 所有 package.json
# 后面再把源码拷进去单独 build frontend
RUN pnpm install --frozen-lockfile --ignore-scripts

# 拷源码（tsconfig / vite.config / src / public / components.json 都要）
COPY web/frontend/ ./frontend/

WORKDIR /app/web/frontend
RUN pnpm build

# Stage 2: nginx 提供静态文件
FROM nginx:1.27-alpine AS runtime
COPY --from=build /app/web/frontend/dist /usr/share/nginx/html
COPY web/frontend/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
