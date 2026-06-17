// Email delivery via the Gmail HTTPS API (gmail.users.messages.send).
//
// Why not SMTP / Nodemailer:
//   smtp.gmail.com on port 465/587 times out from Railway containers
//   (observed in production — Connection timeout / ENETUNREACH).
//   The Gmail HTTPS API uses port 443, which Railway never blocks, so
//   sends are reliable. Same Gmail account, same OAuth2 credentials
//   we already had for the SMTP attempt — just a different transport.
//
// Required env vars:
//   GMAIL_USER          — the Gmail address sending mail (e.g. you@gmail.com)
//   GMAIL_CLIENT_ID     — OAuth2 client ID (Google Cloud Console)
//   GMAIL_CLIENT_SECRET — OAuth2 client secret
//   GMAIL_REFRESH_TOKEN ��� refresh token from OAuth Playground.
//                         Scope: https://mail.google.com/ (covers gmail.send)
//
// Optional:
//   FROM_NAME — display name on outgoing mail. Default "AlphaDegen".
//
// One-time Google Cloud Console step:
//   Enable the Gmail API for your project:
//   https://console.cloud.google.com/apis/library/gmail.googleapis.com

const { google } = require('googleapis');

let _gmail = null;
let _oauth = null;

function envReady() {
  return !!(
    process.env.GMAIL_USER &&
    process.env.GMAIL_CLIENT_ID &&
    process.env.GMAIL_CLIENT_SECRET &&
    process.env.GMAIL_REFRESH_TOKEN
  );
}

function getGmail() {
  if (_gmail) return _gmail;
  if (!envReady()) return null;
  _oauth = new google.auth.OAuth2(
    process.env.GMAIL_CLIENT_ID,
    process.env.GMAIL_CLIENT_SECRET,
    'https://developers.google.com/oauthplayground'
  );
  _oauth.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });
  _gmail = google.gmail({ version: 'v1', auth: _oauth });
  return _gmail;
}

function fromHeader() {
  const name = (process.env.FROM_NAME || 'AlphaDegen').trim();
  return `"${name}" <${process.env.GMAIL_USER}>`;
}

