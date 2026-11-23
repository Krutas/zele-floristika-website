#!/usr/bin/env python3
"""Backfill people (every commenter + page owner): profile link + avatar photo.

Scans the archived GraphQL payloads for author nodes, upserts them into
the `people` table, downloads missing avatars to media/avatars/, and links
every comment row to its author id (comments.author_id already holds it;
this keeps it in sync with names/urls too).

Usage:  .venv/bin/python scraper/fb_people.py
"""

import glob
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scraper"))
DB_PATH = ROOT / "db" / "facebook_page.db"
RAW_GLOB = ROOT / "export" / "raw_graphql" / "*" / "payload_*.json"
MEDIA_DIR = ROOT / "media" / "avatars"


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def ensure_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.executescript((ROOT / "db" / "schema.sql").read_text(encoding="utf-8"))
    return conn


def collect_people_and_avatar_links():
    """Scan archive payloads for author nodes.

    Returns (people: dict author_id -> info, comment_author_links: dict
    comment_id -> author_id) so comments can be re-verified against actual
    comment nodes (not just what earlier imports recorded).
    """
    def walk(o):
        if isinstance(o, dict):
            yield o
            for v in o.values():
                yield from walk(v)
        elif isinstance(o, list):
            for v in o:
                yield from walk(v)

    people: dict[str, dict] = {}
    links: dict[str, str] = {}
    seen_files = 0
    for f in sorted(glob.glob(str(ROOT / "export" / "raw_graphql" / "*" / "payload_*.json"))):
        try:
            pl = json.load(open(f, encoding="utf-8"))
        except Exception:
            continue
        seen_files += 1
        for n in walk(pl):
            if not isinstance(n, dict):
                continue
            author = n.get("author")
            if isinstance(author, dict) and isinstance(author.get("id"), str):
                aid = author["id"]
                if aid not in people:
                    people[aid] = {"name": author.get("name"), "url": author.get("url")}
                else:
                    people[aid] = {**people[aid], **{k: v for k, v in {
                        "name": author.get("name"), "url": author.get("url")}.items() if v}}
                if isinstance(n.get("id"), str) and n["id"].startswith("Y29tbWVudA=="):
                    links[n["id"]] = aid
                pic = author.get("profile_picture_depth_0") or author.get(
                    "profile_picture_depth_1") or author.get("profile_picture_depth_0_increased")
                if isinstance(pic, dict) and pic.get("uri"):
                    people[aid]["avatar"] = people[aid].get("avatar") or pic["uri"]
    return people, links, seen_files


def upsert_people(conn: sqlite3.Connection, people: dict) -> tuple[int, int]:
    ts = now()
    added = updated = 0
    for aid, info in people.items():
        row = conn.execute("SELECT author_id FROM people WHERE author_id = ?", (aid,)).fetchone()
        if row is None:
            conn.execute(
                "INSERT INTO people(author_id, name, profile_url, avatar_uri, first_seen_at, last_seen_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (aid, info.get("name"), info.get("url"), info.get("avatar"), ts, ts))
            added += 1
        else:
            conn.execute(
                "UPDATE people SET name = COALESCE(?, name), profile_url = COALESCE(?, profile_url), "
                "avatar_uri = COALESCE(?, avatar_uri), last_seen_at = ? WHERE author_id = ?",
                (info.get("name"), info.get("url"), info.get("avatar"), ts, aid))
            updated += 1
    return added, updated


def download_avatars(conn: sqlite3.Connection) -> tuple[int, int]:
    import requests
    import hashlib
    MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    rows = conn.execute(
        "SELECT author_id, avatar_uri FROM people WHERE avatar_uri IS NOT NULL "
        "AND avatar_file IS NULL").fetchall()
    ok = fail = 0
    headers = {"User-Agent": "Mozilla/5.0", "Referer": "https://www.facebook.com/"}
    for row in rows:
        dest = MEDIA_DIR / f"{row['author_id']}.jpg"
        if dest.exists():  # already downloaded once — never re-fetch
            rel = str(dest.relative_to(ROOT)).replace("\\", "/")
            conn.execute("UPDATE people SET avatar_file = ? WHERE author_id = ? AND avatar_file IS NULL",
                         (rel, row["author_id"]))
            conn.commit()
            continue
        try:
            r = requests.get(row["avatar_uri"], headers=headers, timeout=30)
            r.raise_for_status()
            ctype = r.headers.get("content-type", "")
            ext = {("image/jpeg"): ".jpg", ("image/png"): ".png", ("image/webp"): ".webp"}.get(ctype, ".jpg")
            dest = MEDIA_DIR / f"{row['author_id']}{ext}"
            dest.write_bytes(r.content)
            rel = str(dest.relative_to(ROOT)).replace("\\", "/")
            conn.execute("UPDATE people SET avatar_file = ? WHERE author_id = ?",
                         (rel, row["author_id"]))
            conn.commit()
            ok += 1
        except Exception as e:
            print(f"  !! avatar fail {row['author_id']}: {str(e)[:60]}")
            fail += 1
    return ok, fail


def relink_comments(conn: sqlite3.Connection, links: dict) -> int:
    n = 0
    for cid, aid in links.items():
        cur = conn.execute("SELECT author_id FROM comments WHERE id = ?", (cid,)).fetchone()
        if cur is not None:
            conn.execute(
                "UPDATE comments SET author_id = COALESCE(author_id, ?) WHERE id = ?",
                (aid, cid))
            n += 1
    conn.commit()
    return n


def main() -> int:
    conn = ensure_db()
    try:
        people, links, seen = collect_people_and_avatar_links()
        print(f">> archive payloads scanned: {seen}; distinct people found: {len(people)}")
        added, updated = upsert_people(conn, people)
        conn.commit()
        print(f">> people: {added} added, {updated} refreshed")
        ok, fail = download_avatars(conn)
        print(f">> avatars: {ok} downloaded, {fail} failed")
        n = relink_comments(conn, links)
        print(f">> comment links reconciled: {n}")
        # summary
        row = conn.execute("""SELECT
            (SELECT COUNT(*) FROM people) AS people,
            (SELECT COUNT(*) FROM people WHERE avatar_file IS NOT NULL) AS avatars,
            (SELECT COUNT(*) FROM comments WHERE author_id IS NOT NULL) AS comments_linked,
            (SELECT COUNT(*) FROM comments) AS comments_total""").fetchone()
        print(f">> totals: {row['people']} people, {row['avatars']} with avatar, "
              f"{row['comments_linked']}/{row['comments_total']} comments linked")
    finally:
        conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
