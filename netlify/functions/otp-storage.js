// Stateless email verification using HMAC-signed tokens.
// No external storage needed — the server signs what it hands out and
// re-checks the signature when it comes back.
//
// Two tokens are involved:
//   1. OTP token      — issued by send-otp. Binds (email, expiry, code)
//                       WITHOUT containing the code, so reading the token
//                       in the browser does not reveal it.
//   2. Verified token — issued by verify-otp once the code is correct.
//                       submit-form refuses any lead that doesn't carry
//                       one for the submitted email.
//
// The tokens themselves are stateless, but "how many times has this one
// been used" is not: that is recorded in Netlify Blobs (see claim()), so
// the limits hold across every function instance and across cold starts.
const crypto = require('crypto');

let blobs = null;
try {
  blobs = require('@netlify/blobs');
} catch (error) {
  console.error('@netlify/blobs unavailable, usage limits fall back to memory:', error.message);
}

const VERIFIED_TTL_MS = 2 * 60 * 60 * 1000; // time allowed to finish the form after verifying
const MAX_OTP_ATTEMPTS = 5;                 // codes that may be tried per OTP token
const GUARD_STORE = 'form-guards';
const GUARD_TIMEOUT_MS = 3000;
const NONCE_PATTERN = /^[0-9a-f]{24}$/;

/**
 * Signing secret. OTP_SECRET if set; otherwise derived from the
 * TrueEmailer API key, which is always present wherever OTP emails can
 * be sent. There is deliberately no hard-coded fallback.
 */
function getSecret() {
  if (process.env.OTP_SECRET) return process.env.OTP_SECRET;
  if (process.env.TRUEEMAILER_API_KEY) {
    return crypto
      .createHmac('sha256', process.env.TRUEEMAILER_API_KEY)
      .update('cipherform-otp-signing-key')
      .digest('hex');
  }
  throw new Error('No signing secret: set OTP_SECRET or TRUEEMAILER_API_KEY');
}

function sign(...parts) {
  return crypto.createHmac('sha256', getSecret()).update(parts.join('|')).digest('hex');
}

function signaturesMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function encode(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function decode(token) {
  try {
    const obj = JSON.parse(Buffer.from(String(token), 'base64url').toString());
    return obj && typeof obj === 'object' ? obj : null;
  } catch (_) {
    return null;
  }
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/**
 * Generate a random 6-digit OTP
 */
function generateOTP() {
  return crypto.randomInt(0, 1000000).toString().padStart(6, '0');
}

/**
 * Best-effort in-memory counters. They reset when the function
 * cold-starts and aren't shared between instances, which is acceptable
 * for throttling abuse without adding a database.
 */
const counters = new Map();

function hit(key, max, windowMs) {
  const now = Date.now();

  if (counters.size > 5000) {
    for (const [k, record] of counters) {
      if (now > record.resetAt) counters.delete(k);
    }
  }

  const record = counters.get(key);
  if (!record || now > record.resetAt) {
    counters.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true };
  }
  if (record.count >= max) {
    return { allowed: false, minutesLeft: Math.ceil((record.resetAt - now) / 60000) };
  }
  record.count++;
  return { allowed: true };
}

/**
 * Has `key` been written already? Reads the origin directly where the
 * environment allows it, so a write from a moment ago is seen.
 */
async function exists(store, key) {
  try {
    return (await store.getMetadata(key, { consistency: 'strong' })) !== null;
  } catch (error) {
    if (error && error.name === 'BlobsConsistencyError') {
      return (await store.getMetadata(key)) !== null;
    }
    throw error;
  }
}

/**
 * Claim `key`. Resolves true for the first caller and false for everyone
 * after, across all function instances.
 *
 * Two checks, on purpose: a read, then a create-only write. The write is
 * what settles simultaneous requests (only one can create the key); the
 * read catches repeats even where create-only writes aren't enforced,
 * such as the Netlify CLI's local Blobs sandbox.
 *
 * If the store can't be reached the claim falls back to this instance's
 * memory rather than turning real visitors away.
 */
async function claim(event, key) {
  let timer;
  try {
    if (!blobs) throw new Error('module not loaded');
    if (event && event.blobs) blobs.connectLambda(event);
    const store = blobs.getStore(GUARD_STORE);

    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), GUARD_TIMEOUT_MS);
    });
    const attempt = (async () => {
      if (await exists(store, key)) return false;
      const result = await store.set(key, new Date().toISOString(), { onlyIfNew: true });
      return Boolean(result && result.modified);
    })();
    attempt.catch(() => {}); // a late failure after the timeout is already handled

    return await Promise.race([attempt, timeout]);
  } catch (error) {
    console.error(`Guard store unavailable for "${key}", using memory:`, error.message);
    return hit(`claim:${key}`, 1, VERIFIED_TTL_MS).allowed;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Limit OTP emails per recipient and per requesting IP.
 */
function checkRateLimit(email, ip) {
  const HOUR = 60 * 60 * 1000;
  const checks = [hit(`email:${normalizeEmail(email)}`, 10, HOUR)];
  if (ip) checks.push(hit(`ip:${ip}`, 30, HOUR));

  const blocked = checks.find((c) => !c.allowed);
  if (blocked) {
    return {
      allowed: false,
      message: `Too many OTP requests. Please try again in ${blocked.minutesLeft} minute(s).`
    };
  }
  return { allowed: true };
}

/**
 * Create the token returned to the browser alongside the emailed code.
 *
 *   s — covers the code, so it only matches when the right code is sent
 *   m — covers everything except the code, so a token can be recognised
 *       as ours (and its attempts counted) before any code is checked
 */
function createOTPToken(email, otp, expiresAt) {
  const e = normalizeEmail(email);
  const n = crypto.randomBytes(12).toString('hex');
  return encode({
    e,
    x: expiresAt,
    n,
    m: sign('otp-meta', e, expiresAt, n),
    s: sign('otp', e, expiresAt, n, otp)
  });
}

/**
 * Check a submitted code against its OTP token.
 *
 * Every try — right or wrong — first has to claim one of
 * MAX_OTP_ATTEMPTS slots for that token, so the code can't be guessed by
 * spreading requests over many function instances. A correct code is
 * accepted once.
 */
async function verifyOTPToken(event, token, email, otp) {
  const invalid = { valid: false, message: 'Invalid verification token. Please request a new OTP.' };

  const t = decode(token);
  if (!t || typeof t.e !== 'string' || typeof t.n !== 'string' || !NONCE_PATTERN.test(t.n)
      || !Number.isFinite(Number(t.x)) || !t.s || !t.m) {
    return invalid;
  }
  if (!signaturesMatch(t.m, sign('otp-meta', t.e, t.x, t.n))) {
    return invalid;
  }
  if (t.e !== normalizeEmail(email)) {
    return { valid: false, message: 'Email mismatch. Please use the same email you requested OTP for.' };
  }
  if (Date.now() > Number(t.x)) {
    return { valid: false, message: 'OTP has expired. Please request a new OTP.' };
  }

  let hasAttempt = false;
  for (let slot = 0; slot < MAX_OTP_ATTEMPTS && !hasAttempt; slot++) {
    hasAttempt = await claim(event, `otp-attempt/${t.n}/${slot}`);
  }
  if (!hasAttempt) {
    return { valid: false, message: 'Too many attempts. Please request a new OTP.' };
  }

  if (!signaturesMatch(t.s, sign('otp', t.e, t.x, t.n, String(otp)))) {
    return { valid: false, message: 'Invalid OTP. Please check and try again.' };
  }

  if (!(await claim(event, `otp-used/${t.n}`))) {
    return { valid: false, message: 'This code has already been used. Please request a new OTP.' };
  }

  return { valid: true, email: t.e };
}

/**
 * Create the proof-of-verification the browser must send with the lead.
 */
function createVerifiedToken(email) {
  const e = normalizeEmail(email);
  const x = Date.now() + VERIFIED_TTL_MS;
  const n = crypto.randomBytes(12).toString('hex');
  return encode({ e, x, n, s: sign('verified', e, x, n) });
}

/**
 * Check that a lead's email was verified: the proof is ours, is for this
 * address and hasn't expired. Does not consume it — see claimVerifiedToken.
 */
function checkVerifiedToken(token, email) {
  const t = decode(token);
  if (!t || typeof t.e !== 'string' || typeof t.n !== 'string' || !NONCE_PATTERN.test(t.n)
      || !Number.isFinite(Number(t.x)) || !t.s) {
    return { valid: false };
  }
  if (!signaturesMatch(t.s, sign('verified', t.e, t.x, t.n))) return { valid: false };
  if (t.e !== normalizeEmail(email)) return { valid: false };
  if (Date.now() > Number(t.x)) return { valid: false, expired: true };

  return { valid: true, nonce: t.n };
}

/**
 * Consume a proof. One verification records one lead: resolves true the
 * first time and false on any replay. Call only after checkVerifiedToken.
 */
function claimVerifiedToken(event, nonce) {
  return claim(event, `proof-used/${nonce}`);
}

module.exports = {
  normalizeEmail,
  generateOTP,
  checkRateLimit,
  createOTPToken,
  verifyOTPToken,
  createVerifiedToken,
  checkVerifiedToken,
  claimVerifiedToken
};
