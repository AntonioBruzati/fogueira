import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { listen, parseAddress, startTunnel } from '../desktop/network.js';
import { readAddress } from '../desktop/backup.js';

test('entende links de convite e endereços digitados à mão', () => {
  assert.deepEqual(parseAddress(' http://192.168.0.5:3001/?convite=abc '), { base: 'http://192.168.0.5:3001', invite: 'abc' });
  assert.equal(parseAddress('192.168.0.5').base, 'http://192.168.0.5:3000');
  assert.equal(parseAddress('localhost:4000').base, 'http://localhost:4000');
  assert.equal(parseAddress('fogueira.exemplo.com').base, 'https://fogueira.exemplo.com');
  assert.throws(() => parseAddress('não é endereço'), /válido/);
});

test('o túnel leva cadastro e conexão ao servidor e barra outras origens', async () => {
  const app = createApp();
  const port = await listen(app.server, 39100, '127.0.0.1');
  const tunnel = await startTunnel(`http://127.0.0.1:${port}`);
  const register = (origin, name) => fetch(`${tunnel.url}/api/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin },
    body: JSON.stringify({ name, password: 'senha-de-teste' }),
  });
  try {
    assert.equal((await register('https://outro.test', 'lia')).status, 403);
    const res = await register(tunnel.url, 'lia');
    assert.equal(res.status, 200);
    const connect = await fetch(`${tunnel.url}/api/connect`, {
      method: 'POST', headers: { cookie: res.headers.get('set-cookie').split(';')[0], origin: tunnel.url },
    });
    assert.ok((await connect.json()).cid);
    await app.close();
    assert.equal((await fetch(`${tunnel.url}/saude`)).status, 502);
  } finally {
    await tunnel.close();
  }
});

test('lê o endereço do link reserva e ignora o resto', () => {
  const line = (type, address) => JSON.stringify({ type, data: { address, message: 'texto https://outro.test' } });
  assert.equal(readAddress(line('run.localhost.tunnel.registered', 'abc123.app.lhr.life')), 'https://abc123.app.lhr.life');
  assert.equal(readAddress(line('run.localhost.tunnel.notice', 'abc123.app.lhr.life')), null);
  assert.equal(readAddress(line('run.localhost.tunnel.registered', 'site-falso.test/?x=.lhr.life')), null);
  assert.equal(readAddress('Welcome to localhost.run!'), null);
});
