// Minimal Telegram Bot REST client. No SDK — we hit the HTTP API directly with
// the built-in fetch shim already present in the project (node-fetch v2 works
// the same as global fetch for the two calls we need). Two reasons:
//   1. Telegraf / node-telegram-bot-api both pull dozens of transitive deps
//      and we only need sendMessage + a URL builder.
//   2. The REST surface is stable; failure modes (timeout, 429) are easier to
//      reason about with raw fetch than with a wrapper's hidden retry logic.

const fetch = global.fetch || require('node-fetch');

class TelegramRateLimitError extends Error {
  constructor(retryAfter) {
    super(`Telegram 429: retry after ${retryAfter}s`);
    this.name = 'TelegramRateLimitError';
    this.retryAfter = retryAfter;
  }
}

async function postMessage({ channelId, text, parseMode = 'HTML', disablePreview = false, replyToMessageId = null, replyMarkup = null }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN not set');
  if (!channelId) throw new Error('channelId is required');
  if (!text) throw new Error('text is required');

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const body = {
    chat_id: channelId,
    text,
    parse_mode: parseMode,
    disable_web_page_preview: !!disablePreview,
  };
  // Inline keyboards (the auto-trade DM bot's tap menus). Omitted entirely when
  // absent so channel posts keep their exact current payload shape.
  if (replyMarkup) body.reply_markup = replyMarkup;
  // Tag the new message as a reply to an earlier post — Telegram renders it
  // as a native quote, which is how milestone follow-ups link back to the
  // original call. allow_sending_without_reply lets the message still send
  // if the original was deleted (we'd rather have an orphan post than crash).
  if (replyToMessageId) {
    body.reply_to_message_id = Number(replyToMessageId);
    body.allow_sending_without_reply = true;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const data = await resp.json().catch(() => null);
  if (resp.status === 429) {
    const retryAfter = (data && data.parameters && data.parameters.retry_after) || 30;
    throw new TelegramRateLimitError(retryAfter);
  }
  if (!resp.ok || !data || !data.ok) {
    const desc = (data && data.description) || `HTTP ${resp.status}`;
    throw new Error(`Telegram sendMessage failed: ${desc}`);
  }
  return {
    ok: true,
    messageId: data.result && data.result.message_id,
    raw: data.result,
  };
}

// Construct a t.me link to a specific message. Two URL forms exist:
//   - t.me/<username>/<msg_id>   ← only works for public channels with a @handle
//   - t.me/c/<numeric>/<msg_id>  ← works for both public and private channels
// We prefer the friendly form when the channel has a username (set via
// TELEGRAM_PUBLIC_CHANNEL_USERNAME env var), else fall back to the universal form.
function buildMessageUrl({ channelId, channelUsername, messageId }) {
  if (!messageId) return null;
  if (channelUsername) {
    const handle = String(channelUsername).replace(/^@/, '');
    return `https://t.me/${handle}/${messageId}`;
  }
  if (channelId) {
    // Telegram channel IDs are "-100<numeric>". Strip the -100 prefix for the
    // /c/ form. If a raw numeric was passed, use it as-is.
    const id = String(channelId).replace(/^-100/, '');
    return `https://t.me/c/${id}/${messageId}`;
  }
  return null;
}

// Send a photo (PNG/JPEG buffer) with an optional HTML caption. Multipart upload
// via native FormData/Blob (Node 18+), so no form-data dependency. Same 429 /
// timeout / error posture as postMessage. Photo timeout is longer (20s) because
// an image upload is heavier than a text POST.
async function sendPhoto({ channelId, photo, caption = '', parseMode = 'HTML', filename = 'card.jpg', replyToMessageId = null }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN not set');
  if (!channelId) throw new Error('channelId is required');
  if (!photo || !photo.length) throw new Error('photo buffer is required');

  const url = `https://api.telegram.org/bot${token}/sendPhoto`;
  const form = new FormData();
  form.append('chat_id', String(channelId));
  if (caption) {
    form.append('caption', caption);
    form.append('parse_mode', parseMode);
  }
  // Same reply semantics as postMessage: quote the original call so milestone
  // cards ride the win-chain; still send if the original was deleted.
  if (replyToMessageId) {
    form.append('reply_to_message_id', String(Number(replyToMessageId)));
    form.append('allow_sending_without_reply', 'true');
  }
  // Buffer → Uint8Array → Blob so the native FormData accepts it as a file part.
  const bytes = photo instanceof Uint8Array ? photo : new Uint8Array(photo);
  form.append('photo', new Blob([bytes], { type: 'image/jpeg' }), filename);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let resp;
  try {
    // No explicit Content-Type — fetch sets the multipart boundary from FormData.
    resp = await fetch(url, { method: 'POST', body: form, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }

  const data = await resp.json().catch(() => null);
  if (resp.status === 429) {
    const retryAfter = (data && data.parameters && data.parameters.retry_after) || 30;
    throw new TelegramRateLimitError(retryAfter);
  }
  if (!resp.ok || !data || !data.ok) {
    const desc = (data && data.description) || `HTTP ${resp.status}`;
    throw new Error(`Telegram sendPhoto failed: ${desc}`);
  }
  return {
    ok: true,
    messageId: data.result && data.result.message_id,
    raw: data.result,
  };
}

module.exports = { postMessage, sendPhoto, buildMessageUrl, TelegramRateLimitError };