// Encode arbitrary UTF-8 text safely as an RFC-2047 "encoded-word".
// Required for non-ASCII subjects / display names.
function encodeRfc2047(value) {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function buildRawMime({ from, to, subject, text, html }) {
  const recipients = Array.isArray(to) ? to.join(', ') : to;
  const boundary = `=_ad_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  const headers = [
    `From: ${encodeRfc2047(from)}`,
    `To: ${recipients}`,
    `Subject: ${encodeRfc2047(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const body = [
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    text,
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    html,
    `--${boundary}--`,
    '',
  ];
  const mime = headers.join('\r\n') + '\r\n' + body.join('\r\n');
  // Gmail API expects URL-safe base64.
  return Buffer.from(mime, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

// ── Generic helper ──────────────────────────────────────────────────────────
// sendEmail({ to, subject, html, text? })
//   to:      string | string[]    — recipient address(es)
//   subject: string                — subject line
//   html:    string                — HTML body
//   text:    string  (optional)    — plain-text fallback. If omitted, a
//                                    stripped version of `html` is used.
// Returns:
//   { ok: true,  id: <messageId> }
//   { ok: true,  fallback: true }  — env not configured, code logged to console
//   { ok: false, error: { message, code, status, response } }
async function sendEmail({ to, subject, html, text }) {
  const gmail = getGmail();
  if (!gmail) {
    console.log('[mailer] OAuth2 env not fully set — falling back to console.');
    console.log(`[mailer] To: ${Array.isArray(to) ? to.join(', ') : to}`);
    console.log(`[mailer] Subject: ${subject}`);
    return { ok: true, fallback: true };
  }

  const plain = text || (html || '').replace(/<[^>]+>/g, '').replace(/\s+\n/g, '\n').trim();
  const raw = buildRawMime({
    from:    fromHeader(),
    to,
    subject,
    text:    plain,
    html,
  });

  try {
    const res = await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw },
    });
    const id = res && res.data && res.data.id;
    console.log(`[mailer] Sent to ${Array.isArray(to) ? to.join(', ') : to} (gmail id: ${id || '?'})`);
    return { ok: true, id };
  } catch (err) {
    const status = err && (err.code || err.status);
    const msg    = err && err.message;
    const resp   = err && err.response && err.response.data;
    console.warn(`[mailer] Gmail API send failed for ${Array.isArray(to) ? to.join(', ') : to}: ${status || ''} ${msg || err}`);
    return {
      ok: false,
      error: { message: msg, code: status, status, response: resp },
    };
  }
}

// ── verifyTransport ─────────────────────────────────────────────────────────
// Call inside app.listen() — never at module load — so a stalled OAuth
// handshake can't block server startup. Logs success or the underlying
// error, but never throws.
async function verifyTransport() {
  if (!envReady()) {
    console.warn('[mailer] OAuth2 env not fully set — emails will fall back to console.');
    return false;
  }
  try {
    // Force initialization, then refresh the access token. If the refresh
    // token is invalid or the Gmail API isn't enabled, this fails loudly
    // with a clear error message instead of silently breaking later sends.
    getGmail();
    await _oauth.getAccessToken();
    console.log(`[mailer] Gmail HTTPS API ready (user: ${process.env.GMAIL_USER})`);
    return true;
  } catch (err) {
    console.warn('[mailer] Gmail HTTPS API verify failed:', err && err.message ? err.message : err);
    return false;
  }
}

// ── Templated helper (existing call site) ───────────────────────────────────
// Kept as a thin wrapper so server.js's existing forgot-password route
// doesn't need to change.
function resetCodeEmail(code, ttlMinutes) {
  const subject = `Your AlphaDegen reset code: ${code}`;
  const text = [
    `Your verification code is: ${code}`,
    ``,
    `It expires in ${ttlMinutes} minutes.`,
    `If you didn't request a password reset, you can ignore this email.`,
    ``,
    `— AlphaDegen`,
  ].join('\n');

  const html = `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; background:#03070d; padding:40px 16px; color:#e8f6e7;">
    <div style="max-width:480px; margin:0 auto; background:#0B1622; border:1px solid #163040; border-radius:14px; padding:32px;">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:24px;">
        <div style="width:34px; height:34px; border-radius:50%; background:rgba(57,255,136,0.14); display:flex; align-items:center; justify-content:center; color:#39FF88; font-weight:800;">AD</div>
        <strong style="color:#e8f6e7; font-size:16px;">Alpha<span style="color:#39FF88;">Degen</span></strong>
      </div>
      <h1 style="font-size:20px; color:#ffffff; margin:0 0 8px;">Reset your password</h1>
      <p style="color:#9aaab2; font-size:14px; line-height:1.55; margin:0 0 24px;">
        Use this verification code to set a new password. It expires in <strong style="color:#e8f6e7;">${ttlMinutes} minutes</strong>.
      </p>
      <div style="background:#05101a; border:1px solid rgba(57,255,136,0.25); border-radius:10px; padding:18px; text-align:center; margin-bottom:24px;">
        <div style="font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-size:32px; letter-spacing:0.6rem; font-weight:700; color:#39FF88;">${code}</div>
      </div>
      <p style="color:#5E6B78; font-size:12px; line-height:1.55; margin:0;">
        If you didn't request a password reset, you can safely ignore this email — your password won't change.
      </p>
    </div>
  </div>`;

  return { subject, text, html };
}

async function sendResetCode({ to, code, ttlMinutes }) {
  const { subject, text, html } = resetCodeEmail(code, ttlMinutes);
  return sendEmail({ to, subject, html, text });
}

module.exports = { sendEmail, sendResetCode, verifyTransport };
