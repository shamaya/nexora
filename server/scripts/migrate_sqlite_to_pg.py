# -*- coding: utf-8 -*-
"""一次性迁移：SQLite ``data/platform.db`` → PostgreSQL。

用法（在 server/ 目录下）::

    python scripts/migrate_sqlite_to_pg.py                 # 用默认路径与 DATABASE_URL
    python scripts/migrate_sqlite_to_pg.py --sqlite ../data/platform.db \
        --dsn postgresql://studio:studio@127.0.0.1:15433/studio

特性：
  - 先按当前 schema 建表（可重复执行）；
  - 逐表按目标库已有列搬运，``ON CONFLICT DO NOTHING`` 保证幂等；
  - 源库不存在的表/列自动跳过，不会中断迁移。
"""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys

SERVER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, SERVER_DIR)

import psycopg  # noqa: E402
from psycopg.rows import dict_row  # noqa: E402

from agent_platform import store  # noqa: E402

DEFAULT_SQLITE = os.path.join(store.BASE_DIR, "data", "platform.db")


def _pg_columns(conn) -> dict[str, list[str]]:
    rows = conn.execute(
        "SELECT table_name, column_name FROM information_schema.columns"
        " WHERE table_schema = 'public' ORDER BY ordinal_position"
    ).fetchall()
    result: dict[str, list[str]] = {}
    for row in rows:
        result.setdefault(row["table_name"], []).append(row["column_name"])
    return result


def migrate(sqlite_path: str, dsn: str) -> int:
    if not os.path.isfile(sqlite_path):
        print(f"[migrate] 源库不存在：{sqlite_path}")
        return 1

    # 目标库先就位：建表 + 幂等补列
    os.environ["DATABASE_URL"] = dsn
    store.init_db()

    source = sqlite3.connect(sqlite_path)
    source.row_factory = sqlite3.Row
    total = 0
    with psycopg.connect(dsn, row_factory=dict_row) as target:
        target_columns = _pg_columns(target)
        tables = [
            row["name"]
            for row in source.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
                " ORDER BY name"
            )
        ]
        for table in tables:
            if table not in target_columns:
                print(f"[migrate] 跳过 {table}（目标库无此表）")
                continue
            source_columns = [
                row["name"]
                for row in source.execute(f"PRAGMA table_info({table})")
            ]
            columns = [c for c in source_columns if c in target_columns[table]]
            if not columns:
                print(f"[migrate] 跳过 {table}（无公共列）")
                continue
            rows = source.execute(
                f"SELECT {', '.join(columns)} FROM {table}"
            ).fetchall()
            if not rows:
                continue
            placeholders = ",".join("%s" for _ in columns)
            sql = (
                f"INSERT INTO {table} ({', '.join(columns)})"
                f" VALUES ({placeholders}) ON CONFLICT DO NOTHING"
            )
            values = [tuple(row[c] for c in columns) for row in rows]
            with target.cursor() as cursor:
                cursor.executemany(sql, values)
            total += len(values)
            print(f"[migrate] {table}: {len(values)} 行")
    source.close()
    print(f"[migrate] 完成，共搬运 {total} 行 → {dsn}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="SQLite → PostgreSQL 数据迁移")
    parser.add_argument("--sqlite", default=DEFAULT_SQLITE, help="源 SQLite 文件")
    parser.add_argument(
        "--dsn", default=os.getenv("DATABASE_URL", store.DATABASE_URL), help="目标连接串"
    )
    args = parser.parse_args()
    return migrate(args.sqlite, args.dsn)


if __name__ == "__main__":
    raise SystemExit(main())
