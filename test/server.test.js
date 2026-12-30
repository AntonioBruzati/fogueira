import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createApp } from '../server/app.js';

let app;
let base;

before(async () => {
  app = createApp({ maxCall: 2, tunnel: true, trustProxy: true, graceMs: 300, turnUrls: ['turn:exemplo.test'], turnSecret: 'segredo-de-teste' });
  await new Promise((resolve) => { app.server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

let people = 0;
class Person {
  // Cada pessoa vem de um endereço, para não esbarrar no limite de cadastros por IP.
  constructor(name) { this.name = name; this.ip = `192.0.2.${++people}`; this.events = []; this.waiting = []; }

  async call(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { cookie: this.cookie ?? '', 'x-forwarded-for': this.ip, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body && JSON.stringify(body),
    });
    const cookie = res.headers.get('set-cookie');
    if (cookie) { this.rawCookie = cookie; this.cookie = cookie.split(';')[0]; }
    return { status: res.status, data: await res.json() };
  }

  async ok(...args) {
    const { status, data } = await this.call(...args);
    assert.equal(status, 200, JSON.stringify(data));
    return data;
  }

  async signUp() {
    this.id = (await this.ok('POST', '/api/register', { name: this.name, password: 'senha-de-teste' })).user.id;
    return this;
  }

  async listen() {
    this.cid = (await this.ok('POST', '/api/connect', {})).cid;
    this.abort = new AbortController();
    (async () => {
      for (let after = 0; ;) {
        const res = await fetch(`${base}/api/events?cid=${this.cid}&after=${after}`, {
          headers: { cookie: this.cookie }, signal: this.abort.signal,
        });
        if (!res.ok) return;
        for (const event of (await res.json()).events) {
          assert.equal(event.id, after + 1); // nada perdido nem repetido
          after = event.id;
          this.events.push(event);
        }
        this.waiting.forEach((check) => check());
      }
    })().catch(() => {});
    return this;
  }
  event(type, accept = () => true) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`evento ${type} não chegou`)), 3000);
      const check = () => {
        const found = this.events.find((event) => event.type === type && accept(event.data));
        if (!found) return;
        clearTimeout(timer);
        this.waiting = this.waiting.filter((item) => item !== check);
        resolve(found.data);
      };
      this.waiting.push(check);
      check();
    });
  }
}

test('cadastro, login e sessão', async () => {
  const ana = await new Person('ana').signUp();
  assert.match(ana.rawCookie, /HttpOnly; SameSite=Lax/);
  assert.equal((await ana.ok('GET', '/api/me')).user.name, 'ana');

  const other = new Person('ANA');
  assert.equal((await other.call('POST', '/api/register', { name: 'ANA', password: 'senha-de-teste' })).status, 409);
  assert.equal((await other.call('POST', '/api/login', { name: 'ana', password: 'errada-errada' })).status, 401);
  assert.equal((await other.call('POST', '/api/login', { name: 'ninguem', password: 'errada-errada' })).status, 401);
  assert.equal((await other.call('GET', '/api/me')).status, 401);

  const old = ana.cookie;
  await ana.ok('POST', '/api/logout', {});
  ana.cookie = old;
  assert.equal((await ana.call('GET', '/api/me')).status, 401);
});

test('grupo, convite, mensagens e permissões', async () => {
  const bia = await new Person('bia').signUp();
  const caio = await new Person('caio').signUp();
  const { id } = await bia.ok('POST', '/api/groups', { name: 'Turma' });
  const group = await bia.ok('GET', `/api/groups/${id}`);
  const room = group.rooms[0];

  // Quem não é do grupo não vê nada.
  assert.equal((await caio.call('GET', `/api/groups/${id}`)).status, 404);
  assert.equal((await caio.call('GET', `/api/rooms/${room.id}/messages`)).status, 404);
  assert.equal((await caio.call('POST', `/api/rooms/${room.id}/messages`, { text: 'oi' })).status, 404);

  await caio.listen();
  await caio.ok('POST', '/api/join', { code: group.invite });
  const sent = await bia.ok('POST', `/api/rooms/${room.id}/messages`, { text: '<b>oi</b>' });
  assert.equal((await caio.event('message')).text, '<b>oi</b>');

  assert.equal((await caio.call('DELETE', `/api/messages/${sent.id}`)).status, 403);
  assert.equal((await caio.call('DELETE', `/api/rooms/${room.id}`)).status, 403);
  await bia.ok('DELETE', `/api/messages/${sent.id}`);
  assert.equal((await caio.event('message-removed')).id, sent.id);

  await caio.ok('POST', `/api/groups/${id}/leave`, {});
  assert.equal((await caio.call('GET', `/api/groups/${id}`)).status, 404);
  caio.abort.abort();
});

