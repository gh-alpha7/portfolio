"""Collect headlines from publishers' public RSS feeds into latest.json (a short list for the page)
and all.json beside it (every story of the last 24 hours, from which the important ones are picked).

Usage: python fetch_news.py OUT.json   (standard library only)
Keeps each publisher's own headline, a short cut of its intro, and the link.
"""
import concurrent.futures as cf, datetime as dt, hashlib, html, json, os, re, sys, urllib.request
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime

TOI = "https://timesofindia.indiatimes.com/rssfeeds/%s.cms"
FB = "https://feeds.feedburner.com/%s"
HINDU = "https://www.thehindu.com/%s/feeder/default.rss"
HT = "https://www.hindustantimes.com/feeds/rss/%s/rssfeed.xml"
BBC = "https://feeds.bbci.co.uk/%s/rss.xml"
GU = "https://www.theguardian.com/%s/rss"
FEEDS = [
    ("The Hindu", "India", HINDU % "news/national"), ("The Hindu", "Business", HINDU % "business"),
    ("The Hindu", "Sport", HINDU % "sport"), ("The Hindu", "Science", HINDU % "sci-tech/science"),
    ("NDTV", "India", FB % "ndtvnews-india-news"), ("NDTV", "World", FB % "ndtvnews-world-news"),
    ("NDTV", "Sport", FB % "ndtvsports-latest"), ("Gadgets 360", "Tech", FB % "gadgets360-latest"),
    ("Times of India", "India", TOI % "-2128936835"), ("Times of India", "World", TOI % "296589292"),
    ("Times of India", "Business", TOI % "1898055"), ("Times of India", "Sport", TOI % "4719148"),
    ("Hindustan Times", "India", HT % "india-news"), ("Hindustan Times", "World", HT % "world-news"),
    ("Mint", "Business", "https://www.livemint.com/rss/markets"),
    ("BBC", "World", BBC % "news/world"), ("BBC", "Tech", BBC % "news/technology"),
    ("BBC", "Science", BBC % "news/science_and_environment"),
    ("The Guardian", "World", GU % "world"), ("The Guardian", "Tech", GU % "technology"),
    ("The Guardian", "Science", GU % "science"),
    ("Al Jazeera", "World", "https://www.aljazeera.com/xml/rss/all.xml"),
    ("TechCrunch", "Tech", "https://techcrunch.com/feed/"),
]
SKIP = re.compile(r"horoscope|wordle|crossword|quiz|lottery|astrolog|coupon|live updates|live score|\blive:|podcast|newsletter|photos?:|in pics|watch:|best deals", re.I)
STOP = set("a an the of in on at to for and or as is are was with by from after over his her its it be has have will says say new india".split())
UTC = dt.timezone.utc
MAX_TEXT, PER_FEED, PER_TOPIC, MAX_AGE_H = 92, 4, 10, 24


def clean(s):
    s = html.unescape(re.sub(r"<[^>]+>", " ", html.unescape(s or "")))
    return re.sub(r"\s+", " ", s).strip()


def shorten(s, n=MAX_TEXT):
    if len(s) <= n:
        return s
    head = s[:n + 1]
    ends = [m.end() for m in re.finditer(r"(?<=[a-z0-9)]{2})[.!?](?=\s)", head)]
    if ends and ends[-1] >= 45:
        return head[:ends[-1]]
    return s[:n - 1].rsplit(" ", 1)[0].rstrip(" ,;:-") + "…"


def words(s):
    return {w for w in re.findall(r"[a-z0-9]+", s.lower()) if w not in STOP}


def same(a, b):
    return len(a & b) >= 3 and len(a & b) / max(1, min(len(a), len(b))) >= 0.6


def when(s):
    if not s:
        return None
    try:
        d = parsedate_to_datetime(s.strip())
    except (TypeError, ValueError):
        try:
            d = dt.datetime.fromisoformat(s.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
    return (d if d.tzinfo else d.replace(tzinfo=UTC)).astimezone(UTC)


def parse(raw, source, topic, now):
    out = []
    for it in ET.fromstring(raw.strip()).iter("item"):
        get = lambda t: it.findtext(t) or ""
        title, text = clean(get("title")), clean(get("description"))
        url = re.sub(r"^http://", "https://", get("link").strip())
        at = when(get("pubDate"))
        if not (title and at and url.startswith("https://")) or SKIP.search(title):
            continue
        if not dt.timedelta(minutes=-10) <= now - at <= dt.timedelta(hours=MAX_AGE_H):
            continue
        if len(text) < 30 or text.lower() == title.lower():
            continue
        out.append(dict(id=hashlib.sha1(url.encode()).hexdigest()[:12], topic=topic, title=title,
                        text=shorten(text), source=source, url=url, at=at.isoformat(timespec="seconds")))
    return sorted(out, key=lambda s: s["at"], reverse=True)


def grab(feed, now):
    source, topic, url = feed
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; ThreeLineNews/1.0; +https://github.com/gh-alpha7/portfolio)"})
        with urllib.request.urlopen(req, timeout=25) as r:
            return feed, parse(r.read(5_000_000), source, topic, now), None
    except Exception as e:  # one bad feed must not stop the rest
        return feed, [], f"{type(e).__name__}: {e}"[:120]


def pick(groups):
    """Newest first across feeds, a few per feed, near-identical headlines once."""
    pool = sorted((s for g in groups for s in g[:PER_FEED * 3]), key=lambda s: s["at"], reverse=True)
    kept, seen, count = [], [], {}
    for s in pool:
        k, w = (s["source"], s["topic"]), words(s["title"])
        if count.get(k, 0) >= PER_FEED or count.get(s["topic"], 0) >= PER_TOPIC or any(same(w, o) for o in seen):
            continue
        count[k] = count.get(k, 0) + 1
        count[s["topic"]] = count.get(s["topic"], 0) + 1
        seen.append(w)
        kept.append(s)
    return kept


def everything(groups):
    """Every story, newest first, no limit. The same event at another publisher goes in "alsoIn"."""
    kept, seen, urls = [], [], set()
    for s in sorted((s for g in groups for s in g), key=lambda s: s["at"], reverse=True):
        if s["url"] in urls:
            continue
        urls.add(s["url"])
        w = words(s["title"])
        i = next((i for i, o in enumerate(seen) if same(w, o)), None)
        if i is None:
            seen.append(w)
            kept.append({**s, "alsoIn": []})
        else:
            kept[i]["alsoIn"].append({"source": s["source"], "title": s["title"], "url": s["url"]})
    return kept


def main(path):
    now = dt.datetime.now(UTC)
    with cf.ThreadPoolExecutor(8) as ex:
        res = list(ex.map(lambda f: grab(f, now), FEEDS))
    for (source, topic, _), items, err in res:
        print(f"{'FAIL' if err else 'ok  '} {source:20} {topic:9} {len(items):3} {err or ''}")
    items = pick([r[1] for r in res])
    if len(items) < 5:
        sys.exit("Too few stories, keeping the previous file")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"updatedAt": now.isoformat(timespec="seconds"), "items": items,
                   "feeds": [{"source": s, "topic": t, "stories": len(i), "error": e} for (s, t, _), i, e in res]},
                  f, ensure_ascii=False, indent=1)
    full = everything([r[1] for r in res])
    with open(os.path.join(os.path.dirname(path), "all.json"), "w", encoding="utf-8") as f:
        json.dump({"updatedAt": now.isoformat(timespec="seconds"), "items": full}, f, ensure_ascii=False, indent=1)
    print(len(items), "stories saved for the page,", len(full), "in all.json")


if __name__ == "__main__":
    main(sys.argv[1])
