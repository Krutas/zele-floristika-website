#!/usr/bin/env python3
"""Scrape a Facebook page via a real logged-in Chrome (Selenium).

Strategy: open the page with a mobile UA in a persistent Chrome profile,
scroll the timeline while capturing the page's own GraphQL network
responses (via Chrome performance logs + CDP getResponseBody), parse
stories/comments/media/reactions out of those payloads, optionally open
each post permalink for full comment threads, and write a JSON export.

Run on Windows:  py -3 scraper\\fb_scrape.py            (first run: log in)
                 py -3 scraper\\fb_scrape.py --headless  (after login saved)
All paths are relative to the fb/ root, so the folder is portable.
"""

import argparse
import base64
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

ROOT = Path(__file__).resolve().parents[1]
PROFILE_ID_DEFAULT = "61558847143511"
PROFILE_URL_T = "https://www.facebook.com/profile.php?id={pid}&v=timeline"
CHROME_CANDIDATES_WIN = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    str(Path.home() / r"AppData\Local\Google\Chrome\Application\chrome.exe"),
]
CHROME_CANDIDATES_LINUX = [
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium", "/usr/bin/chromium-browser",
]


def find_chrome(explicit: str | None) -> str | None:
    import shutil
    for name in ("google-chrome", "google-chrome-stable", "chrome.exe", "chromium"):
        p = shutil.which(name)
        if p:
            return p
    import os
    cands = CHROME_CANDIDATES_WIN if os.name == "nt" else CHROME_CANDIDATES_LINUX
    for p in cands:
        if Path(p).exists():
            return p
    return explicit


def make_driver(chrome_path: str | None, headless: bool, profile_dir: Path,
                chromedriver_path: str | None = None) -> webdriver.Chrome:
    opts = Options()
    if chrome_path:
        opts.binary_location = chrome_path
    opts.add_argument("--lang=en-US")
    opts.add_argument("--no-sandbox")
    opts.add_argument("--disable-dev-shm-usage")
    opts.add_argument("--window-size=470,940")
    opts.add_argument("--user-agent=Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 "
                     "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36")
    opts.add_argument("--disable-notifications")
    opts.add_argument("--disable-blink-features=AutomationControlled")
    opts.add_experimental_option("excludeSwitches", ["enable-automation"])
    if headless:
        opts.add_argument("--headless=new")
    opts.add_argument(f"--user-data-dir={profile_dir}")
    opts.add_argument("--profile-directory=Default")
    opts.set_capability("goog:loggingPrefs", {"performance": "ALL", "browser": "ALL"})
    if chromedriver_path:
        service = Service(chromedriver_path)
        return webdriver.Chrome(options=opts, service=service)
    return webdriver.Chrome(options=opts)


def looks_like_login(driver) -> bool:
    html = driver.page_source.lower()
    if "m_login_email" in html or 'name="email"' in html and "login" in html.split("<body", 1)[-1][:4000]:
        return True
    if "you must log in to continue" in html:
        return True
    return False


def wait_for_login(driver, pid: str, interactive: bool = True):
    WebDriverWait(driver, 20).until(
        EC.presence_of_element_located((By.TAG_NAME, "body")))
    if not looks_like_login(driver):
        return
    if interactive:
        print(">> Facebook is asking for a login.")
        print(">> Please log into the opened Chrome window (one time; the profile persists).")
        while True:
            input(">> After login, press Enter here to continue...")
            driver.get(PROFILE_URL_T.format(pid=pid))
            time.sleep(4)
            if not looks_like_login(driver):
                break
            print(">> Still seeing a login page; try again.")
    else:
        raise SystemExit(
            "!! Facebook needs a login in the scratch profile. Run once WITHOUT "
            "'--skip-interactive' (use run_first_run_login.bat, or type it in cmd), log in, "
            "then re-run the same command again — afterwards everything runs unattended.")