test('histórico vem em páginas', async () => {
  const eva = await new Person('eva').signUp();
  const { id } = await eva.ok('POST', '/api/groups', { name: 'Longo' });
  const [room] = (await eva.ok('GET', `/api/groups/${id}`)).rooms;
  const statuses = [];
  for (let i = 0; i < 16; i++) {
    statuses.push((await eva.call('POST', `/api/rooms/${room.id}/messages`, { text: `m${i}` })).status);
  }
  assert.equal(statuses.at(-1), 429); // limite contra inundação
  const all = (await eva.ok('GET', `/api/rooms/${room.id}/messages`)).messages;
  assert.equal(all.length, 15);
  const before3 = (await eva.ok('GET', `/api/rooms/${room.id}/messages?before=${all[3].id}`)).messages;
  assert.deepEqual(before3.map((message) => message.text), ['m0', 'm1', 'm2']);
});

test('roda de voz: sinais, lotação e saída ao cair', async () => {
  const people = [];
  for (const name of ['duda', 'enzo', 'fabi']) people.push(await new Person(name).signUp());
  const [duda, enzo, fabi] = people;
  const { id } = await duda.ok('POST', '/api/groups', { name: 'Voz' });
  const { invite, rooms: [textRoom, room] } = await duda.ok('GET', `/api/groups/${id}`);
  for (const person of [enzo, fabi]) await person.ok('POST', '/api/join', { code: invite });
  for (const person of people) await person.listen();
  const op = (person, body) => person.call('POST', '/api/call', { cid: person.cid, roomId: room.id, ...body });

  assert.deepEqual([textRoom.kind, room.kind], ['text', 'voice']);
  assert.equal((await op(duda, { op: 'join', roomId: textRoom.id })).status, 400);
  const first = await op(duda, { op: 'join' });
  assert.deepEqual(first.data.peers, []);
  assert.ok(first.data.iceServers[0].credential);
  assert.equal((await op(enzo, { op: 'join' })).data.peers[0].cid, duda.cid);
  assert.equal((await op(fabi, { op: 'join' })).status, 409);

  await op(enzo, { op: 'signal', to: duda.cid, data: { watch: true } });
  assert.deepEqual(await duda.event('signal'), { from: enzo.cid, data: { watch: true } });
  // Fora da roda não envia sinal nem usa a conexão de outra pessoa.
  assert.equal((await op(fabi, { op: 'signal', to: duda.cid, data: {} })).status, 409);
  assert.equal((await op(fabi, { op: 'leave', cid: duda.cid })).status, 409);

  await op(duda, { op: 'state', state: { muted: true, screenId: 'tela-1' } });
  await enzo.event('call', (data) => data.participants.some((p) => p.screenId === 'tela-1' && p.muted));

  duda.abort.abort();
  await enzo.event('call', (data) => data.participants.length === 1 && data.participants[0].cid === enzo.cid);
  for (const person of [enzo, fabi]) person.abort.abort();
});

test('o dono configura, remove pessoas e apaga o servidor', async () => {
  const hugo = await new Person('hugo').signUp();
  const iris = await new Person('iris').signUp();
  const { id } = await hugo.ok('POST', '/api/groups', { name: 'Antigo', color: 2 });
  const { invite, rooms } = await hugo.ok('GET', `/api/groups/${id}`);
  await iris.ok('POST', '/api/join', { code: invite });
  await iris.listen();

  for (const [method, path, body] of [
    ['POST', `/api/groups/${id}/settings`, { name: 'Meu', color: 1 }],
    ['POST', `/api/groups/${id}/invite`, {}],
    ['POST', `/api/groups/${id}/kick`, { userId: hugo.id }],
    ['DELETE', `/api/groups/${id}`],
  ]) assert.equal((await iris.call(method, path, body)).status, 403, path);

  await hugo.ok('POST', `/api/groups/${id}/settings`, { name: 'Novo', color: 4 });
  assert.equal((await iris.event('group-updated')).name, 'Novo');
  assert.equal((await hugo.call('POST', `/api/groups/${id}/settings`, { name: 'Novo', color: 99 })).status, 400);

  await iris.ok('POST', '/api/call', { cid: iris.cid, roomId: rooms[1].id, op: 'join' });
  const fresh = await hugo.ok('POST', `/api/groups/${id}/invite`, {});
  await hugo.ok('POST', `/api/groups/${id}/kick`, { userId: iris.id });
  await iris.event('group-removed');
  assert.equal((await iris.call('GET', `/api/groups/${id}`)).status, 404);
  assert.deepEqual((await hugo.ok('GET', `/api/groups/${id}`)).rooms[1].participants, []);
  assert.equal((await iris.call('POST', '/api/join', { code: invite })).status, 404); // convite antigo
  await iris.ok('POST', '/api/join', { code: fresh.invite });

  await hugo.ok('DELETE', `/api/groups/${id}`);
  assert.deepEqual((await iris.ok('GET', '/api/me')).groups, []);
  iris.abort.abort();
});

