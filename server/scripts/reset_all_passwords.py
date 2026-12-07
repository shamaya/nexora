"""一次性脚本：把所有用户密码重置为默认值 Shm123##。

执行：cd server && python scripts/reset_all_passwords.py
需要先 source 仓库根目录的 .env（server/run.sh 会做同样的事）。
"""
import os
import sys

# 让 agent_platform 可导入
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

# 加载 .env（和 run.sh 一样的方式）
env_path = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".env"))
if os.path.exists(env_path):
    for line in open(env_path, "r", encoding="utf-8"):
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())

import psycopg

from agent_platform.auth import hash_password

NEW_PASSWORD = "Shm123##"

conn_str = os.environ["DATABASE_URL"]
new_hash = hash_password(NEW_PASSWORD)

with psycopg.connect(conn_str) as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT username, password_hash, pw_version FROM users")
        rows = cur.fetchall()
        print(f"[before] {len(rows)} users:")
        for u, ph, pv in rows:
            print(f"  {u}  pw_version={pv}  hash={ph[:20]}...")

        cur.execute(
            "UPDATE users SET password_hash = %s, pw_version = COALESCE(pw_version, 0) + 1",
            (new_hash,),
        )
        updated = cur.rowcount

        cur.execute("SELECT username, pw_version FROM users")
        after = cur.fetchall()
        print(f"\n[after] reset {updated} users to '{NEW_PASSWORD}'")
        for u, pv in after:
            print(f"  {u}  pw_version={pv}")

print("\n✅ 完成。所有旧 JWT token 自动失效（pw_version+1）。")
