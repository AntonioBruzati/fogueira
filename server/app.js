import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, gunzipSync, gzipSync } from 'node:zlib';
import { openDb } from './db.js';
import {
  DUMMY_HASH, checkPassword, createSession, endSession, findUser,
  hashPassword, readToken, sessionCookie,
} from './auth.js';

const PUBLIC = fileURLToPath(new URL('../public', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
};
const compress = promisify(brotliCompress);
const accepts = (req, encoding) => (req.headers['accept-encoding'] ?? '').split(/\s*,\s*/).includes(encoding);
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'microphone=(self), display-capture=(self), camera=()',
};
const MAX_BODY = 128 * 1024; // um SDP com vários codecs passa de 20 KB
const MIN_COMPRESS = 1024;
const PAGE_SIZE = 50;
const COLORS = 6;
const MAX_QUEUE = 2000;
/** O link reserva não informa o endereço de cada visita, então todas dividem um limite maior. */
const SHARED_IP = 'internet';
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new HttpError(status, message); };

function text(value, label, min, max) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (clean.length < min || clean.length > max) {
    fail(400, `${label}: use de ${min} a ${max} caracteres.`);
  }
  return clean;
}

export function createApp(options = {}) {
  const config = {
    dbPath: ':memory:',
    stunUrls: [],
    turnUrls: [],
    turnSecret: '',
    maxCall: 8,
    trustProxy: false,
    tunnel: false, // aceita visitas do cloudflared que roda neste mesmo PC
    pollMs: 25_000,
    graceMs: 15_000,
    ...options,
  };
  const db = openDb(config.dbPath);

  /** Conexões abertas: cid -> { cid, user, token, groups, queue, lastId, poll, timer } */
  const clients = new Map();
  /** Chamadas ativas: roomId -> Map(cid -> participante) */
  const calls = new Map();
  const attempts = new Map();

  // ---------- tempo real ----------

  // Cada página mantém uma pergunta aberta ("long polling"). Ao contrário de SSE, isso passa por
  // qualquer proxy, e uma queda curta de rede não derruba a chamada: a fila espera a volta.
  function send(client, type, data) {
    client.queue.push({ id: ++client.lastId, type, data });
    if (client.queue.length > MAX_QUEUE) dropClient(client);
    else if (client.poll) setImmediate(answerPoll, client);
  }

  function answerPoll(client) {
    const { poll } = client;
    if (!poll) return;
    client.poll = null;
    if (clients.has(client.cid)) expireLater(client);
    poll({ events: client.queue });
  }

  function expireLater(client) {
    clearTimeout(client.timer);
    client.timer = setTimeout(dropClient, config.graceMs, client).unref();
  }

  function openClient(user, token) {
    limit(`conexao:${user.id}`, 60, 60_000);
    const client = {
      cid: randomUUID(), user, token, queue: [], lastId: 0, poll: null, timer: null,
      groups: new Set(listGroups(user).map((group) => group.id)),
    };
    clients.set(client.cid, client);
    expireLater(client);
    announcePresence(user, client.groups);
    return { cid: client.cid };
  }

  function waitEvents(res, user, query, reply) {
    const client = clients.get(query.get('cid'));
    if (!client || client.user.id !== user.id) fail(410, 'A conexão expirou.');
    const after = Number(query.get('after')) || 0;
    client.queue = client.queue.filter((event) => event.id > after);
    answerPoll(client); // libera uma pergunta anterior que tenha se perdido na rede
    client.poll = reply;
    if (client.queue.length) return answerPoll(client);
    clearTimeout(client.timer);
    client.timer = setTimeout(answerPoll, config.pollMs, client).unref();
    res.on('close', () => {
      if (client.poll !== reply) return;
      client.poll = null;
      expireLater(client);
    });
  }
  function broadcast(groupId, type, data) {
    for (const client of clients.values()) {
      if (client.groups.has(groupId)) send(client, type, data);
    }
  }

  const newInvite = () => randomBytes(9).toString('base64url');

  const isOnline = (userId) => [...clients.values()].some((c) => c.user.id === userId);

  function announcePresence(user, groups) {
    for (const groupId of groups) {
      broadcast(groupId, 'presence', { groupId, userId: user.id, name: user.name, online: isOnline(user.id) });
    }
  }

  const participants = (roomId) => [...(calls.get(roomId)?.values() ?? [])];

  function announceCall(groupId, roomId) {
    broadcast(groupId, 'call', { groupId, roomId, participants: participants(roomId) });
  }

  function leaveCall(cid, roomFilter = () => true) {
    for (const [roomId, call] of calls) {
      if (!call.has(cid) || !roomFilter(roomId)) continue;
      call.delete(cid);
      if (!call.size) calls.delete(roomId);
      const room = db.get('SELECT group_id FROM rooms WHERE id = ?', roomId);
      if (room) announceCall(room.group_id, roomId);
    }
  }

  function dropClient(client) {
    if (!clients.delete(client.cid)) return;
    clearTimeout(client.timer);
    answerPoll(client);
    leaveCall(client.cid);
    announcePresence(client.user, client.groups);
  }

  const cleanup = setInterval(() => {
    for (const [key, entry] of attempts) if (entry.reset < Date.now()) attempts.delete(key);
  }, 20_000);
  cleanup.unref();

  // ---------- regras ----------

  function limit(key, max, windowMs) {
    const now = Date.now();
    let entry = attempts.get(key);
    if (!entry || entry.reset < now) attempts.set(key, entry = { count: 0, reset: now + windowMs });
    if (++entry.count > max) fail(429, 'Muitas tentativas seguidas. Espere um pouco e tente de novo.');
  }

  function memberGroup(user, groupId) {
    return db.get(
      `SELECT g.* FROM groups g JOIN members m ON m.group_id = g.id
       WHERE g.id = ? AND m.user_id = ?`, groupId, user.id,
    ) ?? fail(404, 'Servidor não encontrado.');
  }

  function memberRoom(user, roomId) {
    return db.get(
      `SELECT r.*, g.owner_id FROM rooms r
       JOIN groups g ON g.id = r.group_id
       JOIN members m ON m.group_id = r.group_id
       WHERE r.id = ? AND m.user_id = ?`, roomId, user.id,
    ) ?? fail(404, 'Canal não encontrado.');
  }

  const listGroups = (user) => db.all(
    `SELECT g.id, g.name, g.color FROM groups g JOIN members m ON m.group_id = g.id
     WHERE m.user_id = ? ORDER BY g.id`, user.id,
  );

  function addMember(groupId, user) {
    db.run('INSERT OR IGNORE INTO members VALUES (?, ?)', groupId, user.id);
    for (const client of clients.values()) {
      if (client.user.id === user.id) client.groups.add(groupId);
    }
    announcePresence(user, [groupId]);
  }

  function ownedGroup(user, groupId) {
    const group = memberGroup(user, groupId);
    if (group.owner_id !== user.id) fail(403, 'Só o dono do servidor pode fazer isso.');
    return group;
  }

  /** Desliga as conexões de um servidor: de uma pessoa ou, sem userId, de todas. */
  function detach(groupId, userId = null) {
    const rooms = new Set(db.all('SELECT id FROM rooms WHERE group_id = ?', groupId).map((room) => room.id));
    for (const client of clients.values()) {
      if (!client.groups.has(groupId) || (userId !== null && client.user.id !== userId)) continue;
      leaveCall(client.cid, (roomId) => rooms.has(roomId));
      client.groups.delete(groupId);
      send(client, 'group-removed', { groupId });
    }
  }

  function removeMember(groupId, userId) {
    db.run('DELETE FROM members WHERE group_id = ? AND user_id = ?', groupId, userId);
    detach(groupId, userId);
    broadcast(groupId, 'member-left', { groupId, userId });
  }

  function groupColor(value) {
    const color = Number(value ?? 0);
    return Number.isInteger(color) && color >= 0 && color < COLORS ? color : fail(400, 'Cor inválida.');
  }

  function iceServers(user) {
    const servers = [];
    if (config.stunUrls.length) servers.push({ urls: config.stunUrls });
    if (config.turnUrls.length && config.turnSecret) {
      // Credencial temporária, no formato "use-auth-secret" do coturn.
      const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${user.id}`;
      const credential = createHmac('sha1', config.turnSecret).update(username).digest('base64');
      servers.push({ urls: config.turnUrls, username, credential });
    }
    return servers;
  }

  // ---------- rotas ----------

  async function register({ body, ip, viaTunnel }) {
    limit(`cadastro:${ip}`, ip === SHARED_IP ? 40 : 10, 60 * 60_000);
    // Pela internet, só cria conta quem recebeu um convite.
    if (viaTunnel && !db.get('SELECT 1 FROM groups WHERE invite = ?', String(body.invite ?? ''))) {
      fail(403, 'Para criar conta aqui, abra o link de convite que você recebeu.');
    }
    const name = text(body.name, 'Nome', 2, 24);
    if (!/^[\p{L}\p{N}_.-]+$/u.test(name)) fail(400, 'Nome: use só letras, números, ponto, hífen e _.');
    if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 200) {
      fail(400, 'Senha: use pelo menos 8 caracteres.');
    }
    const hash = await hashPassword(body.password);
    if (db.get('SELECT 1 FROM users WHERE name = ?', name)) fail(409, 'Esse nome já está em uso.');
    const { lastInsertRowid } = db.run(
      'INSERT INTO users (name, password, created_at) VALUES (?, ?, ?)', name, hash, Date.now(),
    );
    return { id: Number(lastInsertRowid), name };
  }

  async function login({ body, ip }) {
    limit(`login:${ip}`, ip === SHARED_IP ? 80 : 20, 10 * 60_000);
    const name = String(body.name ?? '').trim();
    limit(`conta:${name.toLowerCase().slice(0, 24)}`, 60, 10 * 60_000);
    const row = db.get('SELECT * FROM users WHERE name = ?', name);
    const ok = await checkPassword(String(body.password ?? ''), row?.password ?? DUMMY_HASH);
    if (!row || !ok) fail(401, 'Nome ou senha incorretos.');
    return { id: row.id, name: row.name };
  }

  const routes = {
    'GET /api/me': ({ user }) => ({ user, groups: listGroups(user) }),

    'POST /api/groups': ({ user, body }) => {
      const name = text(body.name, 'Nome do servidor', 2, 40);
      const color = groupColor(body.color);
      const id = db.transaction(() => {
        const groupId = Number(db.run(
          'INSERT INTO groups (name, owner_id, invite, color) VALUES (?, ?, ?, ?)',
          name, user.id, newInvite(), color,
        ).lastInsertRowid);
        db.run('INSERT INTO rooms (group_id, name, kind) VALUES (?, ?, ?), (?, ?, ?)',
          groupId, 'geral', 'text', groupId, 'Lobby', 'voice');
        return groupId;
      });
      addMember(id, user);
      return { id, name, color };
    },

    'POST /api/groups/:id/settings': ({ user, id, body }) => {
      ownedGroup(user, id);
      const name = text(body.name, 'Nome do servidor', 2, 40);
      const color = groupColor(body.color);
      db.run('UPDATE groups SET name = ?, color = ? WHERE id = ?', name, color, id);
      broadcast(id, 'group-updated', { groupId: id, name, color });
      return {};
    },

    'POST /api/groups/:id/invite': ({ user, id }) => {
      ownedGroup(user, id);
      const invite = newInvite();
      db.run('UPDATE groups SET invite = ? WHERE id = ?', invite, id);
      broadcast(id, 'group-updated', { groupId: id, invite });
      return { invite };
    },

    'POST /api/groups/:id/kick': ({ user, id, body }) => {
      ownedGroup(user, id);
      const userId = Number(body.userId);
      if (userId === user.id) fail(400, 'O dono não pode remover a si mesmo.');
      if (!db.get('SELECT 1 FROM members WHERE group_id = ? AND user_id = ?', id, userId)) {
        fail(404, 'Essa pessoa não está no servidor.');
      }
      removeMember(id, userId);
      return {};
    },

    'DELETE /api/groups/:id': ({ user, id }) => {
      ownedGroup(user, id);
      detach(id);
      db.run('DELETE FROM groups WHERE id = ?', id);
      return {};
    },
    'POST /api/join': ({ user, body }) => {
      limit(`convite:${user.id}`, 30, 10 * 60_000);
      const group = db.get('SELECT id, name, color FROM groups WHERE invite = ?', String(body.code ?? '').trim())
        ?? fail(404, 'Esse convite não existe. Confira o código.');
      addMember(group.id, user);
      return group;
    },

    'GET /api/groups/:id': ({ user, id }) => {
      const group = memberGroup(user, id);
      const rooms = db.all('SELECT id, name, kind FROM rooms WHERE group_id = ? ORDER BY id', id);
      const members = db.all(
        `SELECT u.id, u.name FROM members m JOIN users u ON u.id = m.user_id
         WHERE m.group_id = ? ORDER BY u.name COLLATE NOCASE`, id,
      );
      return {
        id: group.id,
        name: group.name,
        color: group.color,
        ownerId: group.owner_id,
        invite: group.invite,
        rooms: rooms.map((room) => ({ ...room, participants: participants(room.id) })),
        members: members.map((member) => ({ ...member, online: isOnline(member.id) })),
      };
    },

    'POST /api/groups/:id/leave': ({ user, id }) => {
      const group = memberGroup(user, id);
      if (group.owner_id === user.id) fail(400, 'O dono não pode sair. Se quiser encerrar, apague o servidor.');
      removeMember(id, user.id);
      return {};
    },

    'POST /api/groups/:id/rooms': ({ user, id, body }) => {
      memberGroup(user, id);
      const name = text(body.name, 'Nome do canal', 1, 30);
      const kind = body.kind === 'voice' ? 'voice' : 'text';
      const { total } = db.get('SELECT COUNT(*) AS total FROM rooms WHERE group_id = ?', id);
      if (total >= 50) fail(400, 'Este servidor já tem 50 canais, o máximo permitido.');
      const { lastInsertRowid } = db.run('INSERT INTO rooms (group_id, name, kind) VALUES (?, ?, ?)', id, name, kind);
      const room = { id: Number(lastInsertRowid), name, kind, participants: [] };
      broadcast(id, 'room-added', { groupId: id, room });
      return room;
    },

    'DELETE /api/rooms/:id': ({ user, id }) => {
      const room = memberRoom(user, id);
      if (room.owner_id !== user.id) fail(403, 'Só o dono do servidor pode apagar canais.');
      const { total } = db.get('SELECT COUNT(*) AS total FROM rooms WHERE group_id = ?', room.group_id);
      if (total === 1) fail(400, 'O servidor precisa ter pelo menos um canal.');
      calls.delete(id);
      db.run('DELETE FROM rooms WHERE id = ?', id);
      broadcast(room.group_id, 'room-removed', { groupId: room.group_id, roomId: id });
      return {};
    },

    'GET /api/rooms/:id/messages': ({ user, id, query }) => {
      memberRoom(user, id);
      const before = Number(query.get('before')) || Number.MAX_SAFE_INTEGER;
      const rows = db.all(
        `SELECT m.id, m.room_id AS roomId, m.user_id AS userId, u.name, m.text, m.created_at AS at
         FROM messages m JOIN users u ON u.id = m.user_id
         WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`, id, before, PAGE_SIZE + 1,
      );
      return { more: rows.length > PAGE_SIZE, messages: rows.slice(0, PAGE_SIZE).reverse() };
    },

    'POST /api/rooms/:id/messages': ({ user, id, body }) => {
      limit(`mensagem:${user.id}`, 15, 10_000);
      const room = memberRoom(user, id);
      const content = text(body.text, 'Mensagem', 1, 4000);
      const at = Date.now();
      const { lastInsertRowid } = db.run(
        'INSERT INTO messages (room_id, user_id, text, created_at) VALUES (?, ?, ?, ?)',
        id, user.id, content, at,
      );
      const message = {
        id: Number(lastInsertRowid), roomId: id, userId: user.id, name: user.name, text: content, at,
      };
      broadcast(room.group_id, 'message', { ...message, groupId: room.group_id });
      return message;
    },

    'POST /api/rooms/:id/typing': ({ user, id }) => {
      const room = memberRoom(user, id);
      broadcast(room.group_id, 'typing', { roomId: id, userId: user.id, name: user.name });
      return {};
    },

    'DELETE /api/messages/:id': ({ user, id }) => {
      const message = db.get('SELECT * FROM messages WHERE id = ?', id) ?? fail(404, 'Mensagem não encontrada.');
      const room = memberRoom(user, message.room_id);
      if (message.user_id !== user.id && room.owner_id !== user.id) {
        fail(403, 'Você só pode apagar as suas mensagens.');
      }
      db.run('DELETE FROM messages WHERE id = ?', id);
      broadcast(room.group_id, 'message-removed', { roomId: room.id, id });
      return {};
    },

    'POST /api/call': ({ user, body }) => {
      const client = clients.get(body.cid);
      if (!client || client.user.id !== user.id) fail(409, 'A conexão caiu. Tente de novo em instantes.');

      if (body.op === 'leave') {
        leaveCall(client.cid);
        return {};
      }

      const room = memberRoom(user, Number(body.roomId));
      if (room.kind !== 'voice') fail(400, 'Este canal é só de texto.');
      const call = calls.get(room.id);

      if (body.op === 'join') {
        if (call && !call.has(client.cid) && call.size >= config.maxCall) {
          fail(409, `Este canal está cheio (máximo de ${config.maxCall} pessoas).`);
        }
        leaveCall(client.cid);
        const current = calls.get(room.id) ?? new Map();
        calls.set(room.id, current);
        const peers = [...current.values()];
        current.set(client.cid, {
          cid: client.cid, userId: user.id, name: user.name, ...callState(body.state),
        });
        announceCall(room.group_id, room.id);
        return { peers, iceServers: iceServers(user) };
      }

      const self = call?.get(client.cid) ?? fail(409, 'Você não está neste canal de voz.');

      if (body.op === 'state') {
        Object.assign(self, callState(body.state));
        announceCall(room.group_id, room.id);
        return {};
      }

      if (body.op === 'signal') {
        // Só repassa entre participantes da mesma chamada.
        if (call.has(body.to)) send(clients.get(body.to), 'signal', { from: client.cid, data: body.data });
        return {};
      }
      fail(400, 'Operação desconhecida.');
    },
  };

  function callState(state = {}) {
    return {
      muted: Boolean(state.muted),
      screenId: typeof state.screenId === 'string' ? state.screenId.slice(0, 100) : null,
    };
  }

  // ---------- HTTP ----------

  async function readBody(req) {
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return {};
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) fail(413, 'Conteúdo grande demais.');
      chunks.push(chunk);
    }
    try {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw, { maxOutputLength: MAX_BODY });
      const body = JSON.parse(raw.toString('utf8'));
      return body && typeof body === 'object' ? body : {};
    } catch {
      return fail(400, 'JSON inválido.');
    }
  }

  function checkOrigin(req) {
    const { origin, host } = req.headers;
    if (!origin) return;
    let originHost = null;
    try { originHost = new URL(origin).host; } catch { /* "null" ou inválida */ }
    if (originHost !== host) fail(403, 'Origem não permitida.');
  }

  /** Versões compactadas, por conteúdo: links gratuitos podem passar só alguns KB por segundo. */
  const packed = new Map();

  async function serveStatic(req, path, res) {
    const file = normalize(join(PUBLIC, path === '/' ? 'index.html' : path));
    if (!file.startsWith(PUBLIC + sep) || !TYPES[extname(file)]) fail(404, 'Página não encontrada.');
    const content = await readFile(file).catch(() => fail(404, 'Página não encontrada.'));
    const hash = createHash('sha256').update(content).digest('base64url').slice(0, 22);
    const small = !/\.(png|webp)$/.test(file) && accepts(req, 'br');
    const etag = `"${hash}${small ? '-br' : ''}"`;
    const headers = { 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Accept-Encoding' };
    if (req.headers['if-none-match']?.replace(/^W\//, '') === etag) {
      res.writeHead(304, headers);
      return void res.end();
    }
    if (small && !packed.has(hash)) packed.set(hash, await compress(content));
    if (small) headers['Content-Encoding'] = 'br';
    res.writeHead(200, { ...headers, 'Content-Type': TYPES[extname(file)] });
    res.end(small ? packed.get(hash) : content);
  }

  async function handle(req, res, fromInternet) {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    const url = new URL(req.url, 'http://interno');
    const path = decodeURIComponent(url.pathname);

    if (req.method === 'GET' && path === '/saude') return void res.end('ok');
    if (!path.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') fail(405, 'Método não permitido.');
      return serveStatic(req, path, res);
    }

    const forwarded = config.trustProxy ? req.headers : {};
    const viaCloudflare = !fromInternet && config.tunnel && LOOPBACK.has(req.socket.remoteAddress) && Boolean(req.headers['cf-connecting-ip']);
    const viaTunnel = fromInternet || viaCloudflare;
    const ip = fromInternet ? SHARED_IP : viaCloudflare ? req.headers['cf-connecting-ip'] : forwarded['x-forwarded-for']?.split(',').at(-1).trim() ?? req.socket.remoteAddress;
    const secure = viaTunnel || forwarded['x-forwarded-proto'] === 'https';
    const reply = (data) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      let content = Buffer.from(JSON.stringify(data));
      if (content.length > MIN_COMPRESS && accepts(req, 'gzip')) {
        content = gzipSync(content);
        res.setHeader('Content-Encoding', 'gzip');
      }
      res.end(content);
    };

    if (req.method !== 'GET') checkOrigin(req);
    const body = req.method === 'POST' ? await readBody(req) : {};

    if (req.method === 'POST' && (path === '/api/register' || path === '/api/login')) {
      const user = await (path === '/api/register' ? register : login)({ body, ip, viaTunnel });
      res.setHeader('Set-Cookie', sessionCookie(createSession(db, user.id), secure));
      return reply({ user, groups: listGroups(user) });
    }

    const token = readToken(req);
    const user = findUser(db, token) ?? fail(401, 'Entre na sua conta para continuar.');

    if (req.method === 'POST' && path === '/api/connect') return reply(openClient(user, token));
    if (req.method === 'GET' && path === '/api/events') return waitEvents(res, user, url.searchParams, reply);
    if (req.method === 'POST' && path === '/api/disconnect') {
      const client = clients.get(body.cid);
      if (client?.user.id === user.id) dropClient(client);
      return reply({});
    }
    if (req.method === 'POST' && path === '/api/logout') {
      endSession(db, token);
      for (const client of [...clients.values()]) if (client.token === token) dropClient(client);
      res.setHeader('Set-Cookie', sessionCookie('', secure));
      return reply({});
    }

    const id = Number(path.match(/\/(\d+)(?=\/|$)/)?.[1]);
    const route = routes[`${req.method} ${path.replace(/\/\d+(?=\/|$)/, '/:id')}`]
      ?? fail(404, 'Rota não encontrada.');
    reply(await route({ user, body, id, query: url.searchParams }));
  }

  const listener = (fromInternet) => (req, res) => {
    handle(req, res, fromInternet).catch((err) => {
      const known = err instanceof HttpError || err instanceof URIError;
      if (!known) console.error(err);
      if (res.headersSent) return void res.end();
      res.writeHead(err.status ?? (known ? 400 : 500), { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err instanceof HttpError ? err.message : 'Algo deu errado no servidor.' }));
    });
  };
  const server = createServer(listener(false));
  // Porta à parte para o link reserva: tudo que chega nela conta como visita da internet.
  const internetServer = createServer(listener(true));

  server.on('close', () => {
    clearInterval(cleanup);
    db.close();
  });

  return {
    server,
    internetServer,
    close() {
      for (const client of clients.values()) clearTimeout(client.timer);
      clients.clear();
      server.closeAllConnections();
      internetServer.close();
      internetServer.closeAllConnections();
      return new Promise((resolve) => { server.close(resolve); });
    },
  };
}
