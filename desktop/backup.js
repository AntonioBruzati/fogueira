import { spawn } from 'node:child_process';
import { join } from 'node:path';

const SSH = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
const OPEN_MS = 20_000;
const CHECK_MS = 60_000;
const MAX_FAILURES = 3;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Lê uma linha da saída do localhost.run e devolve o endereço, se for o aviso de registro. */
export function readAddress(line) {
  let event;
  try { event = JSON.parse(line); } catch { return null; }
  const address = event?.type === 'run.localhost.tunnel.registered' ? event.data?.address : null;
  return /^[a-z0-9.-]+\.lhr\.(life|rocks|pro)$/.test(address ?? '') ? `https://${address}` : null;
}

const answers = (url) => fetch(`${url}/saude`, { signal: AbortSignal.timeout(8000) })
  .then(async (res) => await res.text() === 'ok', () => false);

/**
 * Link reserva pelo localhost.run, usando o ssh que já vem no Windows. Não usa conta, chave nem
 * configuração da pessoa. O endereço pode mudar com o link aberto; `onAddress` avisa.
 */
export async function openBackup({ port, knownHosts, onAddress, onClosed }) {
  const child = spawn(SSH, [
    '-F', 'NUL', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'PubkeyAuthentication=no',
    // Guarda a identidade do serviço no primeiro uso e recusa a conexão se ela mudar.
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile="${knownHosts.replaceAll('\\', '/')}"`,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=20',
    '-R', `80:127.0.0.1:${port}`,
    'nokey@localhost.run', '--', '--output', 'json',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

  let closed = false;
  let ready = false;
  let url = null;
  let log = '';
  let pending = '';
  let timer = null;
  const close = () => { closed = true; clearInterval(timer); child.kill(); };
  child.on('error', (err) => { closed = true; log += err.message; });
  child.on('exit', () => {
    const unexpected = !closed;
    closed = true;
    clearInterval(timer);
    if (ready && unexpected) onClosed();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { if (!ready) log += chunk; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const address = readAddress(line);
      if (!address || address === url) continue;
      url = address;
      if (ready && !closed) onAddress(url);
    }
  });

  const deadline = Date.now() + OPEN_MS;
  while (!closed && Date.now() < deadline) {
    await wait(300);
    const candidate = url;
    if (!candidate || !await answers(candidate) || closed || candidate !== url) continue;
    ready = true;
    log = '';
    // Se o endereço parar de responder sem aviso, encerra para o programa abrir outro.
    let failures = 0;
    timer = setInterval(async () => {
      failures = await answers(url) ? 0 : failures + 1;
      if (failures >= MAX_FAILURES) child.kill();
    }, CHECK_MS);
    return { url, backup: true, close };
  }
  console.error('localhost.run não abriu:', log.slice(-1000));
  close();
  return null;
}
