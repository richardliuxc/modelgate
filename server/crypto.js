import crypto from 'node:crypto';
import { loadSecret } from './config.js';

const MASTER = loadSecret();

/* ---------- AES-256-GCM：上游 Key / 对外 Key 落库加密 ---------- */

export function encrypt(plain) {
  if (plain == null || plain === '') return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${enc.toString('base64url')}.${tag.toString('base64url')}`;
}

export function decrypt(blob) {
  if (!blob) return '';
  const [ver, ivB64, dataB64, tagB64] = String(blob).split('.');
  if (ver !== 'v1') return '';
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

/* ---------- 密码：scrypt ---------- */

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(password, stored) {
  if (!stored) return false;
  const [algo, saltB64, hashB64] = String(stored).split('$');
  if (algo !== 'scrypt' || !saltB64 || !hashB64) return false;
  const salt = Buffer.from(saltB64, 'base64url');
  const expected = Buffer.from(hashB64, 'base64url');
  const actual = crypto.scryptSync(String(password), salt, expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

/* ---------- 会话：HMAC 签名 token ---------- */

export function signSession(payload, ttlSeconds = 60 * 60 * 12) {
  const body = { ...payload, exp: Date.now() + ttlSeconds * 1000 };
  const data = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = crypto.createHmac('sha256', MASTER).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', MASTER).update(data).digest('base64url');
  const a = Buffer.from(sig || '');
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const body = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!body.exp || body.exp < Date.now()) return null;
    return body;
  } catch {
    return null;
  }
}

/* ---------- 对外 Key ---------- */

export const KEY_PREFIX = 'sk-gw-';

export function generateApiKey() {
  const raw = crypto.randomBytes(24).toString('base64url').replace(/[-_]/g, '').slice(0, 32);
  return KEY_PREFIX + raw;
}

export function hashApiKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

export function maskKey(key) {
  if (!key) return '';
  if (key.length <= 14) return key.slice(0, 6) + '••••';
  return `${key.slice(0, 9)}${'•'.repeat(8)}${key.slice(-4)}`;
}

export function shortId(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}
