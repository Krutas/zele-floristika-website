#!/usr/bin/env python3
"""Build a sample 'scrape' export (no Facebook access) to smoke-test the pipeline.

Simulates TWO runs so upsert/idempotency can be verified: run 1 inserts
posts/comments/media; run 2 re-scrapes with changed totals + one new post.
Writes export/scrape_sample_<n>.json and export/scrape_latest.json.
"""

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXPORT_DIR = ROOT / "export"


def post1(epoch_base):
    return {
        "id": "U_ZkSamplePost1",
        "text": "Smoke-test event post: concert at the city hall this Saturday!",
        "created_at_epoch": epoch_base,
        "created_at_iso": datetime.fromtimestamp(epoch_base, timezone.utc).isoformat(),
        "permalink": "https://www.facebook.com/permalink.php?story_fbid=111&id=61558847143511",
        "reactions": {"total": 12, "by_type": {"LIKE": 10, "LOVE": 2}},
        "comment_count": 3,
        "share_count": 2,
        "media": [
            {"type": "image",
             "uri": "https://example.com/zele_smoketest_media.jpg",
             "file": None},
        ],
        "comments": [
            {"id": "Comment:1001", "post_id": "U_ZkSamplePost1", "parent_id": None,
             "author_id": "100000000000001", "author_name": "Alex Doe",
             "text": "What time does it start?",
             "created_at_epoch": epoch_base + 1800,
             "created_at_iso": datetime.fromtimestamp(epoch_base + 1800, timezone.utc).isoformat(),
             "reaction_total": 1, "reply_total": 1},
            {"id": "Comment:1002", "post_id": "U_ZkSamplePost1", "parent_id": "Comment:1001",
             "author_id": "61558847143511", "author_name": "Example Page",
             "text": "At 7 pm.",
             "created_at_epoch": epoch_base + 2400,
             "created_at_iso": datetime.fromtimestamp(epoch_base + 2400, timezone.utc).isoformat(),
             "reaction_total": 0, "reply_total": 0},
            {"id": "Comment:1003", "post_id": "U_ZkSamplePost1", "parent_id": None,
             "author_id": "100000000000002", "author_name": "Bea Cool",
             "text": "Can we bring the kids?",
             "created_at_epoch": epoch_base + 3000,
             "created_at_iso": datetime.fromtimestamp(epoch_base + 3000, timezone.utc).isoformat(),
             "reaction_total": 0, "reply_total": 0},
        ],
    }


def main() -> int:
    step = sys.argv[1] if len(sys.argv) > 1 else "1"
    now = datetime.now(timezone.utc)
    base_epoch = int((now - timedelta(days=3)).timestamp())

    if step == "1":
        posts = [post1(base_epoch)]
    elif step == "2":
        # second run: totals grew + a brand-new post appeared (like a real re-scrape)
        p1 = post1(base_epoch)
        p1["reactions"] = {"total": 20, "by_type": {"LIKE": 15, "LOVE": 4, "WOW": 1}}
        p1["comment_count"] = 4
        p2 = {
            "id": "U_ZkSamplePost2",
            "text": "New post created after the first scrape - syncing works.",
            "created_at_epoch": base_epoch + 100000,
            "created_at_iso": datetime.fromtimestamp(base_epoch + 100000, timezone.utc).isoformat(),
            "permalink": "https://www.facebook.com/permalink.php?story_fbid=222&id=61558847143511",
            "reactions": {"total": 3, "by_type": {"LIKE": 3}},
            "comment_count": 0, "share_count": 0, "media": [], "comments": [],
        }
        posts = [p2, p1]
    else:
        raise SystemExit("usage: fb_make_sample.py [1|2]")

    result = {
        "scraped_at": now.isoformat(),
        "profile_id": "61558847143511",
        "page_name": "Sample Page (smoke test)",
        "stories": posts,
    }
    EXPORT_DIR.mkdir(exist_ok=True, parents=True)
    out = EXPORT_DIR / f"scrape_sample_{step}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    (EXPORT_DIR / "scrape_latest.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f">> wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
