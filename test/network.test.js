import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { listen, parseAddress, startTunnel } from '../desktop/network.js';

test('entende links de convite e endereços digitados à mão', () => {
  assert.deepEqual(parseAddress(' http://192.168.0.5:3001/?convite=abc '), { base: 'http://192.168.0.5:3001', invite: 'abc' });
  assert.equal(parseAddress('192.168.0.5').base, 'http://192.168.0.5:3000');
  assert.equal(parseAddress('localhost:4000').base, 'http://localhost:4000');
  assert.equal(parseAddress('fogueira.exemplo.com').base, 'https://fogueira.exemplo.com');
  assert.throws(() => parseAddress('não é endereço'), /válido/);
});

test('o túnel leva cadastro e eventos ao servidor e barra outras origens', async () => {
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
    const events = await fetch(`${tunnel.url}/api/events`, { headers: { cookie: res.headers.get('set-cookie').split(';')[0] } });
    const { value } = await events.body.getReader().read();
    assert.match(new TextDecoder().decode(value), /event: hello/);
    await app.close();
    assert.equal((await fetch(`${tunnel.url}/saude`)).status, 502);
  } finally {
    await tunnel.close();
  }
});
