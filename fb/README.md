# zele/fb — Facebook page scraper + portable DB + website sync

Scrapes everything from Facebook page id **61558847143511** through a real
(logged-in) Chrome — posts, text, images, reaction/like numbers, comments —
stores it all in a portable SQLite database with timestamps, and exports a
JSON the future website sync consumes.

Direct scraping without a logged-in browser is blocked by Facebook (verified:
HTTP 400 on `www/m/mbasic.facebook.com`, Graph API requires a token), so the
scraper drives Chrome itself and reads Facebook's own GraphQL responses from
the browser's network log. That is also why a real Chrome profile is used:
the login lives in `chrome_profile/`, not in a cookie file Facebook can see.

## Folder layout

```
zele/fb/
├── run_first_run_login.bat  ONE-TIME double-click: log into Facebook (Windows)
├── RUN_ON_WINDOWS.bat       every run: scrape → DB → media → website feed
├── data_structure.json      the .json data-structure spec + example (schema of everything)
├── db/
│   ├── schema.sql           portable SQLite schema
│   └── facebook_page.db     created on first import (the portable DB)
├── scraper/
│   ├── fb_scrape.py         Selenium/Chrome scraper  → export/scrape_<ts>.json + scrape_latest.json
│   ├── fb_import.py         scrape JSON → db/facebook_page.db (upsert by FB ids)
│   ├── fb_media.py          downloads post images/videos → media/<post_id>/
│   ├── fb_export.py         db → export/website_latest.json (website feed)
│   ├── fb_reply.py          reply hook: website comment → Facebook comment
│   └── fb_make_sample.py    offline smoke test (two fake scrapes; simulates upserts)
├── chrome_profile/          created on 1st run; stores the Facebook login (DO NOT commit/share)
├── export/
│   ├── scrape_latest.json   last scrape (raw-ish)
│   ├── website_latest.json  clean feed for the website sync
│   └── raw_graphql/<ts>/    untouched GraphQL payloads Facebook sent (for parser fixes)
├── media/                   downloaded images/videos, organized media/<post_id>/
└── .venv/                   Python virtualenv (recreated automatically by the .bat files)
```

## Run on Windows (system Chrome)

Everything uses your Windows system Chrome (auto-detected at
`C:\Program Files\Google\Chrome\Application\chrome.exe` etc.).

**First time only — log into Facebook:**
double-click `run_first_run_login.bat`. It opens Chrome with a separate
`chrome_profile\` folder; log into Facebook **inside that window**. If the
script exits early with a login notice, just run the .bat once more — the
login persists afterwards.

**Every run after that:** double-click `RUN_ON_WINDOWS.bat`. It does all four
steps (scrape → import → download media → export website feed) unattended.

Manual equivalent from cmd:

```bat
cd zele\fb
:: 1. scrape
.venv\Scripts\python scraper\fb_scrape.py --skip-interactive
:: 2. import into the portable DB + 3. download images + 4. website export
.venv\Scripts\python scraper\fb_import.py export\scrape_latest.json
.venv\Scripts\python scraper\fb_media.py
.venv\Scripts\python scraper\fb_export.py
```

Useful flags on `fb_scrape.py`:
- `--headless` — no visible window (after login is saved).
- `--use-system-profile` — mount your real Chrome profile
  (`%LOCALAPPDATA%\Google\Chrome\User Data`) directly; **close all Chrome
  windows first**. Reuses the Facebook login you already have in normal
  Chrome instead of the scratch `chrome_profile\`.
- `--chrome "C:\path\chrome.exe"` / `--chromedriver "C:\path\...exe"` —
  explicit binaries (normally unnecessary).
- `--max-scrolls N` (timeline depth), `--skip-deep` (skip per-post comment
  expansion), `--profile-id` (another page).

A matching chromedriver is fetched automatically by Selenium the first time.

## Future sync: new posts → website

Re-run the 4 commands above on any schedule (e.g. Task Scheduler daily).
Everything merges by Facebook post/comment id — new items are inserted,
changed like/comment numbers are refreshed, `first_seen_at`/`last_seen_at`
timestamps track each item, and `post_media` files are downloaded once.

The website should consume `export/website_latest.json`
(see `data_structure.json` for the exact shape). The clean feed mirrors the
documented data structure: posts → text, created_at, permalink, reactions
(total + per type), comment_count, share_count, media (uri + local `file`),
nested comments. Media files live under `media/`; the feed uses relative
paths with `media_base_url: "media/"` so the website can prefix its own host.

For a real sync-to-website script (upload/copy db + media/ + push JSON),
open an issue when the website stack exists — `fb_export.py` output is the
contract it consumes.

## Reply to a website comment (linked to the real event)

(Windows; Chrome must be logged in via one of the first-run flows.)

1. The website registers a comment: insert into `site_comment_links`
   (`site='zele_website'`, `site_comment_id`, `fb_post_id`, optional
   `fb_comment_id` to reply inside a thread, `status='active'`).
2. Reply from this machine (Chrome must be logged in): it opens the real
   post, types and submits the reply as a Facebook comment, stores the
   exchange in `replies`, and marks the link `replied`:

   ```bat
   .venv\Scripts\python scraper\fb_reply.py --link-id 1 --text "Thanks! See you Saturday." --post
   ```

   Without `--post` it only drafts locally in the DB. If the comment-box
   placeholder isn't matched the first time, add your language's wording to
   `placeholders` in `fb_reply.py` (it currently tries English, German,
   Hungarian, French).

## Portable copy

The database is a single file: `db/facebook_page.db`. Copy the whole `fb/`
folder (or just `db/facebook_page.db` + `media/` + `export/`) to move the
dataset anywhere; schema and importer are idempotent.

## Notes / known limits

- Parsing relies on Facebook's live GraphQL shapes. If a run suddenly
  returns 0 stories, the shapes changed: check `export/raw_graphql/<ts>/`
  and adjust `story_from_node`/`comment_from_node` in `fb_scrape.py`.
- A `stories`/`posts` key alias exists on the import path (`fb_import.py`
  accepts both) to survive that kind of drift.
- HTML fallback (`stories_fallback_html`) has almost no numbers — it's only
  a last resort when GraphQL parsing fails; normally don't rely on it.
- Reaction counts come only from payloads Facebook actually rendered —
  counts that never display can be missing.
- Everything here scrapes only this page's public timeline as seen from the
  login session — private data of other users appears in comments as FB
  shows them; keep `chrome_profile/` and the DB local.
