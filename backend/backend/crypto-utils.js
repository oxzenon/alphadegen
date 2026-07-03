'use strict';

const crypto = require('crypto');

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;

function validateKey(keyHex) {
  if (!keyHex || typeof keyHex !== 'string') {
    throw new Error('WALLET_ENCRYPTION_KEY is required');
  }
  const buf = Buffer.from(keyHex, 'hex');
  if (buf.length !== KEY_BYTES) {
    throw new Error(`WALLET_ENCRYPTION_KEY must be ${KEY_BYTES * 2} hex chars (${KEY_BYTES} bytes), got ${keyHex.length}`);
  }
  return buf;
}

function encrypt(plaintext, keyHex) {
  const key = validateKey(keyHex);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return pack(iv.toString('hex'), encrypted.toString('hex'), tag.toString('hex'));
}

function decrypt(packed, keyHex) {
  const key = validateKey(keyHex);
  const { iv, ciphertext, tag } = unpack(packed);
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'hex')), decipher.final()]);
  return decrypted.toString('utf8');
}

function pack(iv, ciphertext, tag) {
  return `${iv}:${ciphertext}:${tag}`;
}

function unpack(packed) {
  const parts = packed.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted format — expected iv:ciphertext:tag');
  }
  return { iv: parts[0], ciphertext: parts[1], tag: parts[2] };
}

module.exports = { encrypt, decrypt };
