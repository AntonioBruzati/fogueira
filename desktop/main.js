import {
  BrowserWindow, Menu, Tray, app, desktopCapturer, dialog, ipcMain, nativeImage, session, shell,
} from 'electron';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { openInternet } from './internet.js';
import { soundFor, windowProcesses } from './sound.js';
import { listen, localAddresses, parseAddress, startTunnel } from './network.js';

const file = (name) => fileURLToPath(new URL(name, import.meta.url));
const ICON = file('icon.png');
const STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const CLOUDFLARED = app.isPackaged
  ? join(process.resourcesPath, 'cloudflared.exe') : join(app.getAppPath(), 'vendor', 'cloudflared.exe');
const MAX_REOPENS = 5;
const FIRST_PORT = Number(process.env.FOGUEIRA_PORT) || 3000;

let win = null;
let tray = null;
let quitting = false;
/** Conexão atual: { hosting, publicUrl, others, port, internet, close } */
let connection = null;

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', showWindow);

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow(options = {}) {
  const { webPreferences, ...rest } = options;
  const created = new BrowserWindow({
    backgroundColor: '#0a0a0b', icon: ICON, show: false, autoHideMenuBar: true, ...rest,
    webPreferences: { sandbox: true, contextIsolation: true, ...webPreferences },
  });
  created.once('ready-to-show', () => created.show());
  // Links abrem no navegador da pessoa, nunca dentro do programa.
  created.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  return created;
}

function replaceWindow(next) {
  const old = win;
  win = next;
  old?.destroy();
}

// ---------- tela inicial ----------

async function openHome() {
  const home = createWindow({
    width: 900, height: 640, minWidth: 420, minHeight: 560, title: 'Fogueira',
    webPreferences: { preload: file('home-preload.cjs') },
  });
  home.webContents.on('will-navigate', (event) => event.preventDefault());
  replaceWindow(home);
  await connection?.close();
  connection = null;
  tray?.destroy();
  tray = null;
  await home.loadFile(file('home.html'));
}

async function host() {
  const server = createApp({ dbPath: join(app.getPath('userData'), 'servidor', 'fogueira.db'), stunUrls: STUN, tunnel: true });
  const port = await listen(server.server, FIRST_PORT, process.env.FOGUEIRA_HOST);
  const backupPort = await listen(server.internetServer, port + 1, '127.0.0.1');
  const [main = 'localhost', ...others] = localAddresses();
  connection = {
    hosting: true,
    publicUrl: `http://${main}:${port}`,
    others: others.map((address) => `http://${address}:${port}`),
    port,
    backupPort,
    internet: null,
    close() {
      this.internet?.close();
      return server.close();
    },
  };
  addTray();
  await openApp(`http://localhost:${port}/`, 'persist:meu-servidor');
}

/** Liga ou desliga o endereço público. Só vale para o servidor deste PC. */
async function setInternet(on) {
  const current = connection;
  if (!current?.hosting) throw new Error('Só quem hospeda pode abrir o acesso pela internet.');
  if (current.opening) throw new Error('O acesso já está sendo aberto. Espere alguns segundos.');
  if (!on) {
    current.internet?.close();
    current.internet = null;
    return;
  }
  if (current.internet) return;
  current.opening = true;
  try {
    const config = join(app.getPath('userData'), 'cloudflared-vazio.yml');
    await writeFile(config, '');
    const opened = await openInternet({
      exe: CLOUDFLARED, config, port: current.port,
      backupPort: current.backupPort,
      knownHosts: join(app.getPath('userData'), 'localhost-run.txt'),
      onAddress(url) {
        if (!current.internet) return;
        current.internet.url = url;
        if (connection === current) win?.webContents.send('changed');
      },
      onClosed() {
        const { backup } = current.internet ?? {};
        current.internet = null;
        if (connection !== current) return;
        win?.webContents.send('changed');
        if (backup) reopenInternet(current);
      },
    });
    // O servidor pode ter sido desligado enquanto o endereço abria.
    if (connection !== current) opened.close();
    else current.internet = opened;
  } finally {
    current.opening = false;
  }
}

/** O link reserva cai de tempos em tempos: abre outro sozinho, até MAX_REOPENS vezes por hora. */
async function reopenInternet(current) {
  const recent = (current.reopens ?? []).filter((time) => Date.now() - time < 60 * 60_000);
  if (recent.length >= MAX_REOPENS) return;
  current.reopens = [...recent, Date.now()];
  try {
    await setInternet(true);
  } catch (err) {
    console.error('O link não voltou:', err.message);
  }
  if (connection === current) win?.webContents.send('changed');
}

async function connect(input) {
  const { base, invite } = parseAddress(input);
  const answer = await fetch(`${base}/saude`, { signal: AbortSignal.timeout(15_000) })
    .then((res) => res.text()).catch(() => null);
  if (answer !== 'ok') {
    throw new Error('Não encontrei uma Fogueira nesse endereço. Confira se seu amigo está com o programa aberto e se o link é o mais recente. Links sem https só funcionam na mesma rede.');
  }
  // O Chromium só libera microfone e tela em HTTPS ou localhost. Para endereços http da rede local,
  // a página é servida por um túnel que existe apenas neste PC.
  const tunnel = base.startsWith('http:') ? await startTunnel(base) : null;
  connection = {
    hosting: false, publicUrl: base, others: [], close: async () => tunnel?.close(),
  };
  const query = invite ? `?convite=${encodeURIComponent(invite)}` : '';
  await openApp(`${tunnel?.url ?? base}/${query}`, `persist:${new URL(base).host}`);
}

