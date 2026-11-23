#!/usr/bin/env python3
"""Slow, incremental comment-thread capture from the logged-in Chrome.

For every post whose captured comments fall short of its declared total,
opens the post permalink, waits, scrolls gently, clicks "All comments",
extracts the feed payload, and imports immediately (progress survives a
crash). Also fills in posts that had neither text nor media, and finally
fetches avatar-less people's profiles for their photo.

Usage:
  .venv/bin/python scraper/fb_thread_pull.py \
      --chrome path --chromedriver path [--headless] [--max-posts N]
"""

import argparse
import json
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scraper"))
DB_PATH = ROOT / "db" / "facebook_page.db"

from fb_scrape import (  # noqa: E402
    capture_graphql, extract_timeline_payload, find_chrome, make_driver,
    parse_payloads)
from fb_import import ensure_db, import_scrape  # noqa: E402


def log(msg: str) -> None:
    print(msg, flush=True)


def gap_posts(conn, max_posts: int) -> list[dict]:
    """Posts with (declared-captured) comments, biggest gap first."""
    rows = conn.execute("""
        SELECT p.id, p.permalink, p.comment_total,
               (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS got
        FROM posts p
        WHERE p.comment_total > 0
          AND (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) < p.comment_total
        ORDER BY (p.comment_total - (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id)) DESC
        LIMIT ?""", (max_posts,)).fetchall()
    out = []
    for r in rows:
        url = r["permalink"] or (
            f"https://www.facebook.com/permalink.php?story_fbid={r['id']}&id=61558847143511")
        out.append({"id": r["id"], "url": url, "declared": r["comment_total"], "got": r["got"]})
    return out


def contentless_posts(conn) -> list[dict]:
    """Posts with neither text nor media (fetch their page too)."""
    rows = conn.execute("""
        SELECT p.id, p.permalink FROM posts p
        WHERE (p.message_text IS NULL OR p.message_text = '')
          AND NOT EXISTS (SELECT 1 FROM post_media m WHERE m.post_id = p.id)
          AND p.comment_total < 3""").fetchall()
    out = []
    for r in rows:
        url = r["permalink"] or (
            f"https://www.facebook.com/permalink.php?story_fbid={r['id']}&id=61558847143511")
        out.append({"id": r["id"], "url": url, "declared": 0, "got": 0})
    return out


def pull_post(driver, post: dict, max_rounds: int = 10) -> tuple[dict, dict]:
    """Open a permalink page over several gentle rounds.

    Permalink pages key the real content under different ids (e.g. album
    stories carry the comments while the timeline feed row is a wrapper),
    so this returns everything seen: (stories_by_own_id, comments_by_id).
    The caller imports them under their real ids; comments whose decoded
    post id is unknown on the page are attached to the target post.
    """
    driver.get(post["url"])
    time.sleep(4)
    stories_all: dict[str, dict] = {}
    rounds_seen: dict[str, int] = {}
    for rnd in range(max_rounds):
        pls = capture_graphql(driver)
        if pls:
            stories, comments = parse_payloads(pls)
            for k, s in stories.items():
                old = stories_all.get(k)
                if old:
                    have = {c["id"] for c in old.get("comments", [])}
                    for c in s.get("comments", []):
                        if c["id"] not in have:
                            old.setdefault("comments", []).append(c)
                    for m in s.get("media", []):
                        if all(m["uri"] != o["uri"] for o in old.get("media", [])):
                            old.setdefault("media", []).append(m)
                    old["text"] = old.get("text") or s.get("text")
                    old["comment_count"] = max(old.get("comment_count", 0), s.get("comment_count", 0))
                    old["reactions"]["total"] = max(old["reactions"]["total"],
                                                    s["reactions"]["total"])
                    old["share_count"] = max(old.get("share_count", 0), s.get("share_count", 0))
                else:
                    stories_all[k] = s
            for k, c in comments.items():
                rounds_seen.setdefault(k, 0)
            # gently invite the comment section to load more
            driver.execute_script("""
                const els = [...document.querySelectorAll('[aria-label], span, div[role=button]')]
                  .filter(e => { const t=(e.textContent||'').trim();
                    return /^(All \\d+|Ziūrėti visus|View all|View older|See more comments|Rodyti visus|Rodyti daugiau)/i.test(t)
                        && t.length < 40; });
                if (els.length) els[0].click();
            """)
        driver.execute_script("window.scrollTo(0, document.body.scrollHeight);")
        time.sleep(2.2)
        seen = sum(1 for s in stories_all.values() for c in s.get("comments", []))
        if post["declared"] and seen >= post["declared"]:
            break
    # comments captured directly (decoded post ids handled at import), plus
    # per-story comments inside stories_all already
    return stories_all, rounds_seen


