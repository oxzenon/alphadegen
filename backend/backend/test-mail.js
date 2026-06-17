// Standalone Resend deliverability probe.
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

console.log('— RESEND_API_KEY :', process.env.RESEND_API_KEY ? '(set)' : '(unset)');
console.log('— FROM_EMAIL     :', process.env.FROM_EMAIL || '(unset — using sandbox)');
console.log('— Sending to     :', to);
console.log('— Test code      :', code);

sendResetCode({ to, code, ttlMinutes: 10 })
  .then((r) => {
    console.log('Result:', r);
    if (r && r.fallback) {
      console.log('-> RESEND_API_KEY missing, mailer fell back to console.');
    } else if (r && r.ok) {
      console.log('-> Resend accepted the send. Check inbox + spam.');
    } else {
      console.log('-> Resend REJECTED the send. Read the error above.');
    }
  })
  .catch((err) => console.error('Threw:', err));
