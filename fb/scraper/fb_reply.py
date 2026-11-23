#!/usr/bin/env python3
"""Reply to a 3rd-party-website comment, linked to the real Facebook post.

Flow:
  1. The website inserts a row into site_comment_links
     (site, site_comment_id, fb_post_id, fb_comment_id?, status='active').
  2. This script takes --link-id, and (with a logged-in Chrome profile)
     posts your reply text as a Facebook comment on that post/thread.
  3. It records the reply in `replies` and marks the link status='replied'.

Status: WORKING DRAFT. Facebook comment-box DOM is dynamic; the composer
selector may need adjusting the first time you run it against a real
post. Without --post, the reply is only recorded locally (dry-run safe).

Usage:
  python scraper/fb_reply.py --link-id 1 --text "Thanks! See you Saturday."
  python scraper/fb_reply.py --link-id 1 --text "..." --post   # actually post to FB
"""

import argparse
import json
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "db" / "facebook_page.db"


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_link(link_id: int) -> sqlite3.Row:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    row = conn.execute(
        "SELECT l.*, p.permalink FROM site_comment_links l "
        "LEFT JOIN posts p ON p.id = l.fb_post_id WHERE l.id = ?", (link_id,)).fetchone()
    conn.close()
    if row is None:
        raise SystemExit(f"!! no site_comment_link with id {link_id}")
    return row


def record_reply(link_id: int, direction: str, body: str, remote_ref: str | None,
                 created_by: str, status: str | None = None) -> None:
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        "INSERT INTO replies(link_id, direction, body, remote_ref, created_by, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (link_id, direction, body, remote_ref, created_by, now()))
    if status:
        conn.execute("UPDATE site_comment_links SET status = ?, updated_at = ? WHERE id = ?",
                     (status, now(), link_id))
    conn.commit()
    conn.close()


def post_comment_on_facebook(chrome_path: str, profile_dir: Path, permalink: str,
                             fb_comment_id: str | None, text: str) -> str | None:
    """Open the post permalink, click the comment box, type and submit.

    Returns the new Facebook comment id if it can be captured from GraphQL
    logs, else None (the reply is still recorded locally).
    """
    from fb_scrape import capture_graphql, find_chrome, make_driver

    driver = make_driver(chrome_path, False, profile_dir)  # visible window; comment typing needs a real UI
    new_comment_id = None
    try:
        driver.get(permalink)
        time.sleep(4)
        # The comment composer placeholder is language-dependent; try common ones.
        from selenium.webdriver.common.by import By
        from selenium.webdriver.common.keys import Keys
        placeholders = ["Write a comment", "Einen Kommentar schreiben", "Szólj hozzá", "Écris un commentaire"]
        box = None
        for ph in placeholders:
            for el in driver.find_elements(By.CSS_SELECTOR, f"[aria-label='{ph}']"):
                box = el
                break
            if box:
                break
        if box is None:
            print("!! comment box not found (adjust placeholders in fb_reply.py)")
            return None
        driver.execute_script("arguments[0].click();", box)
        time.sleep(1)
        # Clicking may have opened a new inline frame; find any focused editable.
        active = driver.switch_to.active_element
        active.send_keys(text)
        time.sleep(0.5)
        active.send_keys(Keys.RETURN)
        time.sleep(3)
        payloads = capture_graphql(driver)
        for pl in payloads:
            blob = json.dumps(pl)
            if text[:40] in blob:
                for d in iterate_nodes(pl):
                    if isinstance(d, dict) and isinstance(d.get("body"), dict) and d["body"].get("text", "").startswith(text[:40]):
                        new_comment_id = d.get("id")
                        break
                if new_comment_id:
                    break
        return new_comment_id
    finally:
        try:
            driver.quit()
        except Exception:
            pass


def iterate_nodes(obj):
    if isinstance(obj, dict):
        yield obj
        for v in obj.values():
            yield from iterate_nodes(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from iterate_nodes(v)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--link-id", type=int, required=True)
    ap.add_argument("--text", required=True)
    ap.add_argument("--post", action="store_true",
                    help="actually open Chrome and post the comment to Facebook")
    ap.add_argument("--site", default="zele_website",
                    help="site name when creating a link row implicitly")
    ap.add_argument("--fb-comment-id", default=None,
                    help="optional Facebook comment id to reply into a thread")
    args = ap.parse_args()

    link = load_link(args.link_id)
    if link["status"] == "replied" and not args.post:
        print(">> link already marked replied; use --post to send another reply")

    if not args.post:
        record_reply(args.link_id, "website_to_facebook", args.text, None, "draft")
        print(">> draft recorded (no --post given; nothing sent to Facebook)")
        return 0

    if not link["permalink"]:
        print("!! the linked fb post has no permalink in db - cannot open it")
        return 2

    chrome_path = find_chrome(None)
    if chrome_path is None:
        print("!! no Chrome found; pass --chrome via fb_scrape.py helper or install Chrome")
        return 2
    profile_dir = ROOT / "chrome_profile"
    new_fb_id = post_comment_on_facebook(chrome_path, profile_dir, link["permalink"],
                                         args.fb_comment_id, args.text)
    record_reply(args.link_id, "website_to_facebook", args.text, new_fb_id, "fb_reply",
                 status="replied" if new_fb_id else "active")
    print(f">> reply recorded; new fb comment id: {new_fb_id or '(not captured)'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
