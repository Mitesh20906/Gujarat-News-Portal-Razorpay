const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_KEYLEN = 64;
const PASSWORD_PREFIX = 'scrypt';

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

async function hashPassword(plainPassword) {
  if (typeof plainPassword !== 'string' || plainPassword.length < 8) {
    throw new Error('Password must be at least 8 characters.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(plainPassword, salt, SCRYPT_KEYLEN);
  return `${PASSWORD_PREFIX}$${salt}$${derived.toString('hex')}`;
}

async function verifyPassword(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== PASSWORD_PREFIX) {
    return false;
  }
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) {
    return false;
  }
  const derived = await scryptAsync(plainPassword, salt, SCRYPT_KEYLEN);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(derived, expected);
}

function signSessionToken(payload, secret, ttlSeconds = 60 * 60 * 24) {
  if (!secret || secret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const body = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const encodedBody = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secret)
    .update(encodedBody)
    .digest('base64url');
  return `${encodedBody}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (typeof token !== 'string' || typeof secret !== 'string') {
    return null;
  }
  const dotIndex = token.indexOf('.');
  if (dotIndex <= 0 || dotIndex !== token.lastIndexOf('.')) {
    return null;
  }
  const encodedBody = token.slice(0, dotIndex);
  const receivedSig = token.slice(dotIndex + 1);
  if (!encodedBody || !receivedSig) {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encodedBody)
    .digest('base64url');

  if (!safeEqualStrings(expectedSig, receivedSig)) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encodedBody, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload || typeof payload.sub !== 'string' || typeof payload.exp !== 'number') {
    return null;
  }
  if (payload.exp <= nowSec) {
    return null;
  }

  return payload;
}

function generateCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

module.exports = {
  safeEqualStrings,
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
  generateCsrfToken,
};
