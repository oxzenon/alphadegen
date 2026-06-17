// Standalone Gmail OAuth2 deliverability probe.
// Run from this folder:  node test-mail.js you@example.com
require('dotenv').config();
const crypto = require('crypto');
const { sendResetCode, verifyTransport } = require('./mailer');

const to = process.argv[2];
if (!to) {
  console.error('Usage: node test-mail.js <recipient@example.com>');
  process.exit(1);
}

const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');

console.log('— GMAIL_USER          :', process.env.GMAIL_USER          || '(unset)');
console.log('— GMAIL_CLIENT_ID     :', process.env.GMAIL_CLIENT_ID     ? '(set)' : '(unset)');
console.log('— GMAIL_CLIENT_SECRET :', process.env.GMAIL_CLIENT_SECRET ? '(set)' : '(unset)');
console.log('— GMAIL_REFRESH_TOKEN :', process.env.GMAIL_REFRESH_TOKEN ? '(set)' : '(unset)');
console.log('— FROM_NAME           :', process.env.FROM_NAME || '(unset — default AlphaDegen)');
console.log('— Sending to          :', to);
console.log('— Test code           :', code);

(async () => {
  const verified = await verifyTransport();
  console.log('verify():', verified ? 'OK' : 'FAILED');

  const r = await sendResetCode({ to, code, ttlMinutes: 10 });
  console.log('Result:', r);

  if (r.fallback)      console.log('-> Env not configured, mailer fell back to console.');
  else if (r.ok)       console.log('-> Gmail OAuth2 accepted the send. Check inbox + spam.');
  else                 console.log('-> Gmail OAuth2 REJECTED the send. Read the error above.');
})().catch((err) => console.error('Threw:', err));
