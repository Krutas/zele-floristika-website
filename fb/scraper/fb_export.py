#!/usr/bin/env python3
"""Export the full DB as a clean JSON feed for the future website.

Output: export/website_latest.json (+ dated snapshot). The website sync
script consumes this file. Usage: python scraper/fb_export.py
"""

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "db" / "facebook_page.db"
EXPORT_DIR = ROOT / "export"


def fetch_export() -> dict:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    page = conn.execute("SELECT * FROM pages LIMIT 1").fetchone()
    if page is None:
        raise SystemExit("!! db is empty - run the scraper + fb_import.py first")
    posts = conn.execute(
        "SELECT * FROM posts ORDER BY created_at_epoch DESC, first_seen_at DESC").fetchall()
    out_posts = []
    for p in posts:
        media = conn.execute(
            "SELECT id, media_type, uri, file_path, downloaded_at FROM post_media "
            "WHERE post_id = ? ORDER BY id", (p["id"],)).fetchall()
        reactions = conn.execute(
            "SELECT reaction_type, count FROM reactions WHERE post_id = ? ORDER BY count DESC",
            (p["id"],)).fetchall()
        comments = conn.execute(
            "SELECT id, parent_id, author_id, author_name, text, created_at_epoch, created_at_iso, "
            "reaction_total, reply_total FROM comments WHERE post_id = ? ORDER BY created_at_epoch",
            (p["id"],)).fetchall()
        out_posts.append({
            "id": p["id"],
            "text": p["message_text"],
            "permalink": p["permalink"],
            "created_at_epoch": p["created_at_epoch"],
            "created_at_iso": p["created_at_iso"],
            "reactions": {
                "total": p["reaction_total"],
                "by_type": {r["reaction_type"]: r["count"] for r in reactions},
            },
            "comment_count": p["comment_total"],
            "share_count": p["share_total"],
            "media": [{"type": m["media_type"], "uri": m["uri"], "file": m["file_path"],
                       "downloaded_at": m["downloaded_at"]} for m in media],
            "comments": [dict(c) for c in comments],
            "first_seen_at": p["first_seen_at"],
            "last_seen_at": p["last_seen_at"],
        })
    result = {
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "profile_id": page["profile_id"],
        "page_name": page["name"],
        "profile_url": page["profile_url"],
        "post_count": len(out_posts),
        "media_base_url": "media/",  # website should prefix this with its own host/path
        "posts": out_posts,
    }
    conn.close()
    return result


def main() -> int:
    result = fetch_export()
    EXPORT_DIR.mkdir(exist_ok=True, parents=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    out = EXPORT_DIR / f"website_{stamp}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    (EXPORT_DIR / "website_latest.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f">> wrote {out}")
    print(">> wrote export/website_latest.json (this is the file the website sync uses)")
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(main())

