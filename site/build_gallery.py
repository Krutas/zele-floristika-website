"""Build the gallery feed for the site from the scraped Facebook DB.

Picks the best cake and dessert posts (photo + real comments), shortens every
person's name to "First L.", and writes:
  site/gallery-data.js   window.ZELE_GALLERY = {...}
  site/gallery/<post_id>.jpg
  site/gallery/avatars/<hash>.jpg   commenters' 32x32 profile photos (real photos only)

Usage (from the repo root): python3 site/build_gallery.py . [count]
Post ids listed in site/exclude_posts.txt are skipped (e.g. photos with screenshots pasted on top).
"""
import hashlib, json, re, shutil, sqlite3, sys, unicodedata
from pathlib import Path
from PIL import Image

root = Path(sys.argv[1])
count = int(sys.argv[2]) if len(sys.argv) > 2 else 24
DESSERT_COUNT = 12
fb = root / "fb"
out_dir = root / "site"
img_dir = out_dir / "gallery"
img_dir.mkdir(parents=True, exist_ok=True)
for old in img_dir.glob("*.jpg"):
    old.unlink()
av_dir = img_dir / "avatars"
av_dir.mkdir(exist_ok=True)
for old in av_dir.glob("*.jpg"):
    old.unlink()

db = sqlite3.connect(fb / "db" / "facebook_page.db")
db.row_factory = sqlite3.Row
PAGE_NAMES = {"žele floristika", "zele floristika"}
PAGE_ID = db.execute("select profile_id from pages limit 1").fetchone()[0]
AVATARS = {
    r["author_id"]: fb / r["avatar_file"]
    for r in db.execute("select author_id, avatar_file from people where avatar_file is not null and coalesce(avatar_is_default,0)=0")
    if (fb / r["avatar_file"]).exists()
}
if (fb / "media" / "avatars" / f"{PAGE_ID}.jpg").exists():
    AVATARS.setdefault(PAGE_ID, fb / "media" / "avatars" / f"{PAGE_ID}.jpg")


def avatar_for(author_id, page):
    """Copy a commenter's real profile photo (32x32, as on Facebook) under a hashed name."""
    key = PAGE_ID if page else author_id
    src = AVATARS.get(key)
    if not src:
        return None
    name = hashlib.sha1(f"zele:{key}".encode()).hexdigest()[:12] + ".jpg"
    dest = av_dir / name
    if not dest.exists():
        Image.open(src).convert("RGB").save(dest, "JPEG", quality=90)
    return f"gallery/avatars/{name}"


def is_page(name):
    return (name or "").strip().lower() in PAGE_NAMES


def short_name(full):
    parts = [p for p in re.split(r"\s+", (full or "").strip()) if p]
    if not parts:
        return "Svečias"
    first = parts[0]
    if not (first[:1].isupper() and first[1:].islower()):
        first = first.capitalize()
    if len(parts) == 1:
        return first
    return f"{first} {parts[-1][0].upper()}."


# Every known full name (commenters + people table), longest first, for scrubbing mentions.
names = set()
for r in db.execute("select distinct author_name n from comments union select name from people"):
    n = (r["n"] or "").strip()
    if n and not is_page(n) and len(n.split()) >= 2:
        names.add(n)
name_list = sorted(names, key=len, reverse=True)
name_re = re.compile("|".join(re.escape(n) for n in name_list)) if name_list else None


def scrub(text):
    """Replace full-name mentions of people with 'First L.'."""
    if not text:
        return ""
    text = unicodedata.normalize("NFC", text)
    text = re.sub(r"@{2,}|\uFFFD+", "", text)  # stray placeholders left by the scraper
    if name_re:
        text = name_re.sub(lambda m: short_name(m.group(0)), text)
    return text.strip()


LETTERS = re.compile(r"[^\W\d_]", re.UNICODE)
PRAISE = re.compile(
    r"graž|graz|nuostab|šedevr|sedevr|super|fain|skan|wow|vau|nereal|fantast|puik|stebukl|ačiū|aciu|"
    r"žav|zav|meistr|menas|šauni|sauni|grož|groz|tobul|nuosta|beauty|beautiful|amazing|шедевр|красив|прекрас",
    re.IGNORECASE,
)
DESSERT = re.compile(r"desert|rinkin|taurel", re.IGNORECASE)
OFF_TOPIC = re.compile(r"kain|kiek kainuo|цен|сколько|atsisveikin", re.IGNORECASE)


def rank(c):
    t = c["text"] or ""
    s = (c["reaction_total"] or 0) * 2
    s += 3 if PRAISE.search(t) else 0
    s -= 4 if OFF_TOPIC.search(t) else 0
    s += min(len(t), 120) / 60
    return s


def usable(text, author):
    t = (text or "").strip()
    if len(t) < 3 or len(t) > 260:
        return False
    # Drop comments that are only a tagged name (with or without emoji).
    stripped = t
    if name_re:
        stripped = name_re.sub("", stripped)
    return len(LETTERS.findall(stripped)) >= 3


