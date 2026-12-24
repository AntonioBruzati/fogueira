import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';

let app;
let base;

before(async () => {
  app = createApp({ maxCall: 2, turnUrls: ['turn:exemplo.test'], turnSecret: 'segredo-de-teste' });
  await new Promise((resolve) => { app.server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

class Person {
  constructor(name) { this.name = name; this.events = []; this.waiting = []; }

  async call(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { cookie: this.cookie ?? '', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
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
    this.abort = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: { cookie: this.cookie }, signal: this.abort.signal });
    (async () => {
      let buffer = '';
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const parts = buffer.split('\n\n');
        buffer = parts.pop();
        for (const part of parts) {
          const match = part.match(/^event: (.+)\ndata: (.+)$/);
          if (match) this.events.push({ type: match[1], data: JSON.parse(match[2]) });
        }
        this.waiting.forEach((check) => check());
      }
    })().catch(() => {});
    this.cid = (await this.event('hello')).cid;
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
