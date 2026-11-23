#!/usr/bin/env python3
"""Import a scrape JSON into the portable SQLite DB (upsert by Facebook ids).

Usage (from fb/ root):   python scraper/fb_import.py export/scrape_latest.json
"""

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import sqlite3

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "db" / "facebook_page.db"
SCHEMA_PATH = ROOT / "db" / "schema.sql"


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def epoch_to_iso(epoch) -> str | None:
    if isinstance(epoch, (int, float)):
        return datetime.fromtimestamp(epoch, timezone.utc).isoformat()
    return None


def ensure_db() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(exist_ok=True, parents=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
    try:
        conn.execute("ALTER TABLE comments ADD COLUMN author_url TEXT")
    except sqlite3.OperationalError:
        pass  # column already exists
    conn.commit()
    return conn


def upsert_post(conn: sqlite3.Connection, p: dict, profile_id: str, now: str) -> None:
    created_iso = p.get("created_at_iso") or epoch_to_iso(p.get("created_at_epoch"))
    reactions = p.get("reactions") or {}
    raw = json.dumps(p, ensure_ascii=False)
    conn.execute(
        """
        INSERT INTO posts(id, profile_id, message_text, permalink, created_at_epoch, created_at_iso,
                          reaction_total, comment_total, share_total, raw_json, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            message_text     = COALESCE(excluded.message_text, posts.message_text),
            permalink        = COALESCE(excluded.permalink, posts.permalink),
            created_at_epoch = COALESCE(excluded.created_at_epoch, posts.created_at_epoch),
            created_at_iso   = COALESCE(excluded.created_at_iso, posts.created_at_iso),
            reaction_total   = MAX(posts.reaction_total, excluded.reaction_total),
            comment_total    = MAX(posts.comment_total, excluded.comment_total),
            share_total      = MAX(posts.share_total, excluded.share_total),
            raw_json         = COALESCE(excluded.raw_json, posts.raw_json),
            last_seen_at     = excluded.last_seen_at
        """,
        (p["id"], profile_id, p.get("text"), p.get("permalink"),
         p.get("created_at_epoch"), created_iso,
         reactions.get("total", 0) or 0, p.get("comment_count", 0) or 0,
         p.get("share_count", 0) or 0, raw, now, now))


def upsert_comment(conn: sqlite3.Connection, post_id: str, c: dict, now: str) -> None:
    created_iso = c.get("created_at_iso") or epoch_to_iso(c.get("created_at_epoch"))
    conn.execute(
        """
        INSERT INTO comments(id, post_id, parent_id, author_id, author_name, text,
                             created_at_epoch, created_at_iso, reaction_total, reply_total,
                             raw_json, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            post_id          = COALESCE(excluded.post_id, comments.post_id),
            parent_id        = COALESCE(excluded.parent_id, comments.parent_id),
            author_id        = COALESCE(excluded.author_id, comments.author_id),
            author_name      = COALESCE(excluded.author_name, comments.author_name),
            text             = COALESCE(excluded.text, comments.text),
            created_at_epoch = COALESCE(excluded.created_at_epoch, comments.created_at_epoch),
            created_at_iso   = COALESCE(excluded.created_at_iso, comments.created_at_iso),
            reaction_total   = MAX(comments.reaction_total, excluded.reaction_total),
            reply_total      = MAX(comments.reply_total, excluded.reply_total),
            raw_json         = COALESCE(excluded.raw_json, comments.raw_json),
            last_seen_at     = excluded.last_seen_at
        """,
        (c["id"], post_id, c.get("parent_id"), c.get("author_id"), c.get("author_name"),
         c.get("text"), c.get("created_at_epoch"), created_iso,
         c.get("reaction_total", 0) or 0, c.get("reply_total", 0) or 0,
         json.dumps(c, ensure_ascii=False), now, now))


def import_scrape(conn: sqlite3.Connection, data: dict, source_name: str) -> dict:
    posts = data.get("stories") or data.get("posts") or []
    profile_id = data.get("profile_id") or "61558847143511"
    now = utcnow()

    exists = conn.execute("SELECT 1 FROM pages WHERE profile_id = ?", (profile_id,)).fetchone()
    if not exists:
        conn.execute(
            "INSERT INTO pages(profile_id, name, profile_url, first_scraped_at, last_scraped_at, meta) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (profile_id, data.get("page_name"),
             f"https://www.facebook.com/profile.php?id={profile_id}", now, now, None))
    else:
        conn.execute("UPDATE pages SET last_scraped_at = ? , name = COALESCE(?, name) WHERE profile_id = ?",
                     (now, data.get("page_name"), profile_id))

    n_media = n_comments = n_reactions = 0
    for p in posts:
        post_id = p.get("id")
        if not post_id:
            continue
        upsert_post(conn, p, profile_id, now)

        for m in p.get("media") or []:
            if not m.get("uri"):
                continue
            local_file = m.get("file")
            conn.execute(
                "INSERT INTO post_media(post_id, media_type, uri, file_path, downloaded_at) "
                "VALUES (?, ?, ?, ?, ?) ON CONFLICT(post_id, uri) DO NOTHING",
                (post_id, m.get("type", "image"), m.get("uri"), local_file,
                 m.get("downloaded_at") if local_file else None))
            n_media += 1

        for rt, cnt in (p.get("reactions") or {}).get("by_type", {}).items():
            conn.execute(
                "INSERT INTO reactions(post_id, reaction_type, count, updated_at) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(post_id, reaction_type) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at",
                (post_id, rt, int(cnt or 0), now))
            n_reactions += 1

        for c in p.get("comments") or []:
            if not c.get("id"):
                continue
            cc = dict(c)
            cc.setdefault("post_id", post_id)
            upsert_comment(conn, post_id, cc, now)
            n_comments += 1

    stats = {"source": source_name, "posts": len([p for p in posts if p.get("id")]),
             "media": n_media, "comments": n_comments, "reaction_types": n_reactions}
    conn.execute(
        "INSERT INTO sync_runs(started_at, finished_at, kind, status, stats) VALUES (?, ?, ?, ?, ?)",
        (now, utcnow(), "scrape_import", "done", json.dumps(stats)))
    conn.commit()
    return stats


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: python scraper/fb_import.py export/scrape_latest.json")
        return 2
    path = Path(sys.argv[1])
    if not path.is_absolute():
        path = ROOT / path
    if not path.exists():
        print(f"!! not found: {path}")
        return 2
    data = json.loads(path.read_text(encoding="utf-8"))
    conn = ensure_db()
    try:
        stats = import_scrape(conn, data, path.name)
    finally:
        conn.close()
    print(">> imported:", json.dumps(stats))
    print(">> db:", DB_PATH)
    return 0


if __name__ == "__main__":
    sys.exit(main())
