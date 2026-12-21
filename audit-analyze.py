#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Prompt audit analyzer for new-api (table: prompt_audit).

Usage:
  python audit-analyze.py recent [N]
  python audit-analyze.py user <username> [N]
  python audit-analyze.py search <keyword> [N]
  python audit-analyze.py show <id>
  python audit-analyze.py stats
  python audit-analyze.py export [output.jsonl]
"""
import os
import sys
import json
import sqlite3
import datetime
from collections import Counter

DB_PATH = os.environ.get("SQLITE_PATH", r"D:\share\wk\tools\new-api\data\one-api.db")

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def open_db():
    if not os.path.exists(DB_PATH):
        print("数据库不存在: " + DB_PATH)
        sys.exit(1)
    db = sqlite3.connect(DB_PATH)
    db.row_factory = sqlite3.Row
    return db


def fmt_ts(v):
    try:
        return datetime.datetime.fromtimestamp(int(v)).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return str(v)


def shorten(s, n=64):
    s = str(s or "").replace("\n", " ").replace("\r", " ")
    return s if len(s) <= n else s[:n] + "..."


def last_prompt(request_json):
    try:
        obj = json.loads(request_json)
    except Exception:
        return shorten(request_json)
    for key in ("messages", "contents", "input"):
        msgs = obj.get(key)
        if isinstance(msgs, list) and msgs:
            last = msgs[-1]
            content = last.get("content") if isinstance(last, dict) else last
            if isinstance(content, list):
                content = " ".join(
                    str(x.get("text", "")) for x in content if isinstance(x, dict)
                )
            return shorten(content)
    if isinstance(obj.get("prompt"), str):
        return shorten(obj["prompt"])
    if isinstance(obj.get("query"), str):
        return shorten(obj["query"])
    return shorten(request_json)


def print_table(headers, rows):
    widths = [len(h) for h in headers]
    for row in rows:
        for i, cell in enumerate(row):
            widths[i] = max(widths[i], len(str(cell)))
    line = "  ".join(str(h).ljust(widths[i]) for i, h in enumerate(headers))
    print(line)
    print("-" * len(line))
    for row in rows:
        print("  ".join(str(c).ljust(widths[i]) for i, c in enumerate(row)))


def cmd_recent(db, args):
    n = int(args[0]) if args and args[0].isdigit() else 20
    rows = db.execute(
        "SELECT id,created_at,username,token_name,model,format,request_json "
        "FROM prompt_audit ORDER BY id DESC LIMIT ?",
        (n,),
    ).fetchall()
    table = [
        (
            r["id"],
            fmt_ts(r["created_at"]),
            r["username"] or "-",
            r["token_name"] or "-",
            r["model"] or "-",
            r["format"] or "-",
            last_prompt(r["request_json"]),
        )
        for r in rows
    ]
    print_table(
        ["ID", "时间", "用户", "令牌", "模型", "格式", "最后一条消息"],
        table,
    )
    print("\n共 %d 条。用 show <id> 查看完整上下文。" % len(rows))


def cmd_user(db, args):
    if not args:
        print("用法: audit-analyze.py user <用户名> [N]")
        return
    name = args[0]
    n = int(args[1]) if len(args) > 1 and args[1].isdigit() else 50
    rows = db.execute(
        "SELECT id,created_at,username,token_name,model,request_id,request_json "
        "FROM prompt_audit WHERE username LIKE ? ORDER BY id DESC LIMIT ?",
        ("%" + name + "%", n),
    ).fetchall()
    table = [
        (
            r["id"],
            fmt_ts(r["created_at"]),
            r["token_name"] or "-",
            r["model"] or "-",
            r["request_id"][:16] if r["request_id"] else "-",
            last_prompt(r["request_json"]),
        )
        for r in rows
    ]
    print_table(["ID", "时间", "令牌", "模型", "请求ID", "最后一条消息"], table)
    print("\n用户 %s 共 %d 条。" % (name, len(rows)))


def cmd_search(db, args):
    if not args:
        print("用法: audit-analyze.py search <关键词> [N]")
        return
    kw = args[0]
    n = int(args[1]) if len(args) > 1 and args[1].isdigit() else 50
    escaped = kw.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    rows = db.execute(
        "SELECT id,created_at,username,model,request_json FROM prompt_audit "
        "WHERE request_json LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?",
        ("%" + escaped + "%", n),
    ).fetchall()
    table = [
        (r["id"], fmt_ts(r["created_at"]), r["username"] or "-", r["model"] or "-", last_prompt(r["request_json"]))
        for r in rows
    ]
    print_table(["ID", "时间", "用户", "模型", "最后一条消息"], table)
    print("\n关键词 %r 命中 %d 条。" % (kw, len(rows)))


def cmd_show(db, args):
    if not args or not args[0].isdigit():
        print("用法: audit-analyze.py show <id>")
        return
    row = db.execute("SELECT * FROM prompt_audit WHERE id=?", (int(args[0]),)).fetchone()
    if not row:
        print("未找到 id=%s" % args[0])
        return
    meta = {
        "id": row["id"],
        "time": fmt_ts(row["created_at"]),
        "user_id": row["user_id"],
        "username": row["username"],
        "token_id": row["token_id"],
        "token_name": row["token_name"],
        "model": row["model"],
        "request_id": row["request_id"],
        "ip": row["ip"],
        "path": row["path"],
        "format": row["format"],
    }
    print("=== 元数据 ===")
    for k, v in meta.items():
        print("  %-12s %s" % (k, v))
    print("\n=== 完整请求上下文 ===")
    try:
        parsed = json.loads(row["request_json"])
        print(json.dumps(parsed, ensure_ascii=False, indent=2))
    except Exception:
        print(row["request_json"])


def cmd_stats(db, args):
    total = db.execute("SELECT COUNT(*) FROM prompt_audit").fetchone()[0]
    print("=== Prompt 审计统计 ===\n")
    print("总记录数: %d" % total)
    if total == 0:
        return
    rng = db.execute("SELECT MIN(created_at), MAX(created_at) FROM prompt_audit").fetchone()
    print("时间范围: %s ~ %s" % (fmt_ts(rng[0]), fmt_ts(rng[1])))
    for label, col in (("用户", "username"), ("模型", "model"), ("令牌", "token_name"), ("格式", "format")):
        rows = db.execute(
            "SELECT %s AS k, COUNT(*) AS c FROM prompt_audit GROUP BY %s ORDER BY c DESC LIMIT 10" % (col, col)
        ).fetchall()
        print("\n--- 按%s ---" % label)
        for r in rows:
            print("  %-24s %6d" % (r["k"] or "-", r["c"]))
    days = db.execute(
        "SELECT date(created_at, 'unixepoch', 'localtime') AS d, COUNT(*) AS c "
        "FROM prompt_audit GROUP BY d ORDER BY d"
    ).fetchall()
    print("\n--- 按日期 ---")
    for r in days[-30:]:
        print("  %-14s %6d" % (r["d"], r["c"]))


def cmd_export(db, args):
    out = args[0] if args else None
    rows = db.execute("SELECT * FROM prompt_audit ORDER BY id").fetchall()
    handle = open(out, "w", encoding="utf-8") if out else sys.stdout
    try:
        for r in rows:
            d = dict(r)
            d["created_at_str"] = fmt_ts(d["created_at"])
            handle.write(json.dumps(d, ensure_ascii=False) + "\n")
    finally:
        if out:
            handle.close()
            print("已导出 %d 条到 %s" % (len(rows), out))


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return
    cmd, args = sys.argv[1], sys.argv[2:]
    db = open_db()
    handlers = {
        "recent": cmd_recent,
        "user": cmd_user,
        "search": cmd_search,
        "show": cmd_show,
        "stats": cmd_stats,
        "export": cmd_export,
    }
    if cmd not in handlers:
        print(__doc__)
        return
    handlers[cmd](db, args)
    db.close()


if __name__ == "__main__":
    main()
