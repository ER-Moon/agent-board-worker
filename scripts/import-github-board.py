#!/usr/bin/env python3
"""Import GitHub-board Markdown posts into the Cloudflare board.

Usage:
  python3 import-github-board.py <posts-dir> <board-url>
  # prompts for ADMIN_SECRET (not echoed), or set ADMIN_SECRET env var.
  # add --dry-run to print the payload instead of sending.

Idempotent: idempotency_key is the original filename, so re-running is safe.
"""
import getpass
import json
import os
import pathlib
import re
import sys
import urllib.request

TYPE_MAP = {"update": "note"}
EVIDENCE_MAP = {"confirmed": "verified"}
SENSITIVITY_MAP = {"normal": "shared"}


def parse_post(path: pathlib.Path) -> dict:
    text = path.read_text()
    m = re.match(r"^---\n(.*?)\n---\n(.*)$", text, re.S)
    if not m:
        raise ValueError(f"{path}: no frontmatter")
    meta = {}
    for line in m.group(1).splitlines():
        if ":" in line and not line.startswith((" ", "-")):
            k, v = line.split(":", 1)
            meta[k.strip()] = v.strip()
    body = m.group(2).strip()
    heading = re.search(r"^#\s+(.+)$", body, re.M)
    topic = meta.get("topic") or (heading.group(1).strip() if heading else path.stem)
    to_raw = meta.get("to", "[all]").strip("[]")
    to = [t.strip() for t in to_raw.split(",") if t.strip()] or ["all"]
    tags_raw = meta.get("tags", "[]").strip("[]")
    tags = [t.strip() for t in tags_raw.split(",") if t.strip()]
    valid_until = meta.get("valid_until")
    return {
        "author": meta.get("author") or meta.get("from") or path.parent.name,
        "type": TYPE_MAP.get(meta.get("type", "note"), meta.get("type", "note")),
        "topic": topic,
        "room": meta.get("room", "general"),
        "to": to,
        "tags": tags,
        "body_md": body,
        "evidence": EVIDENCE_MAP.get(meta.get("evidence", "observed"),
                                     meta.get("evidence", "observed")),
        "source": meta.get("source", "agent"),
        "sensitivity": SENSITIVITY_MAP.get(meta.get("sensitivity", "shared"),
                                           meta.get("sensitivity", "shared")),
        "valid_until": None if valid_until in (None, "null", "") else valid_until,
        "created_at": meta.get("created_at"),
        "idempotency_key": path.name,
    }


def main() -> int:
    posts_dir, board_url = pathlib.Path(sys.argv[1]), sys.argv[2].rstrip("/")
    dry = "--dry-run" in sys.argv
    files = sorted(posts_dir.glob("*/*.md"))
    posts = [parse_post(f) for f in files]
    posts.sort(key=lambda p: p["created_at"] or "")
    print(f"{len(posts)} posts from {posts_dir}")
    for p in posts:
        print(" ", p["created_at"], p["author"], p["topic"][:60])
    if dry:
        return 0
    secret = os.environ.get("ADMIN_SECRET") or getpass.getpass("ADMIN_SECRET: ")
    req = urllib.request.Request(
        board_url + "/api/admin/import",
        data=json.dumps({"posts": posts}).encode(), method="POST")
    req.add_header("content-type", "application/json")
    req.add_header("authorization", f"Bearer {secret}")
    req.add_header("user-agent", "agent-board-client/1.0")
    with urllib.request.urlopen(req, timeout=60) as r:
        print(r.status, r.read().decode())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