def pull_avatars(driver, conn) -> int:
    """For people without avatar_uri but with a profile URL, profile pages carry the picture."""
    from fb_scrape import _fb_map_cache  # unused; keep import surface small
    rows = conn.execute(
        "SELECT author_id, profile_url FROM people WHERE avatar_uri IS NULL AND profile_url IS NOT NULL"
    ).fetchall()
    fixed = 0
    for r in rows:
        try:
            driver.get(r["profile_url"])
            time.sleep(4)
            pls = capture_graphql(driver)
            for pl in pls:
                stories, comments, fbc = extract_timeline_payload(pl)

                def walk(o):
                    if isinstance(o, dict):
                        yield o
                        for v in o.values():
                            yield from walk(v)
                    elif isinstance(o, list):
                        for v in o:
                            yield from walk(v)
                for n in walk(pl):
                    if isinstance(n, dict) and n.get("id") == r["author_id"] and isinstance(n.get("profile_picture_depth_0"), dict):
                        uri = n["profile_picture_depth_0"].get("uri")
                        if uri:
                            conn.execute(
                                "UPDATE people SET avatar_uri = ? WHERE author_id = ?",
                                (uri, r["author_id"]))
                            conn.commit()
                            fixed += 1
                            break
                if fixed and r["author_id"] == conn.execute(
                    "SELECT author_id FROM people WHERE author_id=? AND avatar_uri IS NOT NULL",
                    (r["author_id"],)).fetchone():
                    break
        except Exception as e:
            log(f"  !! avatar page failed for {r['author_id']}: {str(e)[:60]}")
        time.sleep(2.5)
    return fixed


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--chrome", default=None)
    ap.add_argument("--chromedriver", default=None)
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--max-posts", type=int, default=100000)
    ap.add_argument("--skip-avatars", action="store_true")
    args = ap.parse_args()

    chrome_path = find_chrome(args.chrome)
    if not chrome_path:
        log("!! chrome not found")
        return 2
    profile_dir = ROOT / "chrome_profile"
    driver = make_driver(chrome_path, args.headless, profile_dir, args.chromedriver)
    try:
        conn = ensure_db()
        gaps = gap_posts(conn, args.max_posts)
        contents = {p["id"]: p for p in contentless_posts(conn)}
        for g in gaps:  # avoid double-fetching
            contents.pop(g["id"], None)
        todo = gaps + list(contents.values())
        total_comments_before = conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0]
        log(f">> thread pull plan: {len(gaps)} comment-gap posts + {len(contents)} content-gap posts = {len(todo)} "
            f"(total comments in DB: {total_comments_before})")
        started = datetime.now(timezone.utc)
        errors = 0
        for i, post in enumerate(todo):
            before = {post["id"]: post["got"], "__total": total_comments_before}
            got_before = post["got"]
            try:
                stories_all, _ = pull_post(driver, post)
                # import each story the page contained (upserts; safe)
                imported = 0
                fresh_comments = 0
                for k, s in stories_all.items():
                    payload = {
                        "scraped_at": datetime.now(timezone.utc).isoformat(),
                        "profile_id": "61558847143511",
                        "page_name": "Žele floristika",
                        "stories": [s],
                    }
                    stats = import_scrape(conn, payload, f"thread_{k}")
                    imported += 1
                    fresh_comments += stats["comments"]
                got_now = conn.execute(
                    "SELECT COUNT(*) FROM comments WHERE post_id IN "
                    "(SELECT id FROM comments WHERE post_id = ?)",
                    (post["id"],)).fetchone()[0]
                log(f"[{i+1}/{len(todo)}] {post['id'][:12]}… page stories {imported} (+{fresh_comments} comment rows; declared {post['declared']} target had {got_before})")
                if not stories_all:
                    log(f"[{i+1}/{len(todo)}] {post['id'][:12]}… nothing captured")
                    errors += 1
            except Exception as e:
                log(f"[{i+1}/{len(todo)}] !! {post['id'][:12]}… failed: {str(e)[:80]}")
                errors += 1
                try:
                    driver.get("about:blank")
                except Exception:
                    pass
                time.sleep(4)
            time.sleep(3)  # gentle pacing between posts
            if errors and errors % 10 == 0 and errors == i + 1:
                log(">> 10 consecutive failures; aborting run to protect the session")
                break

        total_now = conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0]
        elapsed = (datetime.now(timezone.utc) - started).total_seconds() / 60
        log(f">> done: {len(todo)-errors}/{len(todo)} posts ok, {int(elapsed)} min, total comments in DB now: {total_now}")

        if not args.skip_avatars:
            log(">> fetching missing avatars from profile pages (slow)")
            n = pull_avatars(driver, conn)
            log(f">> avatars resolved: {n}")
        conn.close()
    finally:
        try:
            driver.quit()
        except Exception:
            pass
    return 0


pull_post.got = 0

if __name__ == "__main__":
    sys.exit(main())
