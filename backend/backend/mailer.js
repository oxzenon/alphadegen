// Email delivery via Resend (HTTPS API — works on Railway out of the box,
// unlike SMTP which often gets blocked on PaaS hosts).
//
// Required env var:
//   RESEND_API_KEY   — from https://resend.com/api-keys
//
// Optional env vars:
//   FROM_EMAIL = "AlphaDegens <noreply@yourdomain.com>"
//                or just "noreply@yourdomain.com"
//   FROM_NAME  = "AlphaDegens"   (used if FROM_EMAIL has no display name)
//
// If FROM_EMAIL isn't set we fall back to Resend's default sandbox sender
// `onboarding@resend.dev`, which works immediately with zero DNS setup.
// For production, verify your own domain in the Resend dashboard and set
// FROM_EMAIL to an address on that domain.
const { Resend } = require('resend');

const SANDBOX_FROM = 'AlphaDegens <onboarding@resend.dev>';

let _client = null;
function getClient() {
  if (_client) return _client;
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  _client = new Resend(key);
  return _client;
}

function resolveFrom() {
  const raw = (process.env.FROM_EMAIL || '').trim();
  if (!raw) return SANDBOX_FROM;
  // Already in "Name <email>" form — pass through.
  if (/<[^>]+>/.test(raw)) return raw;
  const name = (process.env.FROM_NAME || 'AlphaDegens').trim();
  return `${name} <${raw}>`;
}

function resetCodeEmail(code, ttlMinutes) {
  const subject = `Your AlphaDegens reset code: ${code}`;
  const text = [
    `Your verification code is: ${code}`,
    ``,
    `It expires in ${ttlMinutes} minutes.`,
    `If you didn't request a password reset, you can ignore this email.`,
    ``,
    `— AlphaDegens`,
  ].join('\n');

  const html = `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; background:#03070d; padding:40px 16px; color:#e8f6e7;">
    <div style="max-width:480px; margin:0 auto; background:#0B1622; border:1px solid #163040; border-radius:14px; padding:32px;">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:24px;">
        <div style="width:34px; height:34px; border-radius:50%; background:rgba(57,255,136,0.14); display:flex; align-items:center; justify-content:center; color:#39FF88; font-weight:800;">AD</div>
        <strong style="color:#e8f6e7; font-size:16px;">Alpha<span style="color:#39FF88;">Degens</span></strong>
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
  const client = getClient();
  if (!client) {
    console.log('[mailer] RESEND_API_KEY not set — falling back to console.');
    console.log(`[mailer] To: ${to}`);
    console.log(`[mailer] Code: ${code} (expires in ${ttlMinutes}m)`);
    return { ok: true, fallback: true };
  }

  const from = resolveFrom();
  const { subject, text, html } = resetCodeEmail(code, ttlMinutes);

  try {
    const result = await client.emails.send({ from, to, subject, text, html });
    if (result && result.error) {
      console.warn(`[mailer] Resend rejected send to ${to}:`, result.error);
      return {
        ok: false,
        error: {
          message: result.error.message || 'Resend rejected the send',
          name:    result.error.name,
          statusCode: result.error.statusCode,
        },
      };
    }
    const id = result && result.data && result.data.id;
    console.log(`[mailer] Reset code sent to ${to} (id: ${id || '?'})`);
    return { ok: true, id };
  } catch (err) {
    console.warn(`[mailer] Resend send threw for ${to}:`, err.message || err);
    return {
      ok: false,
      error: {
        message: err && err.message,
        name:    err && err.name,
      },
    };
  }
}

module.exports = { sendResetCode };
