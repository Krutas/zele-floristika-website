#!/usr/bin/env python3
"""Collect Facebook page posts via the logged-in mbasic (mobile-web) view.

Uses the same Chrome profile as fb_scrape.py. mbasic renders the whole
timeline server-side (dates, reaction/comment/share counts, message text,
image URLs), which the modern app page does not expose without GraphQL.
Scrolls until no new posts, harvests post bands from the DOM, optionally
opens each post's comment page, and writes the same stories[] JSON shape
consumed by fb_import.py / fb_media.py / fb_export.py.

Usage (from fb/ root):
  .venv/bin/python scraper/fb_scrape_mbasic.py \
      --chrome .tools/chrome-linux64/chrome \
      --chromedriver .tools/chromedriver-linux64/chromedriver \
      --max-scrolls 200 [--headless] [--skip-comments]
"""

import argparse
import hashlib
import json
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scraper"))
from fb_scrape import make_driver, accept_cookie_consent, looks_like_login, wait_for_login  # noqa: E402

MBASIC_URL = "https://mbasic.facebook.com/profile.php?id={pid}&v=timeline"

MONTHS = {m: i + 1 for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"])}


def parse_date_label(label: str, now: datetime):
    """'Sep 8, Public' | 'Jul 20, 2025, Public' | '2d, Public' -> epoch estimate."""
    if not label:
        return None, None
    m = re.match(r"^(\d+)([mhd])\b", label)
    if m:
        n, unit = int(m.group(1)), m.group(2)
        delta = {"m": timedelta(minutes=n), "h": timedelta(hours=n),
                 "d": timedelta(days=n)}[unit]
        dt = now - delta
        return int(dt.timestamp()), dt.isoformat()
    m = re.match(r"^([A-Z][a-z]{2})\s+(\d{1,2})(?:,?\s*(\d{4}))?", label)
    if m and m.group(1) in MONTHS:
        month, day = MONTHS[m.group(1)], int(m.group(2))
        year = int(m.group(3)) if m.group(3) else now.year
        if m.group(3) is None and (month, day) > (now.month, now.day):
            year -= 1
        try:
            dt = datetime(year, month, day, 12, 0, 0, tzinfo=timezone.utc)
        except ValueError:
            return None, None
        return int(dt.timestamp()), dt.isoformat()
    return None, None


HARVEST_JS = r"""
const bands = [];
const now = (el) => el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;

// date anchors: aria-label like 'Sep 8, Public' or '2d, Public'
const dateEls = [...document.querySelectorAll('[aria-label]')].filter(e => {
  const l = e.getAttribute('aria-label') || '';
  return /,\s*Public\s*$/.test(l) && !/^May be/.test(l);
});
if (!dateEls.length) return bands;
// exclude date labels inside the sticky tab bar (they're few; fine)

const tops = dateEls.map(e => now(e).top);
function bandIndexFor(y) {
  let idx = 0;
  for (let i = 0; i < tops.length; i++) if (y >= tops[i] - 40) idx = i;
  return idx;
}
for (let i = 0; i < dateEls.length; i++) bands.push({top: tops[i], bottom: tops[i+1] ?? 1e9, items: {dates: [], like: null, comments: null, share: null, actors: null, texts: [], images: []}});

// counts + actors + texts + images, assigned by vertical position
const countRe = /^(?:[^0-9]*)(\d+)\s*(like|comments|share)/i;
for (const el of document.querySelectorAll('[aria-label], img, span')) {
  const r = now(el);
  if (!r || r.height === 0) continue;
  const label = el.getAttribute && el.getAttribute('aria-label');
  if (el.tagName === 'IMG' && el.src && el.src.includes('fbcdn')) {
    bands[bandIndexFor(r.top + 1)].items.images.push(el.src);
    continue;
  }
  if (!label) continue;
  const bi = bandIndexFor(r.top + 1);
  const m = countRe.exec(label.trim());
  if (m) {
    const num = parseInt(m[1], 10);
    const kind = m[2].toLowerCase();
    if (kind === 'like') bands[bi].items.like = num;
    else if (kind === 'comments') bands[bi].items.comments = num;
    else if (kind === 'share') bands[bi].items.share = num;
    continue;
  }
  if (/,\s*Public\s*$/.test(label) && !/^May be/.test(label)) {
    bands[bi].items.dates.push(label.replace(/,\s*Public\s*$/, ''));
    continue;
  }
  if (/reacted\.|Tap to see/.test(label)) { bands[bi].items.actors = label.split('. Tap')[0]; continue; }
}
// visible text spans per band
for (const el of document.querySelectorAll('div.native-text span')) {
  const r = now(el);
  if (!r || r.height === 0 || !el.textContent.trim()) continue;
  bands[bandIndexFor(r.top + 1)].items.texts.push({y: Math.round(r.top), t: el.textContent.trim()});
}
return bands;
"""

DROP_TEXTS = {"Like", "Comment", "Share", "Pinned posts", "Žele floristika", ""}


def band_to_post(band, page_author, now_dt):
    items = band["items"]
    if not items["dates"]:
        return None
    texts = [t["t"] for t in sorted(items["texts"], key=lambda x: x["y"])]
    keep = []
    for t in texts:
        if t in DROP_TEXTS:
            continue
        if t in items["dates"]:
            continue
        if re.fullmatch(r"\d+ Comments?", t):
            continue
        if re.fullmatch(r"[\U000F0000-\U000FFFFF\s]*\d{1,3}(?:\.\d)?[KkMm]?", t) and len(t.strip()) <= 5:
            continue  # icon glyphs / follower counters
        keep.append(t)
    # drop actor summary & duplicates
    msg_parts, seen = [], set()
    for t in keep:
        if t in seen:
            continue
        seen.add(t)
        if items["actors"] and t == items["actors"].strip():
            continue
        msg_parts.append(t)
    epoch, iso = (None, None)
    for d in items["dates"]:
        epoch, iso = parse_date_label(d, now_dt)
        if epoch:
            break
    date_label = items["dates"][0] if items["dates"] else ""
    text = "\n".join(msg_parts) or None
    like = items["like"] or 0
    key = hashlib.sha1(f"{date_label}|{text or ''}|{like}".encode()).hexdigest()[:14]
    images = list(dict.fromkeys(items["images"]))
    return {
        "id": f"u_{key}",
        "date_label": date_label,
        "text": text,
        "created_at_epoch": epoch,
        "created_at_iso": iso,
        "reactions": {"total": like, "by_type": {"LIKE": like}},
        "reaction_actors": items["actors"],
        "comment_count": items["comments"] or 0,
        "share_count": items["share"] or 0,
        "media": [{"type": "image", "uri": u, "file": None} for u in images],
        "comments": [],
        "_source": "mbasic_dom",
    }


def harvest(driver) -> list[dict]:
    bands = driver.execute_script(HARVEST_JS)
    author = None  # page author name is filtered by DROP list per page; keep None-generic
    posts, seen_dates = [], 0
    for band in bands or []:
        p = band_to_post(band, author, datetime.now(timezone.utc))
        if p and p["date_label"]:
            posts.append(p)
    return posts


def harvest_comments_page(driver, post: dict) -> list[dict]:
    """Click the comments control of this post (already-open timeline page)."""
    label_frag = f"{post['comment_count']}comments"
    try:
        els = driver.execute_script("""
            const frag = arguments[0];
            const els = [...document.querySelectorAll('[aria-label]')].filter(e => {
                const l = (e.getAttribute('aria-label')||'').replace(/\\s+/g,'');
                return l === frag;
            });
            if (els.length) { els[0].click(); return true; }
            return false;
        """, label_frag)
        if not els:
            return []
        time.sleep(3)
        for _ in range(3):
            more = driver.find_elements("xpath", "//span[contains(text(),'View more comments')]")
            if not more:
                break
            driver.execute_script("arguments[0].click();", more[0])
            time.sleep(2)
        rows = driver.execute_script("""
            return [...document.querySelectorAll('div.native-text')]
              .map(e => e.textContent.trim())
              .filter(t => t && t.length > 0);
        """)
        comments, cur = [], {"author": None, "text": []}
        known_ends = ("Like", "View more", "Write a comment", "Comment", "Share")
        for t in rows:
            if any(t == k or t.startswith(k) and len(t) < 14 for k in known_ends):
                continue
            if len(t) < 40 and " " not in t and not re.search(r"[.!?]$", t):
                if cur["text"]:
                    comments.append({"author": cur["author"], "text": " ".join(cur["text"])})
                    cur = {"author": t, "text": []}
                    continue
                cur["author"] = cur["author"] or t
                continue
            cur["text"].append(t)
        if cur["text"]:
            comments.append({"author": cur["author"], "text": " ".join(cur["text"])})
        driver.back()
        time.sleep(2.5)
        out = []
        for i, c in enumerate(comments[:40]):
            body = c["text"] or ""
            if not body:
                continue
            cid = hashlib.sha1((post["id"] + str(i) + body[:60]).encode()).hexdigest()[:14]
            out.append({"id": f"c_{cid}", "post_id": post["id"], "parent_id": None,
                        "author_id": None, "author_name": c["author"], "text": body,
                        "created_at_epoch": None, "created_at_iso": None,
                        "reaction_total": 0, "reply_total": 0, "_source": "mbasic_dom"})
        return out
    except Exception as e:
        print(f"    !! comments failed for {post['id']}: {e}")
        try:
            driver.back()
            time.sleep(2)
        except Exception:
            pass
        return []


def scroll_collect(driver, max_scrolls: int) -> None:
    stable = 0
    prev = 0
    for i in range(max_scrolls):
        driver.execute_script("window.scrollTo(0, document.documentElement.scrollHeight);")
        time.sleep(2.2)
        h = driver.execute_script("return document.documentElement.scrollHeight")
        src_len = len(driver.page_source)
        marker = (h, src_len)
        print(f"  scroll {i+1}/{max_scrolls}: height={h} srclen={src_len}")
        if marker == prev:
            stable += 1
        else:
            stable = 0
        prev = marker
        if stable >= 3:
            print("  (page height stable 3 rounds - stopping)")
            break


def main() -> int:
    ap = argparse.ArgumentParser(description="mbasic timeline collector")
    ap.add_argument("--profile-id", default="61558847143511")
    ap.add_argument("--max-scrolls", type=int, default=200)
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--chrome", default=None)
    ap.add_argument("--chromedriver", default=None)
    ap.add_argument("--skip-interactive", action="store_true")
    ap.add_argument("--skip-comments", action="store_true", help="do not open comment pages")
    ap.add_argument("--max-comment-pages", type=int, default=60)
    args = ap.parse_args()

    export_dir = ROOT / "export"
    export_dir.mkdir(exist_ok=True, parents=True)
    profile_dir = ROOT / "chrome_profile"
    from fb_scrape import find_chrome
    chrome_path = find_chrome(args.chrome)
    if not chrome_path:
        print("!! chrome binary not found")
        return 2
    driver = make_driver(chrome_path, args.headless, profile_dir, args.chromedriver)
    run_ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    try:
        driver.get(MBASIC_URL.format(pid=args.profile_id))
        time.sleep(4)
        accept_cookie_consent(driver)
        time.sleep(2)
        driver.get(MBASIC_URL.format(pid=args.profile_id))
        time.sleep(4)
        wait_for_login(driver, args.profile_id, interactive=not args.skip_interactive)
        posts = harvest(driver)
        print(f">> initial harvest: {len(posts)} posts")
        scroll_collect(driver, args.max_scrolls)
        merged = {p["id"]: p for p in posts}
        for p in harvest(driver):
            merged.setdefault(p["id"], p)
        posts = list(merged.values())
        print(f">> after scroll: {len(posts)} posts")

        if not args.skip_comments:
            targets = sorted([p for p in posts if p["comment_count"] > 0],
                             key=lambda p: -p["comment_count"])[:args.max_comment_pages]
            print(f">> collecting comments for {len(targets)} posts ...")
            for i, p in enumerate(targets):
                got = harvest_comments_page(driver, p)
                p["comments"] = got
                if (i + 1) % 10 == 0:
                    print(f"    {i+1}/{len(targets)} done (last +{len(got)} comments)")
                time.sleep(1.0)

        page_title = driver.title or ""
        result = {
            "scraped_at": datetime.now(timezone.utc).isoformat(),
            "profile_id": args.profile_id,
            "page_name": page_title.split(" | ")[0] if page_title else None,
            "stories": sorted(posts, key=lambda p: (p["created_at_epoch"] or 0), reverse=True),
        }
        out = export_dir / f"scrape_mbasic_{run_ts}.json"
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        (export_dir / "scrape_latest.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        n_comments = sum(len(p["comments"]) for p in posts)
        n_media = sum(len(p["media"]) for p in posts)
        print(f">> wrote {out} ({len(posts)} posts, {n_media} media, {n_comments} comments)")
    finally:
        try:
            driver.quit()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
