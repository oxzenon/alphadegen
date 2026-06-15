"""
X (Twitter) scraper using twikit. Replaces the Apify dependency.

USAGE:
    python3 x_scraper.py '["#airdrop","crypto job"]'

ENV VARS:
    X_AUTH_TOKEN  auth_token cookie from a throwaway x.com account
    X_CT0         ct0 cookie from the same account

HOW TO GET COOKIES:
    1. Log into x.com in Chrome with a throwaway account
    2. Open DevTools -> Application tab -> Cookies -> https://x.com
    3. Copy value of auth_token cookie  -> X_AUTH_TOKEN
    4. Copy value of ct0 cookie         -> X_CT0
    5. Add both to Railway environment variables

OUTPUT:
    JSON array of tweet objects to stdout on success.
    {"error": "..."} on failure, exit code 1.
"""

import asyncio
import json
import os
import sys
from datetime import datetime, timezone

try:
    from twikit import Client
except ImportError as e:
    print(json.dumps({"error": f"twikit not installed: {e}"}))
    sys.exit(1)


MAX_PER_TERM = 20
MAX_TOTAL = 100
INTER_QUERY_DELAY_S = 2.0


def _safe_iso(dt):
    """Coerce twikit's created_at (datetime or string) into an ISO string or None."""
    if dt is None:
        return None
    if isinstance(dt, datetime):
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.isoformat()
    if isinstance(dt, str):
        try:
            parsed = datetime.strptime(dt, "%a %b %d %H:%M:%S %z %Y")
            return parsed.isoformat()
        except (ValueError, TypeError):
            return dt
    return None


def _extract_hashtags(tweet):
    tags = getattr(tweet, "hashtags", None) or []
    out = []
    for h in tags:
        if isinstance(h, str):
            tag = h
        elif isinstance(h, dict):
            tag = h.get("text") or h.get("tag") or ""
        else:
            tag = getattr(h, "text", "") or getattr(h, "tag", "")
        if tag:
            out.append(tag if tag.startswith("#") else f"#{tag}")
    if not out:
        text = getattr(tweet, "text", "") or ""
        import re
        out = re.findall(r"#[A-Za-z0-9_]+", text)
    return out


def _normalize(tweet):
    user = getattr(tweet, "user", None)
    if not user:
        return None
    handle = getattr(user, "screen_name", "") or ""
    handle = handle.lstrip("@")
    if not handle:
        return None
    tweet_id = str(getattr(tweet, "id", "") or "")
    if not tweet_id:
        return None

    return {
        "id": tweet_id,
        "handle": handle,
        "displayName": getattr(user, "name", "") or handle,
        "avatar": getattr(user, "profile_image_url", "") or "",
        "text": getattr(tweet, "text", "") or "",
        "postedAt": _safe_iso(getattr(tweet, "created_at", None)),
        "url": f"https://x.com/{handle}/status/{tweet_id}",
        "hashtags": _extract_hashtags(tweet),
        "dmOpen": None,
        "profileFollowers": getattr(user, "followers_count", None),
        "profileBio": getattr(user, "description", "") or "",
    }


async def run(terms):
    auth_token = os.environ.get("X_AUTH_TOKEN", "").strip()
    ct0 = os.environ.get("X_CT0", "").strip()
    if not auth_token or not ct0:
        print(json.dumps({"error": "Missing X_AUTH_TOKEN or X_CT0 env vars"}))
        sys.exit(1)

    client = Client(language="en")
    try:
        client.set_cookies({"auth_token": auth_token, "ct0": ct0})
    except Exception as e:
        print(json.dumps({"error": f"set_cookies failed: {e}"}))
        sys.exit(1)

    seen_ids = set()
    out = []

    print(f"[twikit] starting search for {len(terms)} terms", file=sys.stderr)

    for i, term in enumerate(terms):
        if len(out) >= MAX_TOTAL:
            break
        if i > 0:
            await asyncio.sleep(INTER_QUERY_DELAY_S)

        try:
            results = await client.search_tweet(term, product="Latest", count=MAX_PER_TERM)
        except Exception as e:
            print(f"[twikit] search failed for {term!r}: {type(e).__name__}: {e}", file=sys.stderr)
            msg = str(e).lower()
            if "rate" in msg or "limit" in msg or "429" in msg:
                await asyncio.sleep(5.0)
            continue

        raw_count = 0
        per_term = 0
        for tw in results:
            raw_count += 1
            if per_term >= MAX_PER_TERM:
                break
            n = _normalize(tw)
            if not n:
                continue
            if n["id"] in seen_ids:
                continue
            seen_ids.add(n["id"])
            out.append(n)
            per_term += 1
            if len(out) >= MAX_TOTAL:
                break
        print(f"[twikit] {term!r}: raw={raw_count} added={per_term}", file=sys.stderr)

    out.sort(
        key=lambda t: (datetime.fromisoformat(t["postedAt"]).timestamp()
                       if t.get("postedAt") else 0),
        reverse=True,
    )
    print(json.dumps(out))


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Missing search terms argument"}))
        sys.exit(1)
    try:
        terms = json.loads(sys.argv[1])
        if not isinstance(terms, list) or not all(isinstance(t, str) for t in terms):
            raise ValueError("terms must be a JSON array of strings")
    except (json.JSONDecodeError, ValueError) as e:
        print(json.dumps({"error": f"Invalid terms argument: {e}"}))
        sys.exit(1)

    try:
        asyncio.run(run(terms))
    except Exception as e:
        print(json.dumps({"error": f"scraper crashed: {e}"}))
        sys.exit(1)


if __name__ == "__main__":
    main()