// ---------- janela do aplicativo ----------

async function openApp(url, partition) {
  const { origin } = new URL(url);
  const appSession = session.fromPartition(partition);
  protect(appSession, origin);
  const main = createWindow({
    width: 1360, height: 820, minWidth: 380, minHeight: 560, title: 'Fogueira',
    webPreferences: { preload: file('app-preload.cjs'), session: appSession, backgroundThrottling: false },
  });
  main.webContents.on('will-navigate', (event, target) => {
    if (new URL(target).origin !== origin) event.preventDefault();
  });
  main.on('close', (event) => {
    if (quitting || !connection?.hosting) return;
    event.preventDefault();
    confirmClose(main);
  });
  replaceWindow(main);
  await main.loadURL(url);
}

function protect(target, origin) {
  const allowed = new Set(['display-capture', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection']);
  const sameOrigin = (url) => { try { return new URL(url).origin === origin; } catch { return false; } };
  target.setPermissionRequestHandler((contents, permission, callback, details) => {
    const microphoneOnly = permission === 'media' && !details.mediaTypes?.includes('video');
    callback(sameOrigin(details.requestingUrl) && (allowed.has(permission) || microphoneOnly));
  });
  target.setPermissionCheckHandler((contents, permission, requesting, details) => (
    sameOrigin(requesting) && (allowed.has(permission) || (permission === 'media' && details.mediaType !== 'video'))
  ));
  target.setDisplayMediaRequestHandler(async (request, callback) => {
    const choice = sameOrigin(request.securityOrigin) ? await pickScreen(request.audioRequested) : null;
    // Sem escolha, o pedido é recusado e a página trata como desistência.
    try { callback(choice ?? {}); } catch { /* o Electron lança erro ao recusar */ }
  });
}

async function confirmClose(main) {
  const { response } = await dialog.showMessageBox(main, {
    type: 'question', title: 'Fogueira', noLink: true, defaultId: 0, cancelId: 2,
    message: 'O servidor está rodando neste PC.',
    detail: 'Se você desligar, todo mundo que está conectado cai.',
    buttons: ['Deixar ligado em segundo plano', 'Desligar e sair', 'Cancelar'],
  });
  if (response === 0) main.hide();
  if (response === 1) app.quit();
}

function addTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('Fogueira: servidor ligado');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir a Fogueira', click: showWindow },
    { label: 'Desligar servidor e sair', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
}

// ---------- escolha da tela ----------

let picking = null;

async function pickScreen(audioRequested) {
  if (picking) return null;
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false,
  });
  const processes = windowProcesses(sources.map((source) => source.id)); // roda enquanto a pessoa escolhe
  const picker = createWindow({
    parent: win, modal: true, width: 820, height: 620, title: 'Escolher o que transmitir',
    webPreferences: { preload: file('home-preload.cjs') },
  });
  picker.webContents.on('will-navigate', (event) => event.preventDefault());
  const choice = await new Promise((resolve) => {
    picking = {
      picker,
      resolve,
      list: sources.filter((source) => !source.thumbnail.isEmpty()).map((source) => ({
        id: source.id, name: source.name, image: source.thumbnail.toDataURL(), screen: source.id.startsWith('screen:'),
      })),
    };
    picker.on('closed', () => resolve(null));
    picker.loadFile(file('picker.html'));
  });
  picking = null;
  if (!picker.isDestroyed()) picker.destroy();
  const video = sources.find((source) => source.id === choice?.id);
  if (!video) return null;
  const audio = audioRequested ? soundFor(video.id, choice.sound, await processes) : undefined;
  return audio ? { video, audio } : { video };
}

// ---------- mensagens das janelas ----------

/** Só as telas que vêm dentro do programa podem hospedar, conectar ou escolher uma tela. */
function handleLocal(channel, action) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!event.senderFrame?.url.startsWith('file:')) return { error: 'Não permitido.' };
    try {
      return { value: await action(event, ...args) };
    } catch (err) {
      return { error: err.message };
    }
  });
}
handleLocal('host', host);
handleLocal('connect', (event, address) => connect(String(address)));
handleLocal('sources', () => picking?.list ?? []);
handleLocal('pick', (event, choice) => { picking?.resolve(choice); });

ipcMain.handle('info', () => (connection
  ? {
    hosting: connection.hosting, others: connection.others, internet: Boolean(connection.internet),
    backup: Boolean(connection.internet?.backup), opening: Boolean(connection.opening),
    publicUrl: connection.internet?.url ?? connection.publicUrl,
  }
  : null));
ipcMain.handle('internet', async (event, on) => {
  if (event.sender !== win?.webContents) return { error: 'Não permitido.' };
  try {
    await setInternet(Boolean(on));
    return {};
  } catch (err) {
    return { error: err.message };
  }
});
ipcMain.handle('home', async (event) => {
  if (event.sender !== win?.webContents) return;
  if (connection?.hosting) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', title: 'Fogueira', noLink: true, defaultId: 1, cancelId: 1,
      message: 'Desligar o servidor deste PC?',
      detail: 'Quem está conectado vai cair. Suas contas e mensagens continuam salvas.',
      buttons: ['Desligar e trocar', 'Cancelar'],
    });
    if (response !== 0) return;
  }
  await openHome();
});

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', (event) => {
  if (!connection) return;
  event.preventDefault();
  const closing = connection;
  connection = null;
  closing.close().finally(() => app.quit());
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  return openHome();
});
