// Email delivery via Gmail SMTP using Nodemailer with OAuth2 auth.
//
// Why OAuth2 instead of an App Password:
//   Basic SMTP auth (user + App Password) over smtp.gmail.com has been
//   observed to hit IPv6 routing failures (ENETUNREACH) on Railway and
//   similar PaaS hosts — Nodemailer resolves smtp.gmail.com to an AAAA
//   record and the container's outbound IPv6 path drops the connection.
//   OAuth2 uses the same SMTP server but Nodemailer handles the token
//   refresh over HTTPS, and Gmail's OAuth path has historically been
//   more reliable from Railway IPs.
//
// Required env vars (all four must be set, or the mailer falls back to
// logging codes to the console — useful for local dev without secrets):
//   GMAIL_USER          — the Gmail address sending mail (e.g. you@gmail.com)
//   GMAIL_CLIENT_ID     — OAuth2 client ID (Google Cloud Console)
//   GMAIL_CLIENT_SECRET — OAuth2 client secret
//   GMAIL_REFRESH_TOKEN — refresh token from OAuth Playground, scope
//                         https://mail.google.com/
//
// Optional:
//   FROM_NAME — display name on outgoing mail. Default "AlphaDegen".

const nodemailer = require('nodemailer');

let _transport = null;

function envReady() {
  return !!(
    process.env.GMAIL_USER &&
    process.env.GMAIL_CLIENT_ID &&
    process.env.GMAIL_CLIENT_SECRET &&
    process.env.GMAIL_REFRESH_TOKEN
  );
}

function getTransport() {
  if (_transport) return _transport;
  if (!envReady()) return null;
  _transport = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      type:         'OAuth2',
      user:          process.env.GMAIL_USER,
      clientId:      process.env.GMAIL_CLIENT_ID,
      clientSecret:  process.env.GMAIL_CLIENT_SECRET,
      refreshToken:  process.env.GMAIL_REFRESH_TOKEN,
    },
  });
  return _transport;
}

function fromHeader() {
  const name = (process.env.FROM_NAME || 'AlphaDegen').trim();
  return `"${name}" <${process.env.GMAIL_USER}>`;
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
//   { ok: false, error: { message, code, command, response } }
async function sendEmail({ to, subject, html, text }) {
  const transport = getTransport();
  if (!transport) {
    console.log('[mailer] OAuth2 env not fully set — falling back to console.');
    console.log(`[mailer] To: ${Array.isArray(to) ? to.join(', ') : to}`);
    console.log(`[mailer] Subject: ${subject}`);
    return { ok: true, fallback: true };
  }

  const plain = text || (html || '').replace(/<[^>]+>/g, '').replace(/\s+\n/g, '\n').trim();

  try {
    const info = await transport.sendMail({
      from:    fromHeader(),
      to,
      subject,
      text:    plain,
      html,
    });
    console.log(`[mailer] Sent to ${Array.isArray(to) ? to.join(', ') : to} (id: ${info.messageId})`);
    return { ok: true, id: info.messageId };
  } catch (err) {
    console.warn(`[mailer] Send failed for ${Array.isArray(to) ? to.join(', ') : to}:`, err.message || err);
    return {
      ok: false,
      error: {
        message: err && err.message,
        code:    err && err.code,
        command: err && err.command,
        response:err && err.response,
      },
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
    await getTransport().verify();
    console.log(`[mailer] Gmail OAuth2 transport ready (user: ${process.env.GMAIL_USER})`);
    return true;
  } catch (err) {
    console.warn('[mailer] Gmail OAuth2 verify failed:', err && err.message ? err.message : err);
    return false;
  }
}

// ── Templated helper (existing call site) ───────────────────────────────────
// Kept as a thin wrapper so app/auth.js's existing forgot-password route
// in server.js doesn't need to change.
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
