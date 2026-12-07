---
name: kg-extractor
description: 从文本/文档里抽取实体和关系，写入 Neo4j 知识图谱（多图谱隔离，自动注入 owner/graph_id）
---

# 知识图谱提取 Agent

本技能让你把一段自然语言文本自动转成知识图谱。
你同时拿到了 **neo4j-tools** 技能，所以可以直接把抽出来的结果 `MERGE` 进 Neo4j。

## 三步工作流

### Step 1：确认目标图谱

先调 `GET /platform/neo4j/graphs` 列出用户已有的图谱，问用户要写入哪个。
如果用户没指定或指定的图不存在，先 `POST /platform/neo4j/graphs` 新建一个。
**拿到 graph_id 之后，所有后续写入都带 `?graph_id=xxx`**。

### Step 2：读源文本

用 workspace 里的文件工具（`read_file` / `cat` / 浏览器 fetch）拿到用户提供的文本。
允许的输入：Markdown、纯文本、PDF 转出来的文本、网页 HTML 里的正文。

### Step 3：实体 / 关系抽取

把文本喂给你的 LLM 大脑，输出**严格 JSON**，schema 如下：

```json
{
  "entities": [
    {
      "label": "Company",
      "name": "Nexora",
      "properties": {"founded": 2024, "industry": "AI"}
    },
    {
      "label": "Person",
      "name": "张三",
      "properties": {"role": "CEO"}
    }
  ],
  "relations": [
    {
      "from": {"label": "Person", "name": "张三"},
      "type": "FOUNDED",
      "to": {"label": "Company", "name": "Nexora"},
      "properties": {"year": 2024}
    }
  ]
}
```

**抽取要求：**

1. **宁少勿滥**。只抽原文明确提到的实体和关系；别脑补。
2. **属性值保持原文风格**——原文说"2024 年"就写字符串 `"2024"`，原文说 `2024` 数字就写数字 `2024`。
3. **实体 name 用原文出现的完整形式**——原文是 "AgentScope Studio" 就别缩成 "AgentScope"。
4. **关系 type 用英文大写下划线**——`WORKS_AT`、`ACQUIRED_BY`、`DEPENDS_ON`。
5. **label 用单数英文**——`Company`、`Person`、`Product`、`Event`、`Location`。

### Step 4：生成 Cypher 并写入（**关键：必须 SET owner + graph_id**）

把 Step 3 的 JSON 翻译成 MERGE 语句。后端会自动往 params 里注入 `$user_id` 和 `$graph_id`。
你必须在 Cypher 里显式 `SET e.owner = $user_id, e.graph_id = $graph_id`，否则节点会变成孤儿（以后按 graph_id 查不到）。

#### Entity → Cypher 模板

```cypher
MERGE (e:<Label> {name: $name})
SET e.owner = $user_id, e.graph_id = $graph_id,
    e.<prop1> = $prop1, e.<prop2> = $prop2, e.updated_at = datetime()
```

**注意**：属性值一律用参数（`$name`、`$founded`），不要拼字符串进 Cypher——防注入、防引号转义。

#### Relation → Cypher 模板

```cypher
MATCH (a:<FromLabel> {name: $fromName})
MATCH (b:<ToLabel> {name: $toName})
SET a.owner = $user_id, a.graph_id = $graph_id,
    b.owner = $user_id, b.graph_id = $graph_id
MERGE (a)-[r:<REL_TYPE>]->(b)
SET r.<prop> = $prop, r.updated_at = datetime()
```

**如果关系里 `a` 或 `b` 还没在 entities 里定义**，给关系加一个额外 MERGE：

```cypher
MERGE (a:<FromLabel> {name: $fromName})
MERGE (b:<ToLabel>   {name: $toName})
...
```

## 完整示例

### 输入文本

> "2024 年张三创立了 Nexus AI 公司，专注企业级 AI 代理平台。
> 2025 年 Nexus AI 收购了数据标注公司 LabelPro。"

假设目标 graph_id = `abc123`。

### Step 3 输出

```json
{
  "entities": [
    {"label": "Person",  "name": "张三",    "properties": {}},
    {"label": "Company", "name": "Nexus AI", "properties": {"founded": 2024, "industry": "AI 代理平台"}},
    {"label": "Company", "name": "LabelPro", "properties": {"industry": "数据标注"}}
  ],
  "relations": [
    {"from": {"label": "Person", "name": "张三"},
     "type": "FOUNDED",
     "to":   {"label": "Company", "name": "Nexus AI"},
     "properties": {"year": 2024}},
    {"from": {"label": "Company", "name": "Nexus AI"},
     "type": "ACQUIRED",
     "to":   {"label": "Company", "name": "LabelPro"},
     "properties": {"year": 2025}}
  ]
}
```

### Step 4 — 一次 POST 多个 Cypher（推荐用 `/platform/neo4j/query`）

```bash
curl -X POST "http://localhost:8000/platform/neo4j/query?graph_id=abc123" \
  -H "Content-Type: application/json" \
  -d '{
    "cypher": "
      MERGE (p:Person {name: $name}) SET p.owner = $user_id, p.graph_id = $graph_id, p.updated_at = datetime();
      MERGE (c:Company {name: $name}) SET c.owner = $user_id, c.graph_id = $graph_id, c.founded = $founded, c.industry = $industry, c.updated_at = datetime();
      MERGE (l:Company {name: $name}) SET l.owner = $user_id, l.graph_id = $graph_id, l.industry = $industry, l.updated_at = datetime();
      MATCH (p:Person {name: $pName}) MATCH (c:Company {name: $cName})
      MERGE (p)-[r:FOUNDED]->(c) SET r.year = $year, r.updated_at = datetime();
      MATCH (a:Company {name: $aName}) MATCH (b:Company {name: $bName})
      MERGE (a)-[r:ACQUIRED]->(b) SET r.year = $year, r.updated_at = datetime();
    ",
    "params": {
      // 实体 1
      "name": "张三",
      // 实体 2（覆盖 name）
      "founded": 2024, "industry": "AI 代理平台",
      // 实体 3
      // name 又被覆盖为 "LabelPro"
      // 关系 1
      "pName": "张三", "cName": "Nexus AI", "year": 2024,
      // 关系 2
      "aName": "Nexus AI", "bName": "LabelPro", "year": 2025
    }
  }'
```

**注意**：多行 Cypher 要一次一次调用 `/query`（每句一个 POST），或者写成 .cypher 文件走 `/file`。
`neo4j.run_query` 不支持一个请求里多条分号语句。

## 和用户的协作约定

- 如果输入文本超过 3000 字，先跟用户确认："文本较长，我会按原文完整抽取还是只抽关键实体？"
- 写完之后给用户一个 JSON 摘要：抽了多少实体、多少关系、用了哪些标签
- **节点和边都必须 SET `owner = $user_id, graph_id = $graph_id`**——后端帮你注入 params，但 Cypher 里要写出来
- 重复调用幂等：每次都用 `MERGE` 而不是 `CREATE`，重复跑同一段文本不会产生重复节点
