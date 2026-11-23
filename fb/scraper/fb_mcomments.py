#!/usr/bin/env python3
"""Harvest deeper comment threads from m.facebook permalinks (slow, incremental).

The desktop permalink page doesn't stream comment bodies in scripted visits,
but the mobile (m.facebook.com) story page embeds a large JSON blob with
full comment objects (id + author + preferred_body). This module:
  - picks the posts with the biggest (declared - captured) comment gap,
  - opens each thread's mobile permalink with the SAME logged-in profile,
  - extracts visible first-batch comments,
  - imports them immediately (crash-safe),

Usage:
  .venv/bin/python scraper/fb_mcomments.py \
      --chrome path --chromedriver path [--headless] [--max-posts 60]
"""

import argparse
import base64
import json
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scraper"))

from fb_scrape import find_chrome, make_driver  # noqa: E402
from fb_import import ensure_db, import_scrape  # noqa: E402

DB_PATH = ROOT / "db" / "facebook_page.db"
PROFILE_ID = "61558847143511"


def log(msg: str) -> None:
    print(msg, flush=True)


def gap_posts(conn, max_posts: int) -> list[dict]:
    rows = conn.execute("""
        SELECT p.id,
               p.comment_total,
               (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) AS got
        FROM posts p
        WHERE p.comment_total >= 5
          AND (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) < p.comment_total
        ORDER BY (p.comment_total - (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id)) DESC
        LIMIT ?""", (max_posts,)).fetchall()
    return [{"id": r[0], "declared": r[1], "got": r[2]} for r in rows]


def parse_mobile_comments(html: str) -> list[dict]:
    """Extract comment objects embedded in the mobile story page blob."""
    out_by_id: dict[str, dict] = {}
    pat = re.compile(
        r'"preferred_body":\{(?:[^{}]|\{[^{}]*\})*?"text":"'
        r'((?:[^"\\]|\\u[0-9a-fA-F]{4}|\\.)*)"', re.S)
    for m in pat.finditer(html):
        s = m.start()
        left = html[max(0, s - 9000):s]
        cid = None
        for i in reversed(re.findall(r'"id":"([A-Za-z0-9+/=]{16,})"', left)):
            try:
                raw = base64.b64decode(i + "=" * (-len(i) % 4)).decode("utf-8", "replace")
                if raw.startswith("comment:"):
                    cid = raw
                    break
            except Exception:
                continue
        nm = re.findall(r'"name":"((?:[^"\\]|\\u[0-9a-fA-F]{4}|\\.)*)"', left[-3200:])
        author = json.loads('"' + nm[-1] + '"') if nm else None
        body_text = json.loads('"' + m.group(1) + '"')
        if cid and body_text and not body_text.startswith("Commenting has been turned off"):
            if cid not in out_by_id or len(body_text) > len(out_by_id[cid]["text"] or ""):
                out_by_id[cid] = {"id": cid, "author": author, "text": body_text}
    # also capture author ids when present (for people linking)
    return list(out_by_id.values())


def harvest_thread(driver, post: dict, rounds: int = 3) -> list[dict]:
    """Also saves the raw HTML to /tmp/mfb_thread_<postid>.html for offline mining."""
    """Open the post's mobile permalink, grab visible comments, paginate once."""
    url = (f"https://m.facebook.com/story.php?story_fbid={post['id']}&id={PROFILE_ID}")
    driver.get(url)
    time.sleep(5)
    comments: dict[str, dict] = {}
    for r in range(rounds):
        html = driver.page_source
        try:
            open(f'/tmp/mfb_thread_{post["id"]}.html', 'w').write(html)
        except Exception:
            pass
        for c in parse_mobile_comments(html):
            if not c["text"]:
                continue
            old = comments.get(c["id"])
            if old is None:
                comments[c["id"]] = c
        # try to reveal more: click "View more comments"/"Žiūrėti daugiau komentarų"
        driver.execute_script("""
            const els = [...document.querySelectorAll('a, div[role=button], span')]
              .filter(e => { const t = (e.textContent || '').trim();
                return /view more comments|žiūrėti daugiau komentarų|more replies|daugiau atsakym/i.test(t)
                    && t.length < 60; });
            if (els.length) els[0].click();
        """)
        time.sleep(3)
        # scroll a bit; mobile pages serve more in the blob
        driver.execute_script("window.scrollTo(0, document.body.scrollHeight);")
        time.sleep(2.5)
    return list(comments.values())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--chrome", default=None)
    ap.add_argument("--chromedriver", default=None)
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--max-posts", type=int, default=60)
    args = ap.parse_args()

    chrome_path = find_chrome(args.chrome)
    if not chrome_path:
        log("!! chrome not found")
        return 2
    driver = make_driver(chrome_path, args.headless, ROOT / "chrome_profile", args.chromedriver)
    try:
        conn = ensure_db()
        todo = gap_posts(conn, args.max_posts)
        log(f">> thread plan: {len(todo)} posts, declared total "
            f"{sum(p['declared'] for p in todo)} comments")
        before = conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0]
        ok = err = 0
        for i, post in enumerate(todo):
            try:
                got = harvest_thread(driver, post)
                story_shaped = []
                for c in got:
                    cid = c["id"]
                    # decode: comment:<post_id>_<real>
                    try:
                        post_part = cid.split(":", 1)[1].split("_")[0]
                    except Exception:
                        post_part = post["id"]
                    story_shaped.append({
                        "id": cid,
                        "post_id": post_part if post_part == post["id"] else post["id"],
                        "parent_id": None,
                        "author_id": None,
                        "author_name": c["author"],
                        "text": c["text"],
                        "created_at_epoch": None,
                        "created_at_iso": None,
                        "reaction_total": 0,
                        "reply_total": 0,
                    })
                payload = {
                    "scraped_at": datetime.now(timezone.utc).isoformat(),
                    "profile_id": PROFILE_ID,
                    "page_name": "Žele floristika",
                    "stories": [{"id": post["id"], "comments": story_shaped}],
                }
                stats = import_scrape(conn, payload, f"mcomments_{post['id']}")
                ok += 1
                log(f"[{i+1}/{len(todo)}] {post['id'][:12]}… had {post['got']}/{post['declared']}, "
                    f"page gave {len(story_shaped)} comments (+{stats['comments']} new rows)")
            except Exception as e:
                err += 1
                log(f"[{i+1}/{len(todo)}] !! {post['id'][:12]}… {str(e)[:80]}")
                try:
                    driver.get("about:blank")
                except Exception:
                    pass
                time.sleep(5)
            time.sleep(4)  # slow, human-ish pacing
            if err and err % 8 == 0 and err == i + 1:
                log(">> too many consecutive failures; stopping this run")
                break
        after = conn.execute("SELECT COUNT(*) FROM comments").fetchone()[0]
        log(f">> done: ok {ok}, err {err}; comments {before} -> {after} (+{after - before})")
        conn.close()
    finally:
        try:
            driver.quit()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
