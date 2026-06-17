// Email delivery via Gmail SMTP using Nodemailer.
//
// Why Gmail SMTP (after trying Resend and Brevo):
//   • No domain required — sends FROM your real Gmail address.
//   • Fast delivery — Gmail → Gmail is sub-second, no Brevo queue lag.
//   • Free, up to ~500 sends/day.
//   • Confirmed to work on Railway in production.
//
// Required env vars:
//   GMAIL_USER         — the full Gmail address sending the code,
//                        e.g. oxzenon001@gmail.com
//   GMAIL_APP_PASSWORD — a 16-character App Password from Google
//                        (NOT your normal Gmail password — that won't work).
//                        Create one at https://myaccount.google.com/apppasswords
//                        (requires 2-Step Verification enabled).
//
// Optional env vars:
//   FROM_NAME = "AlphaDegens"  (display name on the email — default "AlphaDegens")
//
// We try port 465 (SSL) first. If it ever fails to connect we fall back
// to 587 (STARTTLS). Both ports are supported by Gmail SMTP; using 465
// avoids the STARTTLS handshake which is occasionally flaky on PaaS hosts.

const nodemailer = require('nodemailer');

let _transport = null;
let _transportPort = null;

function makeTransport(port) {
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port,
    secure: port === 465,
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD,
    },
  });
}

function getTransport() {
  if (_transport) return _transport;
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) return null;
  _transportPort = 465;
  _transport = makeTransport(_transportPort);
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

async function trySend(transport, mail) {
  const info = await transport.sendMail(mail);
  return info;
}

async function sendResetCode({ to, code, ttlMinutes }) {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;

  if (!user || !pass) {
    if (!user) console.log('[mailer] GMAIL_USER not set — falling back to console.');
    if (!pass) console.log('[mailer] GMAIL_APP_PASSWORD not set — falling back to console.');
    console.log(`[mailer] To: ${to}`);
    console.log(`[mailer] Code: ${code} (expires in ${ttlMinutes}m)`);
    return { ok: true, fallback: true };
  }

  const fromName = (process.env.FROM_NAME || 'AlphaDegens').trim();
  const { subject, text, html } = resetCodeEmail(code, ttlMinutes);
  const mail = { from: `"${fromName}" <${user}>`, to, subject, text, html };

  // Primary attempt on 465 (SSL).
  try {
    const transport = getTransport();
    const info = await trySend(transport, mail);
    console.log(`[mailer] Reset code sent to ${to} via port ${_transportPort} (id: ${info.messageId})`);
    return { ok: true, id: info.messageId, port: _transportPort };
  } catch (err) {
    const code = err && err.code;
    const isNetwork = ['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ESOCKET', 'EAI_AGAIN'].includes(code);
    console.warn(`[mailer] Port 465 send failed for ${to}: ${code || ''} ${err.message || err}`);

    // Fall back to 587 (STARTTLS) only on network/connect errors. Auth errors
    // would just fail again the same way on a different port.
    if (isNetwork) {
      try {
        _transport = makeTransport(587);
        _transportPort = 587;
        const info = await trySend(_transport, mail);
        console.log(`[mailer] Reset code sent to ${to} via port 587 fallback (id: ${info.messageId})`);
        return { ok: true, id: info.messageId, port: 587 };
      } catch (err2) {
        console.warn(`[mailer] Port 587 fallback also failed for ${to}:`, err2.message || err2);
        return {
          ok: false,
          error: {
            message: err2 && err2.message,
            code:    err2 && err2.code,
            command: err2 && err2.command,
            response:err2 && err2.response,
          },
        };
      }
    }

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
