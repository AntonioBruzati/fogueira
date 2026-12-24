import { createServer, request } from 'node:http';
import { networkInterfaces } from 'node:os';

const TUNNEL_PORT = 47631;

/** Abre na primeira porta livre a partir de `first`. */
export async function listen(server, first, host) {
  for (let port = first; port < first + 20; port++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host || undefined, () => {
          server.off('error', reject);
          resolve();
        });
      });
      return port;
    } catch (err) {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
    }
  }
  throw new Error('Não achei uma porta livre neste PC. Feche outros servidores e tente de novo.');
}

/** Endereços IPv4 deste PC, com a rede de casa antes de adaptadores virtuais e VPNs. */
export function localAddresses() {
  const rank = ({ name, address }) => {
    if (/virtual|vethernet|vmware|vbox|wsl|docker|loopback/i.test(name)) return 3;
    if (address.startsWith('192.168.')) return 0;
    return /^(10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) ? 1 : 2;
  };
  return Object.entries(networkInterfaces())
    .flatMap(([name, list]) => list.map((item) => ({ name, ...item })))
    .filter((item) => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))
    .sort((a, b) => rank(a) - rank(b))
    .map((item) => item.address);
}

/** Aceita um link de convite inteiro, "192.168.0.10", "192.168.0.10:3000" ou "meusite.com". */
export function parseAddress(input) {
  const raw = input.trim();
  const hasProtocol = /^https?:\/\//i.test(raw);
  const local = /^(\d{1,3}(\.\d{1,3}){3}|localhost)(?=[:/?]|$)/i.test(raw);
  let url;
  try {
    url = new URL(hasProtocol ? raw : `${local ? 'http' : 'https'}://${raw}`);
  } catch {
    throw new Error('Esse endereço não parece válido. Cole o link de convite que você recebeu.');
  }
  if (!hasProtocol && local && !url.port) url.port = '3000';
  return { base: url.origin, invite: url.searchParams.get('convite') };
}

/** Repassa http://localhost:porta para o servidor do amigo, sem guardar nada. */
export async function startTunnel(base) {
  const target = new URL(base);
  const server = createServer((req, res) => {
    const headers = { ...req.headers, host: target.host };
    // O servidor compara a origem com o próprio endereço; só a origem do túnel é traduzida.
    if (headers.origin === `http://${req.headers.host}`) headers.origin = target.origin;
    const upstream = request({
      hostname: target.hostname, port: target.port || 80, method: req.method, path: req.url, headers,
    }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
      answer.on('error', () => res.destroy());
    });
    upstream.on('error', () => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'O servidor do seu amigo não respondeu. Ele pode ter desligado.' }));
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  const port = await listen(server, TUNNEL_PORT, '127.0.0.1');
  return {
    url: `http://localhost:${port}`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
