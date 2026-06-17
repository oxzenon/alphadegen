// Email delivery via Gmail SMTP using nodemailer.
// Requires GMAIL_USER and GMAIL_APP_PASSWORD in .env (App Password from Google account
// with 2FA enabled). Falls back to console-logging if credentials are missing.
const nodemailer = require('nodemailer');

let _transport = null;
function getTransport() {
  if (_transport) return _transport;
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) return null;
  _transport = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
  });
  return _transport;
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

function parseSender(defaultEmail) {
  // FROM_EMAIL supports "Name <email@host>" or just "email@host".
  // Falls back to the Gmail account address if FROM_EMAIL is unset.
  const raw = (process.env.FROM_EMAIL || '').trim();
  const match = raw.match(/^\s*(.+?)\s*<([^>]+)>\s*$/);
  if (match) return { name: match[1], email: match[2] };
  if (raw) return { name: process.env.FROM_NAME || 'AlphaDegens', email: raw };
  if (defaultEmail) return { name: process.env.FROM_NAME || 'AlphaDegens', email: defaultEmail };
  return null;
}

async function sendResetCode({ to, code, ttlMinutes }) {
  const transport = getTransport();
  const user = process.env.GMAIL_USER;
  const sender = parseSender(user);
  const { subject, text, html } = resetCodeEmail(code, ttlMinutes);

  if (!transport || !sender) {
    if (!transport) console.log('[mailer] GMAIL_USER / GMAIL_APP_PASSWORD not set — falling back to console.');
    if (!sender) console.log('[mailer] No sender resolvable — falling back to console.');
    console.log(`[mailer] To: ${to}`);
    console.log(`[mailer] Code: ${code} (expires in ${ttlMinutes}m)`);
    return { ok: true, fallback: true };
  }

  try {
    const info = await transport.sendMail({
      from: `"${sender.name}" <${sender.email}>`,
      to,
      subject,
      text,
      html,
    });
    console.log(`[mailer] Reset code sent to ${to} (id: ${info.messageId})`);
    return { ok: true, id: info.messageId };
  } catch (err) {
    console.warn(`[mailer] Gmail SMTP send failed for ${to}:`, err.message || err);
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

module.exports = { sendResetCode };
