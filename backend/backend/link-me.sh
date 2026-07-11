#!/usr/bin/env bash
# One-off: link your Telegram to your AlphaDegen account (private beta).
# Run from anywhere:  bash backend/backend/link-me.sh
# It asks for 3 things, then POSTs to the deployed link endpoint.
# Nothing is hardcoded or saved — safe to keep in the repo (it stores no secrets).

set -euo pipefail

BASE_URL="https://alphadegen.pxxl.run"

echo "── Link Telegram → AlphaDegen ─────────────────────────────"
read -rp "Your AlphaDegen login email: " EMAIL
read -rp "Your Telegram chat id [7264644885]: " CHATID
CHATID="${CHATID:-7264644885}"
# Guard: a chat id is a bare number. If a stray command (e.g. /start) or blank
# lands here, stop before we save garbage into the DB.
if ! [[ "$CHATID" =~ ^-?[0-9]+$ ]]; then
  echo "✋ chat id must be numeric — you entered: '$CHATID'. Aborting (nothing saved)."
  exit 1
fi
read -rp "INTERNAL_INGEST_SECRET (from pxxl env): " SECRET
echo ""
echo "Linking $EMAIL  ↔  chat $CHATID ..."
echo ""

curl -sS -X POST "$BASE_URL/api/debug/link-tg" \
  -H "Content-Type: application/json" \
  -H "x-internal-secret: $SECRET" \
  -d "{\"email\":\"$EMAIL\",\"chatId\":\"$CHATID\"}"

echo ""
echo "──────────────────────────────────────────────────────────"
echo "If you see \"ok\":true above — done. DM the bot /wallet to confirm."
