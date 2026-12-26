"""Check stories.json: easy to read, short, in every language, and backed by two different news sites.

Usage: python check_stories.py stories.json   (exit code 1 if anything fails)
"""
import json, re, sys
from urllib.parse import urlparse

TOPICS = {"India", "World", "Business", "Tech", "Sport", "Science"}
FIELDS = ("id", "topic", "date", "title", "text", "source", "url", "also")
HARD = set("amid unassailable bilateral legislation curb curbs slams vows tumble plunge slump escalate escalation allegations alleged sanctions stakeholders framework infrastructure unprecedented fiscal monetary geopolitical injunction mitigate bolster surge impose imposed deploy deployed accord probe envoy".split())


# language key: (name, its letters)
LANGS = {"hi": ("Hindi", r"[\u0900-\u097f]"), "kn": ("Kannada", r"[\u0c80-\u0cff]")}


def numbers(s):
    return sorted(set(re.findall(r"\d+", s["title"].replace(",", "") + " " + s["text"].replace(",", ""))))


def host(u):
    p = urlparse(u)
    return p.hostname.removeprefix("www.") if p.scheme == "https" and p.hostname else None


def problems(d):
    out, ids, urls = [], set(), set()
    if not 10 <= len(d["items"]) <= 20:
        out.append(f"{len(d['items'])} stories, want 10 to 20")
    for s in d["items"]:
        bad = lambda m: out.append(f"{s.get('id')}: {m}")
        if any(not s.get(f) for f in FIELDS):
            bad("missing field"); continue
        if s["topic"] not in TOPICS: bad("unknown topic")
        if len(s["title"]) > 50: bad(f"title has {len(s['title'])} characters, max 50")
        if len(s["text"]) > 95: bad(f"text has {len(s['text'])} characters, max 95")
        for part in re.split(r"(?<=[.!?])\s+", s["text"]):
            if len(part.split()) > 16: bad(f"sentence too long: {part}")
        hard = [w for w in re.findall(r"[a-z]+", (s["title"] + " " + s["text"]).lower()) if w in HARD]
        if hard: bad(f"hard words: {hard}")
        for k, (name, letters) in LANGS.items():
            t = s.get(k) or {}
            if not t.get("title") or not t.get("text"):
                bad(f"{name} title or text missing"); continue
            for f, most in (("title", 52), ("text", 105)):
                if len(t[f]) > most: bad(f"{name} {f} has {len(t[f])} characters, max {most}")
                if not re.search(letters, t[f]): bad(f"{name} {f} is not in {name}")
            if numbers(t) != numbers(s): bad(f"{name} numbers {numbers(t)} differ from English {numbers(s)}")
        if not host(s["url"]) or not host(s["also"]): bad("links must be https")
        elif host(s["url"]) == host(s["also"]): bad("second source must be a different site")
        if s["id"] in ids or s["url"] in urls: bad("repeated story")
        ids.add(s["id"]); urls.add(s["url"])
    return out


if __name__ == "__main__":
    found = problems(json.load(open(sys.argv[1], encoding="utf-8")))
    print("\n".join(found) or "All good")
    sys.exit(bool(found))
