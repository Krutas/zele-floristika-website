#!/usr/bin/env python3
"""Download media (images/videos) referenced by posts in the SQLite DB.

Skips files that already exist (hash-named), records local path + timestamp.
Usage (from fb/ root):  python scraper/fb_media.py
"""

import hashlib
import json
import sqlite3
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "db" / "facebook_page.db"
MEDIA_DIR = ROOT / "media"

HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
    "Referer": "https://www.facebook.com/",
}


def ensure_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def download_one(url: str, dest: Path) -> str | None:
    """Download url to dest; return local relative path, or None on failure."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        with requests.get(url, headers=HEADERS, stream=True, timeout=30) as r:
            r.raise_for_status()
            ctype = r.headers.get("content-type", "")
            if "text/html" in ctype:  # CDN gate page, not real media
                return None
            ext = ".jpg"
            if "png" in ctype:
                ext = ".png"
            elif "webp" in ctype:
                ext = ".webp"
            elif "mp4" in ctype or url.endswith(".mp4"):
                ext = ".mp4"
            final = dest.with_suffix(ext)
            tmp = final.with_suffix(final.suffix + ".part")
            with open(tmp, "wb") as f:
                for chunk in r.iter_content(chunk_size=65536):
                    f.write(chunk)
            if final.exists():
                final.unlink()
            tmp.rename(final)
            return str(final.relative_to(ROOT)).replace("\\", "/")
    except Exception as e:
        print(f"  !! download failed: {e}")
        return None


def main() -> int:
    conn = ensure_db()
    rows = conn.execute(
        "SELECT id, post_id, media_type, uri FROM post_media "
        "WHERE file_path IS NULL AND downloaded_at IS NULL").fetchall()
    print(f">> {len(rows)} media items to download")
    ok = fail = 0
    for row in rows:
        if not row["uri"].startswith("http"):
            fail += 1
            continue
        h = hashlib.sha1(row["uri"].encode()).hexdigest()[:16]
        dest = MEDIA_DIR / row["post_id"] / f"{h}"
        rel = download_one(row["uri"], dest)
        if rel:
            conn.execute(
                "UPDATE post_media SET file_path = ?, downloaded_at = ? WHERE id = ?",
                (rel, datetime.now(timezone.utc).isoformat(), row["id"]))
            conn.commit()
            ok += 1
            print(f"  ok: {rel}")
        else:
            fail += 1
        time.sleep(0.4)  # be gentle with the CDN
    conn.close()
    print(f">> done: {ok} downloaded, {fail} failed")
    return 0 if fail == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
