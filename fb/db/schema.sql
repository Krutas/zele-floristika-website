-- Portable SQLite schema for scraped Facebook page data.
-- Database file: db/facebook_page.db  (one file + media/ folder = portable copy)
-- All timestamps are stored twice: unix epoch seconds + ISO8601 UTC string.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS pages (
    profile_id       TEXT PRIMARY KEY,
    name             TEXT,
    profile_url      TEXT NOT NULL,
    first_scraped_at TEXT NOT NULL,
    last_scraped_at  TEXT NOT NULL,
    meta             TEXT              -- JSON blob for misc page info
);

CREATE TABLE IF NOT EXISTS posts (
    id               TEXT PRIMARY KEY, -- Facebook post id
    profile_id       TEXT NOT NULL REFERENCES pages(profile_id),
    message_text     TEXT,
    permalink        TEXT,
    created_at_epoch INTEGER,
    created_at_iso   TEXT,
    reaction_total   INTEGER NOT NULL DEFAULT 0,   -- "like numbers" (all reactions)
    comment_total    INTEGER NOT NULL DEFAULT 0,
    share_total      INTEGER NOT NULL DEFAULT 0,
    raw_json         TEXT,             -- raw source node for audit/reparse
    first_seen_at    TEXT NOT NULL,
    last_seen_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_posts_profile_time ON posts(profile_id, created_at_iso DESC);

CREATE TABLE IF NOT EXISTS post_media (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id       TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    media_type    TEXT NOT NULL,                -- image | video
    uri           TEXT NOT NULL,                -- facebook CDN url
    file_path     TEXT,                         -- path under fb/ (e.g. media/<post>/x.jpg)
    downloaded_at TEXT,
    UNIQUE(post_id, uri)
);
CREATE INDEX IF NOT EXISTS idx_media_post ON post_media(post_id);

-- Per-reaction-type counters (LIKE, LOVE, HAHA, WOW, SAD, ANGRY, CARE, ...)
CREATE TABLE IF NOT EXISTS reactions (
    post_id       TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    reaction_type TEXT NOT NULL,
    count         INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (post_id, reaction_type)
);

CREATE TABLE IF NOT EXISTS comments (
    id               TEXT PRIMARY KEY,          -- Facebook comment id
    post_id          TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    parent_id        TEXT REFERENCES comments(id) ON DELETE CASCADE,
    author_id        TEXT,
    author_name      TEXT,
    text             TEXT,
    created_at_epoch INTEGER,
    created_at_iso   TEXT,
    reaction_total   INTEGER NOT NULL DEFAULT 0,
    reply_total      INTEGER NOT NULL DEFAULT 0,
    raw_json         TEXT,
    first_seen_at    TEXT NOT NULL,
    last_seen_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id);

-- A comment made on the 3rd-party website, linked to the real Facebook
-- post (event) it belongs to, so replies can be posted to either side.
CREATE TABLE IF NOT EXISTS site_comment_links (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    site             TEXT NOT NULL,             -- e.g. 'zele_website'
    site_comment_id  TEXT NOT NULL,             -- comment id on the website
    site_comment_url TEXT,
    fb_post_id       TEXT REFERENCES posts(id),
    fb_comment_id    TEXT REFERENCES comments(id),
    status           TEXT NOT NULL DEFAULT 'active', -- active | replied | closed
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    UNIQUE(site, site_comment_id)
);

-- Actual reply bodies exchanged between website and Facebook.
CREATE TABLE IF NOT EXISTS replies (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id     INTEGER NOT NULL REFERENCES site_comment_links(id) ON DELETE CASCADE,
    direction   TEXT NOT NULL,                  -- website_to_facebook | facebook_to_website
    body        TEXT NOT NULL,
    remote_ref  TEXT,                           -- fb comment id / website reply id when known
    created_by  TEXT,
    created_at  TEXT NOT NULL
);

-- Every person seen (page owner, commenters): profile link + avatar photo.
CREATE TABLE IF NOT EXISTS people (
    author_id     TEXT PRIMARY KEY,             -- Facebook user/page id
    name          TEXT,
    profile_url   TEXT,
    avatar_uri    TEXT,                         -- facebook CDN url of profile photo
    avatar_file   TEXT,                         -- local path media/avatars/<id>.<ext>
    first_seen_at TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL
);

-- One row per scrape import / website push, with JSON stats.
CREATE TABLE IF NOT EXISTS sync_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at  TEXT NOT NULL,
    finished_at TEXT,
    kind        TEXT NOT NULL,                  -- scrape_import | website_push
    status      TEXT NOT NULL DEFAULT 'running',-- running | done | failed
    stats       TEXT
);
