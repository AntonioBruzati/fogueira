// Baixa o cloudflared que vai dentro do .exe. A versão é fixa e o arquivo só é aceito se o SHA-256 bater.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const VERSION = '2026.12.2';
const SHA256 = '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264';
const FOLDER = new URL('../vendor/', import.meta.url);
const exe = new URL('cloudflared.exe', FOLDER);
const license = new URL('LICENCA-cloudflared.txt', FOLDER);

const hash = (data) => createHash('sha256').update(data).digest('hex');
async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} respondeu ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

await mkdir(FOLDER, { recursive: true });
const current = await readFile(exe).catch(() => null);
if (!current || hash(current) !== SHA256) {
  const data = await download(`https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/cloudflared-windows-amd64.exe`);
  if (hash(data) !== SHA256) throw new Error('O cloudflared baixado não confere com o esperado. Nada foi gravado.');
  await writeFile(exe, data);
}
if (!await readFile(license).catch(() => null)) {
  await writeFile(license, await download(`https://raw.githubusercontent.com/cloudflare/cloudflared/${VERSION}/LICENSE`));
}
console.log(`cloudflared ${VERSION} conferido em ${fileURLToPath(exe)}`);
