// Standalone Gmail SMTP deliverability probe.
// Run from this folder:  node test-mail.js you@example.com
require('dotenv').config();
const crypto = require('crypto');
const { sendResetCode } = require('./mailer');

const to = process.argv[2];
if (!to) {
  console.error('Usage: node test-mail.js <recipient@example.com>');
  process.exit(1);
}

const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
const pwd = process.env.GMAIL_APP_PASSWORD || '';

console.log('— GMAIL_USER         :', process.env.GMAIL_USER || '(unset)');
console.log('— GMAIL_APP_PASSWORD :', pwd
  ? `(set, length ${pwd.length}, has-spaces: ${/\s/.test(pwd)})`
  : '(unset)');
console.log('— FROM_NAME          :', process.env.FROM_NAME || '(unset — default AlphaDegens)');
console.log('— Sending to         :', to);
console.log('— Test code          :', code);

sendResetCode({ to, code, ttlMinutes: 10 })
  .then((r) => {
    console.log('Result:', r);
    if (r && r.fallback) {
      console.log('-> Env not configured, mailer fell back to console.');
    } else if (r && r.ok) {
      console.log(`-> Gmail SMTP accepted the send via port ${r.port}. Check inbox + spam.`);
    } else {
      console.log('-> Gmail SMTP REJECTED the send. Read the error above.');
    }
  })
  .catch((err) => console.error('Threw:', err));
