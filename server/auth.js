import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const COOKIE = 'fogueira_sessao';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, 64);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

export async function checkPassword(password, stored) {
  const [salt, key] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(await derive(password, salt, 64), key);
}

// Comparado quando o usuário não existe, para que as duas respostas demorem o mesmo.
export const DUMMY_HASH = await hashPassword(randomBytes(16).toString('hex'));

export function readToken(req) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE) return value;
  }
  return null;
}

export function createSession(db, userId) {
  const token = randomBytes(32).toString('base64url');
  db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
  db.run('INSERT INTO sessions VALUES (?, ?, ?)', sha256(token), userId, Date.now() + SESSION_MS);
  return token;
}

export function findUser(db, token) {
  if (!token) return null;
  return db.get(
    `SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    sha256(token), Date.now(),
  ) ?? null;
}

export function endSession(db, token) {
  db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
}

export function sessionCookie(token, secure) {
  const age = token ? SESSION_MS / 1000 : 0;
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
}
