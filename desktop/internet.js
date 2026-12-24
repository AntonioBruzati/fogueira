import { spawn } from 'node:child_process';
import { Resolver } from 'node:dns/promises';

const ATTEMPT_MS = 30_000;
const DNS_BLOCKED_MS = 12_000;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Pergunta direto a servidores públicos. Se a pergunta passasse pelo Windows antes de o nome
 * existir, ele guardaria "não existe" por minutos e o link pareceria quebrado neste PC.
 */
async function nameExists(host) {
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  return resolver.resolve4(host).then((list) => list.length > 0, () => false);
}

/**
 * Abre um endereço HTTPS temporário que leva até o servidor deste PC.
 * O cloudflared é encerrado junto com o programa.
 */
export async function openInternet(options) {
  // Cada tentativa ganha um endereço novo, então a segunda não herda o problema da primeira.
  const opened = await attempt(options) ?? await attempt(options);
  if (!opened) {
    throw new Error('Não consegui abrir o acesso pela internet. Confira sua conexão e tente de novo em alguns minutos.');
  }
  return opened;
}

async function attempt({ exe, config, port, onClosed }) {
  // O arquivo vazio evita que um config.yml de outro uso do cloudflared interfira.
  const child = spawn(exe, ['tunnel', '--config', config, '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let closed = false;
  let ready = false;
  let log = '';
  const close = () => { closed = true; child.kill(); };
  child.on('error', () => { closed = true; });
  child.on('exit', () => {
    const unexpected = !closed;
    closed = true;
    if (ready && unexpected) onClosed();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { if (!ready) log += chunk; });

  const deadline = Date.now() + ATTEMPT_MS;
  let registeredAt = 0;
  while (!closed && Date.now() < deadline) {
    await wait(500);
    const url = log.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/)?.[0];
    if (!url || !log.includes('Registered tunnel connection')) continue;
    registeredAt ||= Date.now();
    // Algumas redes bloqueiam DNS de fora; depois de um tempo, segue sem essa confirmação.
    const exists = await nameExists(new URL(url).hostname);
    if (!exists && Date.now() - registeredAt < DNS_BLOCKED_MS) continue;
    const answer = await fetch(`${url}/saude`, { signal: AbortSignal.timeout(5000) })
      .then((res) => res.text()).catch(() => null);
    if (answer !== 'ok' || closed) continue;
    ready = true;
    log = '';
    return { url, close };
  }
  console.error('cloudflared não abriu:', log.slice(-2000));
  close();
  return null;
}
