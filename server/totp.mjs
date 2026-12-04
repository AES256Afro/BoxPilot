/**
 * Codes from an authenticator app (M61, the M19.2 second factor for the password path): RFC 6238
 * time-based one-time passwords, HMAC-SHA1, six digits, thirty-second steps, which is what every
 * authenticator app reads from an otpauth:// address without being told anything else.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const stepSeconds = 30;
const digits = 6;

/** RFC 4648 base32, upper case, without padding: the form authenticator apps take a key in. */
export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

/** The bytes of a base32 key as a person might copy it (any case, spaces, padding), or null. */
function base32Decode(text) {
  const clean = String(text ?? "").replace(/[\s=]/g, "").toUpperCase();
  if (!clean || clean.length > 128 || /[^A-Z2-7]/.test(clean)) return null;
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const character of clean) {
    value = (value << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** A new key: 160 random bits, the length RFC 4226 recommends for HMAC-SHA1. */
export function newTotpSecret() {
  return base32Encode(randomBytes(20));
}

/** The step a moment falls in. */
export function totpStep(atMs) {
  return Math.floor(atMs / 1000 / stepSeconds);
}

/** The six-digit code for a key at a step (RFC 4226 dynamic truncation). */
export function totpCode(secret, step) {
  const key = base32Decode(secret);
  if (!key || key.length < 10) throw new Error("Not an authenticator key");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const number = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(number % 10 ** digits).padStart(digits, "0");
}

/**
 * The step a typed code belongs to, or null. A code is good for its own step and one either side,
 * since a phone's clock and the server's are rarely the same second; only steps after `lastStep`
 * count, so a code that was used once, or an older one seen over someone's shoulder, is refused.
 * Spaces in the code are ignored; anything else that is not six digits is refused unread.
 * @param {string} secret
 * @param {unknown} code
 * @param {{ atMs: number, lastStep?: number, window?: number }} options
 */
export function matchTotp(secret, code, { atMs, lastStep = 0, window = 1 }) {
  if (typeof code !== "string" || code.length > 20) return null;
  const typed = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(typed)) return null;
  const now = totpStep(atMs);
  let matched = null;
  // Every candidate is compared, so the time taken does not say which step matched.
  for (let step = now - window; step <= now + window; step += 1) {
    const good = timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(typed));
    if (good && step > lastStep && matched === null) matched = step;
  }
  return matched;
}

/**
 * The address an authenticator app adds the account from: the key plus the names it lists the
 * account under. Shown as text and a link, never sent anywhere.
 * @param {{ secret: string, account: string, issuer?: string }} options
 */
export function totpUri({ secret, account, issuer = "BoxPilot" }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${digits}&period=${stepSeconds}`;
}
