#!/usr/bin/env python3
"""Build a static review page (review.html) from export/website_latest.json.

Self-contained offline page: data is embedded; images are referenced from
media/<post_id>/ relative to fb/. Rebuild after every sync:
    .venv/bin/python scraper/fb_review.py
"""

import json
from datetime import datetime, timezone
from pathlib import Path
from html import escape

ROOT = Path(__file__).resolve().parents[1]
FEED = ROOT / "export" / "website_latest.json"
OUT = ROOT / "review.html"


DEFAULT_AVATARS = set()


def render() -> str:
    import sqlite3
    conn = sqlite3.connect(ROOT / "db" / "facebook_page.db")
    try:
        for (p,) in conn.execute("select avatar_file from people where avatar_is_default=1"):
            DEFAULT_AVATARS.add((p or "").split("/")[-1])
    finally:
        conn.close()
    data = json.loads(FEED.read_text(encoding="utf-8"))
    posts = data.get("posts", [])
    posts.sort(key=lambda p: p.get("created_at_epoch") or 0, reverse=True)
    n_media = sum(len(p.get("media") or []) for p in posts)
    n_comments = sum(len(p.get("comments") or []) for p in posts)
    dates = sorted(p.get("created_at_iso") or "" for p in posts if p.get("created_at_iso"))
    rng = f"{dates[-1][:10]} → {dates[0][:10]}" if dates else "unknown"

    cards = []
    for p in posts:
        dt = (p.get("created_at_iso") or "")[:16].replace("T", " ")
        text = p.get("text") or ""
        rx = p.get("reactions") or {}
        imgs = []
        for m in p.get("media") or []:
            f = m.get("file")
            if f:
                imgs.append(
                    f'<a href="{escape(f)}"><img loading="lazy" src="{escape(f)}" alt=""></a>')
        media_html = f'<div class="imgs">{"".join(imgs)}</div>' if imgs else ""
        comments = p.get("comments") or []
        ch = []
        for c in comments:
            when = (c.get("created_at_iso") or "")[:10]
            photo = c.get("author_photo")
            is_default = (c.get("author_photo") or "").split("/")[-1] in DEFAULT_AVATARS
            if photo and not is_default:
                img = f'<img class="av" loading="lazy" src="{escape(photo)}" alt="">'
            else:
                initial = escape((c.get("author_name") or "?").strip()[:1].upper())
                img = f'<span class="av av-letter">{initial}</span>'
            who = escape(c.get("author_name") or "—")
            url = c.get("author_url")
            who_html = f'<a href="{escape(url)}">{who}</a>' if url else who
            ch.append(
                f'<div class="cmt">{img}<div><b>{who_html}</b>'
                f'<span class="when">{when}</span><br>{escape(c.get("text") or "")}</div></div>')
        comments_html = f'<div class="cmts">{"".join(ch)}</div>' if ch else ""
        cards.append(f"""
<details class="card" open>
  <summary><span class="date">{escape(dt)}</span>
    <span class="stats" title="reactions · comments · shares">👍 {rx.get("total", 0)} · 💬 {p.get("comment_count", 0)} · ↗ {p.get("share_count", 0)}</span></summary>
  <div class="body">{escape(text) if text else '<i>(no text — photo/album post)</i>'}
  {media_html}{comments_html}</div>
</details>""")

    page = f"""<!DOCTYPE html>
<html lang="lt"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Žele floristika — scraped posts review</title>
<style>
body{{font-family:system-ui,sans-serif;margin:0;background:#f3f4f6;color:#1c1e21}}
header{{background:#1877f2;color:#fff;padding:16px 20px}}
header h1{{margin:0;font-size:20px}}
header .meta{{opacity:.9;font-size:13px;margin-top:4px}}
main{{max-width:720px;margin:0 auto;padding:12px}}
details.card{{background:#fff;border-radius:10px;margin:10px 0;box-shadow:0 1px 2px rgba(0,0,0,.15)}}
summary{{cursor:pointer;padding:10px 14px;display:flex;justify-content:space-between;gap:8px}}
summary .date{{font-weight:600}}
summary .stats{{color:#65686c;font-size:14px;white-space:nowrap}}
.body{{padding:2px 14px 12px;white-space:pre-wrap}}
.imgs{{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}}
.imgs img{{width:180px;height:180px;object-fit:cover;border-radius:8px}}
.cmts{{margin-top:8px;border-top:1px solid #e4e6eb;padding-top:8px}}
.cmt{{background:#f0f2f5;border-radius:8px;padding:6px 10px;margin:6px 0;font-size:14px;display:flex;gap:8px;align-items:flex-start}}
.cmt>div{{flex:1}}
.av{{width:32px;height:32px;border-radius:50%;object-fit:cover;flex:none;background:#ccd0d5}}
.av-letter{{display:inline-block;background:#1877f2;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center}}
.cmt .when{{margin-left:6px;color:#8a8d91;font-size:11px}}
.count{{display:inline-block;background:#fff;color:#1c1e21;border-radius:14px;padding:2px 10px;margin-right:6px;font-size:13px}}
</style></head><body>
<header><h1>Žele floristika — scraped posts</h1>
<div class="meta">
<span class="count">{len(posts)} posts</span><span class="count">{n_media} images</span><span class="count">{n_comments} comments</span>
<span class="count">{rng}</span><span class="count">generated {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M')} UTC</span></div></header>
<main>{''.join(cards)}</main></body></html>"""
    return page


def main() -> int:
    html = render()
    OUT.write_text(html, encoding="utf-8")
    print(f">> wrote {OUT} ({OUT.stat().st_size // 1024} KB) - opens directly in a browser")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