def capture_graphql(driver) -> list[dict]:
    """Return parsed GraphQL JSON bodies from the performance log."""
    payloads = []
    try:
        entries = driver.get_log("performance")
    except Exception:
        return payloads
    for entry in entries:
        try:
            msg = json.loads(entry["message"])["message"]
        except Exception:
            continue
        method = msg.get("method", "")
        if method == "Network.responseReceived":
            resp = msg.get("params", {}).get("response", {})
            url = resp.get("url", "")
            if "graphql" not in url.lower() or resp.get("status") != 200:
                continue
            rid = msg.get("params", {}).get("requestId")
            if not rid:
                continue
            try:
                body = driver.execute_cdp_cmd("Network.getResponseBody", {"requestId": rid})
            except Exception:
                continue
            text = body.get("body", "")
            if body.get("base64Encoded"):
                try:
                    text = base64.b64decode(text).decode("utf-8", "replace")
                except Exception:
                    continue
            try:
                payloads.append(json.loads(text))
            except Exception:
                payloads.append({"_unparsed": text[:2000]})
    return payloads


def iterate(obj):
    if isinstance(obj, dict):
        yield obj
        for v in obj.values():
            yield from iterate(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from iterate(v)


def as_count(v) -> int:
    if isinstance(v, dict):
        v = v.get("count", v.get("total-count", 0))
    if isinstance(v, str):
        digits = "".join(ch for ch in v if ch.isdigit())
        v = int(digits) if digits else 0
    return int(v) if isinstance(v, (int, float)) else 0


def pick_story_message(d: dict) -> str:
    msg = d.get("message")
    if isinstance(msg, dict):
        return msg.get("text") or ""
    if isinstance(msg, str):
        return msg
    return ""


def story_from_node(d: dict, pid_hint: str | None = None) -> dict | None:
    text = pick_story_message(d)
    sid = d.get("story_fbid") or d.get("legacy_story_hideable_token") or d.get("post_fbid")
    if not text and not sid:
        return None
    created = d.get("created_time") or d.get("creation_time")
    if isinstance(created, str) and created.isdigit():
        created = int(created)
    permalink = None
    for key in ("wwwURL", "permalink_url", "url"):
        v = d.get(key)
        if isinstance(v, str) and v.startswith("http"):
            permalink = v
            break
    if permalink is None and sid:
        permalink = f"https://www.facebook.com/permalink.php?story_fbid={sid}&id={PROFILE_ID_DEFAULT}"
    reactions_total, by_type = extract_reactions(d)
    media = extract_media(d)
    return {
        "id": str(sid) if sid is not None else None,
        "text": text or None,
        "created_at_epoch": int(created) if isinstance(created, (int, float)) else None,
        "permalink": permalink,
        "reactions": {"total": reactions_total, "by_type": by_type},
        "comment_count": as_count(d.get("comment_count")),
        "share_count": as_count(d.get("share_count")),
        "media": media,
        "_source": "graphql",
    }


def extract_reactions(d: dict) -> tuple[int, dict]:
    total = 0
    if "reaction_count" in d:
        total = as_count(d.get("reaction_count"))
    elif "like_count" in d:
        total = as_count(d.get("like_count"))
    elif "reaction_count_reduced" in d:
        rr = d.get("reaction_count_reduced")
        if isinstance(rr, str) and ":" in rr:
            rr = rr.split(":", 1)[1]
        total = as_count(rr)
    by_type = {}
    edges = (d.get("top_reactions") or {}).get("edges") if isinstance(d.get("top_reactions"), dict) else None
    if edges:
        for e in edges:
            if not isinstance(e, dict):
                continue
            rk = ((e.get("reaction") or {}).get("key")) or (e.get("reaction") or {})
            cnt = as_count(e.get("reaction_count"))
            if isinstance(rk, str) and cnt:
                by_type[rk] = by_type.get(rk, 0) + cnt
    rtypes = d.get("reaction_types")
    if isinstance(rtypes, list):
        for rt in rtypes:
            if isinstance(rt, dict):
                key = rt.get("reaction_type") or (rt.get("reaction") or {}).get("key") if isinstance(rt.get("reaction"), dict) else rt.get("reaction_type")
                cnt = as_count(rt.get("count") or rt.get("reaction_count"))
                if isinstance(key, str) and cnt:
                    by_type[key] = by_type.get(key, 0) + cnt
    return total, by_type


def extract_media(story: dict) -> list[dict]:
    media: list[dict] = []
    seen = set()
    for d in iterate(story):
        # images: nodes that carry photo_image / photo_image_hi_res
        for key in ("photo_image_hi_res", "photo_image"):
            v = d.get(key)
            if isinstance(v, dict) and v.get("uri"):
                uri = v["uri"]
                if uri not in seen:
                    seen.add(uri)
                    media.append({"type": "image", "uri": uri, "file": None})
        # videos: nodes carrying playable_url
        pv = d.get("playable_url")
        if isinstance(pv, str) and pv.startswith("http") and pv not in seen:
            seen.add(pv)
            media.append({"type": "video", "uri": pv, "file": None})
    return media


def comment_from_node(d: dict, post_id_hint: str | None) -> dict | None:
    cid = d.get("id")
    body = d.get("body")
    if not isinstance(cid, str) or not isinstance(body, dict) or not body.get("text"):
        return None
    author = d.get("author") or {}
    created = d.get("created_time") or d.get("created_at")
    parent_pid = (
        d.get("reply_parent_id")
        or d.get("parent_command_id")
        or (d.get("parent_comment") or {}).get("id")
        if isinstance(d.get("parent_comment"), dict)
        else d.get("reply_parent_id") or d.get("parent_command_id")
    )
    feedback = d.get("feedback") if isinstance(d.get("feedback"), dict) else d
    rx_total, _ = extract_reactions(feedback)
    comment = {
        "id": cid,
        "post_id": post_id_hint,
        "parent_id": parent_pid if isinstance(parent_pid, str) and parent_pid != cid else None,
        "author_id": author.get("id") if isinstance(author, dict) else None,
        "author_name": author.get("name") if isinstance(author, dict) else None,
        "text": body.get("text"),
        "created_at_epoch": int(created) if isinstance(created, (int, float)) else None,
        "created_at_iso": None,
        "reaction_total": rx_total,
        "reply_total": 0,
        "_source": "graphql",
    }
    return comment


def parse_payloads(payloads: list) -> tuple[dict, dict]:
    """Extract stories and comments from a list of GraphQL payloads."""
    stories: dict[str, dict] = {}
    comments: dict[str, dict] = {}
    for pl in payloads:
        pid = None
        for d in iterate(pl):
            c = comment_from_node(d, None)
            if c:
                old = comments.get(c["id"])
                if old:
                    c = {**old, **{k: v for k, v in c.items() if v is not None}}
                comments[c["id"]] = c
                pid = c.get("post_id")
            s = story_from_node(d, pid_hint=pid)
            if s and s.get("id"):
                key = s["id"]
                old = stories.get(key)
                if old:
                    for k, v in s.items():
                        if v and not old.get(k):
                            old[k] = v
                    old["comment_count"] = max(old.get("comment_count", 0), s.get("comment_count", 0))
                    old["share_count"] = max(old.get("share_count", 0), s.get("share_count", 0))
                    old["reactions"]["total"] = max(old["reactions"]["total"], s["reactions"]["total"])
                    merged_bt = {**old["reactions"]["by_type"], **s["reactions"]["by_type"]}
                    old["reactions"]["by_type"] = merged_bt
                    oldMediaIds = {m["uri"] for m in old["media"]}
                    for m in s["media"]:
                        if m["uri"] not in oldMediaIds:
                            old["media"].append(m)
                else:
                    stories[key] = s
    # attach comment -> post once stories are known
    for c in comments.values():
        if c.get("post_id"):
            continue
        # heuristic: comment node ids sometimes contain the story id after 'comment:'
        for sid in stories:
            if sid and sid in (c["id"] or ""):
                c["post_id"] = sid
                break
    # parent linkage inside comments and reply totals
    for c in comments.values():
        if c.get("parent_id") and c["parent_id"] not in comments:
            # reply may reference a parent comment id we haven't seen; keep as-is
            pass
    for c in comments.values():
        if c.get("parent_id") in comments:
            comments[c["parent_id"]]["reply_total"] += 1
    return stories, comments


def attach_comments_to_posts(stories: dict, comments: dict) -> None:
    for c in comments.values():
        pid_hint = c.get("post_id")
        if pid_hint and pid_hint in stories:
            stories[pid_hint].setdefault("comments", []).append(clean_comment(c))


def clean_comment(c: dict) -> dict:
    return {k: v for k, v in c.items() if not k.startswith("_")}


def stories_fallback_html(driver) -> dict:
    """Best-effort fallback from DOM articles when GraphQL parsing is empty."""
    stories: dict[str, dict] = {}
    try:
        arts = driver.find_elements(By.CSS_SELECTOR, "article[data-ft], div[data-ft]")
    except Exception:
        return stories
    for a in arts:
        try:
            text = a.text.strip()
        except Exception:
            continue
        ft = a.get_attribute("data-ft") or ""
        try:
            ftj = json.loads(ft) if ft and ft.strip().startswith("{") else {}
        except Exception:
            ftj = {}
        mf = ftj.get("mf_story_key") or ftj.get("top_level_post_id")
        if not mf and len(text) < 10:
            continue
        sid = str(mf) if mf else f"html_{abs(hash(text[:200])) % 10**12}"
        stories[sid] = {
            "id": sid,
            "text": text or None,
            "created_at_epoch": None,
            "permalink": None,
            "reactions": {"total": 0, "by_type": {}},
            "comment_count": 0,
            "share_count": 0,
            "media": [],
            "_source": "html_fallback",
        }
    return stories


def scroll_capture(driver, max_scrolls: int, already: int, quiet: bool = False) -> list:
    payloads: list = []
    empty_rounds = 0
    for i in range(max_scrolls):
        new_payloads = capture_graphql(driver)
        payloads.extend(new_payloads)
        n_stories, n_comments = parse_counts(new_payloads)
        if not new_payloads or (n_stories == 0 and n_comments == 0 and already + i > 2):
            empty_rounds += 1
        else:
            empty_rounds = 0
        if not quiet:
            print(f"  scroll {i + 1}/{max_scrolls}: this round {len(new_payloads)} payloads, "
                  f"stories+{n_stories}, comments+{n_comments}, empty_rounds={empty_rounds}")
        driver.execute_script("window.scrollTo(0, document.body.scrollHeight);")
        time.sleep(2.0)
        if empty_rounds >= 4:
            print("  (no new data for 4 rounds - stopping scroll)")
            break
    payloads.extend(capture_graphql(driver))
    return payloads


def parse_counts(payloads: list) -> tuple[int, int]:
    try:
        stories, comments = parse_payloads(payloads)
        return len(stories), len(comments)
    except Exception:
        return 0, 0


def deep_comments(driver, stories: dict, payloads_store: list, max_post_scroll: int = 25):
    """Open each post permalink and collect its full comment thread."""
    targets = [s for s in stories.values()
               if s.get("permalink") and (s.get("comment_count", 0) > 0 or any(c.get("post_id") == s["id"] for c in []))]
    print(f">> deep comments: {len(targets)} posts with comments")
    for idx, s in enumerate(targets):
        url = s["permalink"]
        try:
            driver.get(url)
            time.sleep(3)
            got = 0
            for _ in range(max_post_scroll):
                new = capture_graphql(driver)
                payloads_store.extend(new)
                st, cm = parse_counts(new)
                got += st + cm
                if st + cm == 0:
                    break
                # try to reveal more comments
                try:
                    more = driver.find_elements(By.PARTIAL_LINK_TEXT, "iew more comments")
                    if more:
                        driver.execute_script("arguments[0].click();", more[0])
                        time.sleep(1.5)
                except Exception:
                    pass
                driver.execute_script("window.scrollTo(0, document.body.scrollHeight);")
                time.sleep(1.5)
            n_st, n_cm = parse_counts(payloads_store)
            print(f"  [{idx + 1}/{len(targets)}] permalink {url}: cumulative stories={n_st}, comments={n_cm}")
        except Exception as e:
            print(f"  !! permalink failed for {url}: {e}")
    # reparse everything so deep-gathered comments attach to posts
    all_stories, all_comments = parse_payloads(payloads_store)
    return all_stories, all_comments, payloads_store


def main() -> int:
    ap = argparse.ArgumentParser(description="Scrape a Facebook page with a logged-in Chrome.")
    ap.add_argument("--profile-id", default=PROFILE_ID_DEFAULT)
    ap.add_argument("--max-scrolls", type=int, default=40)
    ap.add_argument("--headless", action="store_true", help="run without visible window (after first login)")
    ap.add_argument("--chrome", default=None, help="path to chrome.exe binary (default: system Chrome)")
    ap.add_argument("--chromedriver", default=None, help="path to chromedriver.exe (optional; Selenium Manager fetches one by default)")
    ap.add_argument("--use-system-profile", action="store_true",
                    help="mount Windows Chrome's own Default profile directly (reuses your existing "
                         "Facebook login; close all Chrome windows first). By default a copy is used "
                         "instead, keeping scraper browsing separate from normal browsing.")
    ap.add_argument("--skip-deep", action="store_true", help="skip opening each permalink for full comments")
    ap.add_argument("--skip-interactive", action="store_true",
                    help="fail with a clear message instead of waiting at a login prompt (set this in .bat/.cmd files)")
    args = ap.parse_args()

    export_dir = ROOT / "export"
    raw_dir = export_dir / "raw_graphql"
    export_dir.mkdir(exist_ok=True, parents=True)
    if args.use_system_profile:
        import os
        base = os.environ.get("LOCALAPPDATA")
        if not base:
            print("!! --use-system-profile needs Windows (LOCALAPPDATA not set).")
            return 2
        profile_dir = Path(base) / "Google" / "Chrome" / "User Data"
        print(">> using system Chrome profile:", profile_dir)
    else:
        profile_dir = ROOT / "chrome_profile"

    chrome_path = find_chrome(args.chrome)
    if chrome_path is None:
        print("!! No Chrome binary found. Install Chrome or pass --chrome 'C:\\path\\chrome.exe'.")
        return 2
    print(f">> chrome: {chrome_path}")
    driver = make_driver(chrome_path, args.headless, profile_dir, args.chromedriver)
    run_started = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    payloads_store: list = []
    stories: dict = {}
    comments: dict = {}
    try:
        driver.get(PROFILE_URL_T.format(pid=args.profile_id))
        wait_for_login(driver, args.profile_id, interactive=not args.skip_interactive)
        time.sleep(3)
        payloads_store.extend(capture_graphql(driver))
        page_title = driver.title or ""
        page_name = None
        try:
            og = driver.find_element(By.CSS_SELECTOR, 'meta[property="og:title"]')
            page_name = og.get_attribute("content")
        except Exception:
            pass
        if not page_name and page_title and " - " in page_title:
            page_name = page_title.split(" - ")[0]
        print(f">> page title: {page_title!r}")

        payloads = scroll_capture(driver, args.max_scrolls, already=0)
        payloads_store.extend(payloads)
        stories, comments = parse_payloads(payloads_store)
        print(f">> after timeline pass: {len(stories)} stories, {len(comments)} comments")

        if not stories:
            print(">> GraphQL parse produced no stories; using HTML fallback (limited fields).")
            fb_stories = stories_fallback_html(driver)
            for k, v in fb_stories.items():
                stories.setdefault(k, v)

        if not args.skip_deep:
            all_stories, all_comments, payloads_store = deep_comments(driver, stories, payloads_store)
            if all_stories:
                for k, v in stories.items():
                    if k in all_stories:
                        for field, val in v.items():
                            if val and not all_stories[k].get(field):
                                all_stories[k][field] = val
                    else:
                        all_stories[k] = v
                stories = all_stories
                comments = all_comments
            print(f">> after deep pass: {len(stories)} stories, {len(comments)} comments")

        attach_comments_to_posts(stories, comments)

        now_iso = datetime.now(timezone.utc).isoformat()
        result = {
            "scraped_at": now_iso,
            "profile_id": args.profile_id,
            "page_name": page_name,
            "stories": sorted(stories.values(), key=lambda s: (s.get("created_at_epoch") or 0), reverse=True),
        }
        raw_dir_name = raw_dir / run_started
        raw_dir_name.mkdir(parents=True, exist_ok=True)
        for i, pl in enumerate(payloads_store):
            try:
                (raw_dir_name / f"payload_{i:03}.json").write_text(
                    json.dumps(pl, ensure_ascii=False, indent=1), encoding="utf-8")
            except Exception:
                pass
        out = export_dir / f"scrape_{run_started}.json"
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        (export_dir / "scrape_latest.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        n_media = sum(len(s.get("media") or []) for s in stories.values())
        print(f">> wrote {out} ({len(stories)} stories, {n_media} media, raw payloads in {raw_dir_name})")
    finally:
        try:
            driver.quit()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