test('eventos guardados durante uma queda curta chegam na volta', async () => {
  const joca = await new Person('joca').signUp();
  const { id } = await joca.ok('POST', '/api/groups', { name: 'Queda' });
  const { rooms: [room] } = await joca.ok('GET', `/api/groups/${id}`);
  const { cid } = await joca.ok('POST', '/api/connect', {});
  await joca.ok('POST', `/api/rooms/${room.id}/messages`, { text: 'enquanto caiu' });
  const first = await joca.ok('GET', `/api/events?cid=${cid}&after=0`);
  const again = await joca.ok('GET', `/api/events?cid=${cid}&after=0`); // a resposta se perdeu
  assert.deepEqual(again, first);
  assert.ok(first.events.some((event) => event.data.text === 'enquanto caiu'));
  await joca.ok('POST', '/api/disconnect', { cid });
  assert.equal((await joca.call('GET', `/api/events?cid=${cid}&after=0`)).status, 410);
});

test('pela internet, cadastro só com convite', async () => {
  const internet = { 'cf-connecting-ip': '203.0.113.7' };
  const kaua = await new Person('kaua').signUp();
  const { id } = await kaua.ok('POST', '/api/groups', { name: 'Aberto' });
  const { invite } = await kaua.ok('GET', `/api/groups/${id}`);
  const lara = new Person('lara');
  const body = { name: 'lara', password: 'senha-de-teste' };
  assert.equal((await lara.call('POST', '/api/register', body, internet)).status, 403);
  assert.equal((await lara.call('POST', '/api/register', { ...body, invite: 'errado' }, internet)).status, 403);
  assert.equal((await lara.call('POST', '/api/register', { ...body, invite }, internet)).status, 200);
  assert.match(lara.rawCookie, /; Secure/);
});

test('pela porta do link reserva, toda visita conta como internet', async () => {
  await new Promise((resolve) => { app.internetServer.listen(0, '127.0.0.1', resolve); });
  const reserve = `http://127.0.0.1:${app.internetServer.address().port}`;
  const noah = await new Person('noah').signUp();
  const { id } = await noah.ok('POST', '/api/groups', { name: 'Reserva' });
  const { invite } = await noah.ok('GET', `/api/groups/${id}`);
  const register = (body, headers = {}) => fetch(`${reserve}/api/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ name: 'olga', password: 'senha-de-teste', ...body }),
  });
  assert.equal((await register({})).status, 403);
  assert.equal((await register({}, { 'cf-connecting-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1' })).status, 403);
  const accepted = await register({ invite });
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.get('set-cookie'), /; Secure/);
});

test('envia compactado, aceita compactado e não repete o que não mudou', async () => {
  const page = await fetch(`${base}/app.js`, { headers: { 'accept-encoding': 'br' } });
  assert.equal(page.headers.get('content-encoding'), 'br');
  assert.match(await page.text(), /async function api/);
  const etag = page.headers.get('etag');
  const again = await fetch(`${base}/app.js`, { headers: { 'accept-encoding': 'br', 'if-none-match': etag } });
  assert.equal(again.status, 304);
  const plain = await fetch(`${base}/app.js`, { headers: { 'accept-encoding': 'identity' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  const login = (body) => fetch(`${base}/api/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body,
  });
  assert.equal((await login(gzipSync(JSON.stringify({ name: 'pia', password: 'senha-de-teste' })))).status, 200);
  assert.equal((await login(gzipSync(JSON.stringify({ name: 'x'.repeat(5_000_000) })))).status, 400);
  assert.equal((await login('não é gzip')).status, 400);
});

test('recusa outra origem e caminhos fora da pasta pública', async () => {
  const gui = new Person('gui');
  const body = { name: 'gui', password: 'senha-de-teste' };
  assert.equal((await gui.call('POST', '/api/register', body, { origin: 'https://outro.test' })).status, 403);
  assert.equal((await gui.call('GET', '/..%2fserver%2fapp.js')).status, 404);
  assert.equal((await gui.call('GET', '/%zz')).status, 400);
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
});
