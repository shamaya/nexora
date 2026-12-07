---
name: neo4j-tools
description: 直接执行 Cypher 查询或 .cypher 文件，读写用户私有的知识图谱。支持多图谱（graph_id），自动注入用户隔离参数。
---

# Neo4j 知识图谱工具

本技能通过后端 REST API 读写 Nexus 内嵌的 Neo4j 图数据库。
Nexora 部署时已经把 Neo4j 起好，URI 默认 `bolt://neo4j:7687`。

## 什么时候用

- 用户让你查知识图谱（"看看公司关系图谱里有哪些公司"、"张三和李四是什么关系"）
- 用户让你往图谱里加点东西（"把这段公司资料存成知识图谱"）
- 你需要跑一段 .cypher 文件批量写入

## 核心概念：多图谱 + 隔离

每个用户拥有多个独立的**图谱（graph）**。图谱靠两个属性隔离：

| 属性 | 来源 | 作用 |
|---|---|---|
| `owner` | 后端从认证 token 自动注入 | 用户隔离——你永远看不到别人的节点 |
| `graph_id` | 调用 API 时作为 query param 传入 | 多图谱命名空间——一个用户可以有"公司关系图谱"、"产品依赖图谱"等多个独立图 |

**规则：**
- **查询时**——传 `?graph_id=xxx` 就只查这个图；不传则查当前用户所有图
- **写入时**——Cypher 里必须用 `SET n.owner = $user_id, n.graph_id = $graph_id`，否则后端注入的 params 没用上，节点就成了"孤儿"（以后按 graph_id 查不到）

后端自动把 `$user_id` 和可选的 `$graph_id` 注入到 Cypher 参数里，你**不需要**自己在 params 里传这两个值。

## 先列一下自己有哪些图谱

每次涉及图谱时，**先查一下用户有哪些图**：

```bash
curl -X GET http://localhost:8000/platform/neo4j/graphs \
  -H "Authorization: Bearer $TOKEN"
```

返回示例：
```json
{
  "graphs": [
    {"graph_id": "3406163e16d94c5d", "name": "公司关系图谱", "node_count": 2, "edge_count": 1},
    {"graph_id": "53c9ca52241442f9", "name": "产品依赖图谱", "node_count": 3, "edge_count": 2}
  ]
}
```

然后用 graph_id 调用后续端点。如果用户没说具体是哪个图，**先问一下**。

## 可用端点

### 1. 列出图谱（graph_id、名字、节点数、边数）

```bash
GET /platform/neo4j/graphs
```

### 2. 跑一段 Cypher

```bash
# 查询公司关系图谱里的所有节点
curl -X POST "http://localhost:8000/platform/neo4j/query?graph_id=3406163e16d94c5d" \
  -H "Content-Type: application/json" \
  -d '{"cypher": "MATCH (n) RETURN n LIMIT 100", "params": {}}'

# 写入（MERGE 幂等 + 必须 SET owner/graph_id）
curl -X POST "http://localhost:8000/platform/neo4j/query?graph_id=3406163e16d94c5d" \
  -H "Content-Type: application/json" \
  -d '{
    "cypher": "MERGE (c:Company {name: $name}) SET c.owner = $user_id, c.graph_id = $graph_id, c.founded = $year RETURN c",
    "params": {"name": "Nexora", "year": 2024}
  }'
```

### 3. 新建图谱

```bash
curl -X POST http://localhost:8000/platform/neo4j/graphs \
  -H "Content-Type: application/json" \
  -d '{"name": "我的新图谱", "description": "存点东西"}'
# 返回 graph_id，以后调用 /query 都带这个 graph_id
```

### 4. 跑一段 .cypher 文件

POST multipart，字段名 `file`。每条语句末尾 `;` 分隔。

### 5. 图谱概览 / 可视化

```bash
GET /platform/neo4j/summary?graph_id=xxx       # 标签 / 关系类型计数
GET /platform/neo4j/graph?graph_id=xxx&limit=200  # 节点 + 一跳边（前端 SVG 用）
```

### 6. 健康检查

```bash
GET /platform/neo4j/health
```

## Cypher 模板

### 写入（幂等 MERGE + 必须 SET 隔离属性）

```cypher
// 节点
MERGE (c:Company {name: $name})
SET c.owner = $user_id, c.graph_id = $graph_id,
    c.founded = $year, c.industry = $industry

// 边
MATCH (c:Company {name: $company}), (p:Person {name: $person})
SET c.owner = $user_id, c.graph_id = $graph_id,
    p.owner = $user_id, p.graph_id = $graph_id
MERGE (p)-[:FOUNDED]->(c)
```

### 查询（查询时后端会自动按 owner + graph_id 过滤）

```cypher
// 某个图谱里的所有公司（graph_id 通过 query param 传）
MATCH (c:Company) WHERE c.owner = $user_id AND c.graph_id = $graph_id
RETURN c.name, c.founded

// 两跳关系
MATCH (a:Person {name: $name})-[r]-(b)-[r2]-(c:Company)
RETURN labels(b) AS mid_labels, c.name AS company
```

**也可以不显式写 `WHERE c.owner = $user_id AND c.graph_id = $graph_id`**——如果你直接对图谱端点调 `/graph` 或 `/summary`，后端已经帮你过滤了。但在 `/query` 里跑任意 Cypher 时，为了安全还是写上。

## 注意事项

- 单次 Cypher 上限 50 KB，.cypher 文件上限 500 KB
- 写入**务必用 MERGE 而非 CREATE**——用户反复触发时 MERGE 保证幂等
- 写入**必须 SET `owner` 和 `graph_id` 属性**（`SET n.owner = $user_id, n.graph_id = $graph_id`），否则节点会成孤儿
- 管理员加 `?all=true` 可看全库（普通用户无效）
- 查询超时默认 60s，批量写入 120s
- Neo4j 未起时返回 503

## 典型工作流

1. 用户说"帮我查公司关系图谱里有哪些公司"
2. 先调 `GET /platform/neo4j/graphs` 确认哪个是"公司关系图谱" → 拿到 graph_id
3. 调 `POST /platform/neo4j/query?graph_id=xxx`，Cypher `MATCH (c:Company) WHERE c.owner = $user_id AND c.graph_id = $graph_id RETURN c.name`
4. 结果返回给用户，**不需要处理 graph_id 和 owner 的注入细节**——后端帮你搞定

1. 用户说"把这段资料存进产品依赖图谱"
2. `GET /platform/neo4j/graphs` 拿到产品依赖图谱的 graph_id（如果没有就 `POST /platform/neo4j/graphs` 新建）
3. 调 `POST /platform/neo4j/query?graph_id=xxx`，MERGE + SET owner/graph_id 写入
