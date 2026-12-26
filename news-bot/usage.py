"""Print how many tokens and web calls this Claude session has used so far, from its own local record.

Usage: python3 usage.py   (the cost is what the same tokens cost at API prices; on a Claude plan they come out of the plan's limit)
"""
import glob, json, os

# USD per million tokens: input, 5-minute cache write, 1-hour cache write, cache read, output (platform.claude.com pricing, Dec 2026)
PRICES = {"claude-opus-5-6": (4, 5, 8, 0.20, 20), "claude-sonnet-5-6": (2, 2.5, 4, 0.10, 10)}

replies, calls = {}, {}
for path in glob.glob(os.path.expanduser("~/.claude/projects/**/*.jsonl"), recursive=True):
    for line in open(path, encoding="utf-8"):
        try:
            m = json.loads(line).get("message")
        except (ValueError, AttributeError):
            continue
        if not isinstance(m, dict):
            continue
        if m.get("usage") and m.get("id"):
            replies[m["id"]] = (m.get("model"), m["usage"])  # one reply can span several lines: count it once
        for part in m.get("content") if isinstance(m.get("content"), list) else []:
            if isinstance(part, dict) and part.get("type") == "tool_use":
                calls[part.get("id")] = part.get("name")

total, cost, unpriced = [0] * 5, 0, set()
for model, u in replies.values():
    written, split = u.get("cache_creation_input_tokens") or 0, u.get("cache_creation") or {}
    hour = split.get("ephemeral_1h_input_tokens") or 0
    row = (u.get("input_tokens") or 0, written - hour, hour, u.get("cache_read_input_tokens") or 0, u.get("output_tokens") or 0)
    total = [a + b for a, b in zip(total, row)]
    price = next((p for name, p in PRICES.items() if str(model).startswith(name)), None)
    if price:
        cost += sum(n * p for n, p in zip(row, price)) / 1e6
    elif sum(row):
        unpriced.add(str(model))

if not replies:
    print("No usage record found")
else:
    names = list(calls.values())
    print(f"New text read: {sum(total[:3]):,} tokens")
    print(f"Text read again from cache: {total[3]:,} tokens")
    print(f"Written: {total[4]:,} tokens")
    print(f"Web calls: {names.count('WebSearch')} searches, {names.count('WebFetch')} pages")
    print(f"Same tokens at API prices: about ${cost:.2f}" + (f" (without {', '.join(sorted(unpriced))})" if unpriced else ""))
