#!/usr/bin/env bash
# One-off: link your Telegram to your AlphaDegen account (private beta).
# Run from anywhere:  bash backend/backend/link-me.sh
# It asks for 3 things, then POSTs to the deployed link endpoint.
# Nothing is hardcoded or saved — safe to keep in the repo (it stores no secrets).

set -euo pipefail

BASE_URL="https://alphadegen.pxxl.run"

# Strip control characters (CR, tabs, stray newlines) from anything typed or
# pasted. On Windows terminals a pasted value routinely carries a trailing \r,
# and because the JSON body below is hand-built, that \r lands INSIDE a JSON
# string — which the server rejects with
#   "Bad control character in string literal in JSON at position N"
# from body-parser, before the route is ever reached. It looks like an auth or
# endpoint failure but is purely a paste artifact. Also trims spaces, which are
# never valid in any of these three values.
clean() {
  printf '%s' "$1" | tr -d '[:cntrl:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

echo "── Link Telegram → AlphaDegen ─────────────────────────────"
read -rp "Your AlphaDegen login email: " EMAIL_RAW
EMAIL="$(clean "$EMAIL_RAW")"
read -rp "Your Telegram chat id [7264644885]: " CHATID_RAW
CHATID="$(clean "${CHATID_RAW:-7264644885}")"
# Guard: a chat id is a bare number. If a stray command (e.g. /start) or blank
# lands here, stop before we save garbage into the DB.
if ! [[ "$CHATID" =~ ^-?[0-9]+$ ]]; then
  echo "✋ chat id must be numeric — you entered: '$CHATID'. Aborting (nothing saved)."
  exit 1
fi
# An email with no @ is a typo, and the server would 404 on the user lookup
# anyway — catch it here where the message is clearer.
if [[ "$EMAIL" != *@*.* ]]; then
  echo "✋ that doesn't look like an email: '$EMAIL'. Aborting (nothing saved)."
  exit 1
fi
read -rp "INTERNAL_INGEST_SECRET (from pxxl env): " SECRET_RAW
SECRET="$(clean "$SECRET_RAW")"
if [[ -z "$SECRET" ]]; then
  echo "✋ secret is empty — the endpoint fails closed and would 401. Aborting."
  exit 1
fi
echo ""
echo "Linking $EMAIL  ↔  chat $CHATID ..."
echo ""

# -i so the status line is visible: a 401 (wrong secret), 404 (no user with that
# email) and 400 (bad body) are otherwise easy to mistake for one another.
curl -sS -i -X POST "$BASE_URL/api/debug/link-tg" \
  -H "Content-Type: application/json" \
  -H "x-internal-secret: $SECRET" \
  -d "{\"email\":\"$EMAIL\",\"chatId\":\"$CHATID\"}"

echo ""
echo "──────────────────────────────────────────────────────────"
echo "Expect  HTTP/1.1 200  and  \"ok\":true  above. Then DM the bot /wallet."
echo "  401 → wrong INTERNAL_INGEST_SECRET"
echo "  404 → no account with that email on the CURRENT database (sign up first)"
echo "  400 → WALLET_ENCRYPTION_KEY not set in the host env"
