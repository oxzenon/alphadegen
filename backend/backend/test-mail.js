// Standalone Brevo deliverability probe.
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

console.log('— GMAIL_USER          :', process.env.GMAIL_USER || '(unset)');
console.log('— GMAIL_APP_PASSWORD  :', process.env.GMAIL_APP_PASSWORD ? '(set)' : '(unset)');
console.log('— FROM_EMAIL          :', process.env.FROM_EMAIL || '(unset)');
console.log('— Sending to          :', to);
console.log('— Test code           :', code);

sendResetCode({ to, code, ttlMinutes: 10 })
  .then((r) => {
    console.log('Result:', r);
    if (r && r.fallback) {
      console.log('-> Env not configured, mailer fell back to console.');
    } else if (r && r.ok) {
      console.log('-> Gmail SMTP accepted the send. Check inbox + spam.');
    } else {
      console.log('-> Gmail SMTP REJECTED the send. Read the error above.');
    }
  })
  .catch((err) => console.error('Threw:', err));