posts = db.execute(
    """select p.id, p.message_text, p.permalink, p.created_at_iso, p.reaction_total, p.comment_total,
              (select file_path from post_media m where m.post_id=p.id and m.media_type='image'
                 and m.file_path is not null order by m.id limit 1) img
       from posts p"""
).fetchall()

EXCLUDE = set()
_ex = Path(__file__).with_name("exclude_posts.txt")
if _ex.exists():
    EXCLUDE = {l.strip() for l in _ex.read_text().splitlines() if l.strip()}

scored = []
for p in posts:
    if p["id"] in EXCLUDE:
        continue
    if DESSERT.search(p["message_text"] or ""):
        continue
    if not p["img"] or not (fb / p["img"]).exists():
        continue
    cs = db.execute(
        "select author_id, author_name, text, reaction_total, created_at_epoch from comments "
        "where post_id=? and parent_id is null order by created_at_epoch, id",
        (p["id"],),
    ).fetchall()
    visitor = [c for c in cs if not is_page(c["author_name"]) and usable(c["text"], c["author_name"]) and not OFF_TOPIC.search(c["text"] or "")]
    if len(visitor) < 3:
        continue
    score = len(visitor) * 3 + p["reaction_total"] / 20
    scored.append((score, p, cs, visitor))

scored.sort(key=lambda s: s[0], reverse=True)
chosen = scored[:count]
chosen.sort(key=lambda s: s[1]["created_at_iso"] or "", reverse=True)  # newest first

def build_item(p, cs, visitor, max_comments=6, top_n=5):
    # Up to 6 comments: the most-liked visitor comments, kept in time order, plus the page's replies after them.
    top = [c for c in sorted(visitor, key=rank, reverse=True) if not OFF_TOPIC.search(c["text"] or "")][:top_n]
    keep_ids = {id(c) for c in top}
    kept_names = {short_name(c["author_name"]) for c in top}
    all_short = {short_name(n) for n in name_list}

    def reply_fits(c):
        # A page reply that addresses someone must address a commenter we show.
        t = scrub(c["text"])
        addressed = [n for n in all_short if t.startswith(n)]
        return not addressed or any(n in kept_names for n in addressed)

    thread = []
    for c in cs:
        page = is_page(c["author_name"])
        if id(c) in keep_ids or (page and usable(c["text"], c["author_name"]) and reply_fits(c) and len(thread) < 7):
            thread.append(c)
    # Drop page replies that would come before any visitor comment.
    while thread and is_page(thread[0]["author_name"]):
        thread.pop(0)
    thread = thread[:max_comments]
    comments = [
        {
            "name": "Žele floristika" if is_page(c["author_name"]) else short_name(c["author_name"]),
            "page": is_page(c["author_name"]),
            "text": scrub(c["text"]),
            "likes": c["reaction_total"] or 0,
            "avatar": avatar_for(c["author_id"], is_page(c["author_name"])),
        }
        for c in thread
    ]

    src = fb / p["img"]
    im = Image.open(src).convert("RGB")
    im.thumbnail((900, 900))
    dest = img_dir / f"{p['id']}.jpg"
    im.save(dest, "JPEG", quality=84, optimize=True, progressive=True)

    caption = scrub((p["message_text"] or "").strip())
    return (
        {
            "id": p["id"],
            "img": f"gallery/{p['id']}.jpg",
            "w": im.width,
            "h": im.height,
            "caption": caption,
            "date": (p["created_at_iso"] or "")[:10],
            "reactions": p["reaction_total"],
            "comments_total": p["comment_total"],
            "permalink": p["permalink"],
            "comments": comments,
        }
    )


items = [build_item(p, cs, visitor) for score, p, cs, visitor in chosen]

# Desserts: posts whose caption is about desserts, with a photo; comments optional.
desserts = []
for p in sorted(posts, key=lambda r: r["reaction_total"], reverse=True):
    if p["id"] in EXCLUDE or not p["img"] or not (fb / p["img"]).exists():
        continue
    if not DESSERT.search(p["message_text"] or ""):
        continue
    cs = db.execute(
        "select author_id, author_name, text, reaction_total, created_at_epoch from comments "
        "where post_id=? and parent_id is null order by created_at_epoch, id",
        (p["id"],),
    ).fetchall()
    visitor = [c for c in cs if not is_page(c["author_name"]) and usable(c["text"], c["author_name"]) and not OFF_TOPIC.search(c["text"] or "")]
    desserts.append(build_item(p, cs, visitor, max_comments=4, top_n=4))
    if len(desserts) >= DESSERT_COUNT:
        break

data = {
    "source": "Facebook page Žele floristika (public comments; names shortened)",
    "items": items,
    "desserts": desserts,
}
js = "window.ZELE_GALLERY = " + json.dumps(data, ensure_ascii=False, indent=1) + ";\n"
(out_dir / "gallery-data.js").write_text(js, encoding="utf-8")
total = sum(f.stat().st_size for f in img_dir.glob("*.jpg"))
print(f"{len(items)} cakes, {len(desserts)} desserts, {sum(len(i['comments']) for i in items)} comments, images {total/1024:.0f} KB, data {len(js)/1024:.0f} KB")
