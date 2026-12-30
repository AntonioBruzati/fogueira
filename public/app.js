import { Call, QUALITIES } from './call.js';

const $ = (id) => document.getElementById(id);

function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children.filter((child) => child != null));
  return el;
}

const SVG = 'http://www.w3.org/2000/svg';
function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const initial = (name) => [...name][0].toUpperCase();
const chip = (name) => {
  const el = h('span', { className: 'chip', textContent: initial(name) });
  el.setAttribute('aria-hidden', 'true');
  return el;
};

/** Troca ícone e texto de um botão do console; no celular o texto vira só rótulo. */
function setButton(id, iconName, label) {
  $(id).querySelector('use').setAttribute('href', `#i-${iconName}`);
  $(id).querySelector('span').textContent = label;
  $(id).title = label;
  $(id).setAttribute('aria-label', label);
}

const state = {
  me: null, groups: [], group: null, roomId: null, cid: null,
  messages: [], more: false, unread: new Map(), typing: new Map(),
};
let link = 0; // muda a cada login ou saída e encerra a escuta anterior
const inviteCode = new URLSearchParams(location.search).get('convite');

// ---------- servidor ----------

/** Os dados de uma chamada passam de 20 KB; compactados, cabem até no link reserva. */
async function pack(body) {
  const text = JSON.stringify(body);
  const headers = { 'Content-Type': 'application/json' };
  if (text.length < 2048 || !window.CompressionStream) return { headers, body: text };
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return { headers: { ...headers, 'Content-Encoding': 'gzip' }, body: await new Response(stream).blob() };
}

async function api(method, path, body) {
  const content = body ? await pack(body) : {};
  let res;
  try {
    res = await fetch(path, { method, ...content });
  } catch {
    throw new Error('Sem conexão com o servidor. Confira sua internet.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.me) showAuth();
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'Algo deu errado.'), { status: res.status });
  return data;
}

// Os sinais da chamada saem em fila para chegar na ordem certa.
let queue = Promise.resolve();
function post(path, body) {
  const result = queue.then(() => api('POST', path, body));
  queue = result.catch(() => {});
  return result;
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 5000);
}

/** Liga um clique a uma ação e mostra o erro, se houver. */
function onClick(id, action) {
  $(id).addEventListener('click', async () => {
    try { await action(); } catch (err) { toast(err.message); }
  });
}

function ask({ title, text = '', label = '', ok, maxLength = 100 }) {
  const dialog = $('prompt');
  const input = $('prompt-input');
  $('prompt-title').textContent = title;
  $('prompt-text').textContent = text;
  $('prompt-label').textContent = label;
  $('prompt-field').hidden = !label;
  $('prompt-ok').textContent = ok;
  Object.assign(input, { value: '', maxLength, required: Boolean(label) });
  dialog.returnValue = '';
  dialog.showModal();
  if (label) input.focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      resolve(dialog.returnValue === 'ok' ? (label ? input.value.trim() : true) : null);
    }, { once: true });
  });
}

// ---------- conta ----------

let creating = false;

function setAuthMode(isNew) {
  creating = isNew;
  $('auth-title').textContent = isNew ? 'Criar conta' : 'Entrar';
  $('auth-submit').textContent = isNew ? 'Criar conta' : 'Entrar';
  $('auth-switch').textContent = isNew ? 'Já tenho conta' : 'Ainda não tenho conta';
  $('auth-form').password.autocomplete = isNew ? 'new-password' : 'current-password';
  $('auth-error').textContent = '';
}

function showAuth() {
  if (call.active) call.teardown();
  link++;
  Object.assign(state, { me: null, groups: [], group: null, roomId: null, cid: null, messages: [] });
  $('app').hidden = true;
  $('auth').hidden = false;
}

async function showApp({ user, groups }) {
  state.me = user;
  state.groups = groups;
  $('auth').hidden = true;
  $('app').hidden = false;
  $('me').textContent = user.name;
  connect();

  if (inviteCode && location.search) {
    history.replaceState(null, '', location.pathname);
    if (await ask({ title: 'Você recebeu um convite', text: 'Quer entrar no servidor agora?', ok: 'Entrar no servidor' })) {
      try { return await joinGroup(inviteCode); } catch (err) { toast(err.message); }
    }
  }
  const saved = Number(localStorage.getItem('servidor'));
  await openGroup((groups.find((group) => group.id === saved) ?? groups[0])?.id);
}

$('auth-switch').addEventListener('click', () => setAuthMode(!creating));
$('auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  $('auth-submit').disabled = true;
  $('auth-error').textContent = '';
  try {
    const data = await api('POST', creating ? '/api/register' : '/api/login', {
      name: form.name.value, password: form.password.value, invite: inviteCode,
    });
    form.reset();
    await showApp(data);
  } catch (err) {
    $('auth-error').textContent = err.message;
  } finally {
    $('auth-submit').disabled = false;
  }
});
onClick('logout', async () => {
  if (call.active) await call.leave();
  await api('POST', '/api/logout', {});
  showAuth();
});

// ---------- servidores e canais ----------

const currentRoom = () => state.group?.rooms.find((room) => room.id === state.roomId);
const isOwner = () => state.group?.ownerId === state.me.id;

async function openGroup(id, roomId) {
  state.group = id ? await api('GET', `/api/groups/${id}`) : null;
  if (id) localStorage.setItem('servidor', id);
  renderGroup();
  const rooms = state.group?.rooms ?? [];
  const target = rooms.find((room) => room.id === roomId)
    ?? rooms.find((room) => room.kind === 'text') ?? rooms[0];
  if (target) await openRoom(target.id);
}

async function openRoom(id) {
  const changed = state.roomId !== id;
  state.roomId = id;
  if (changed) fitPeople();
  state.unread.delete(id);
  state.typing.clear();
  state.messages = [];
  state.more = false;
  toggleChannels(false);
  renderServers();
  renderRooms();
  renderStage();
  renderMessages();
  renderTyping();
  const page = await api('GET', `/api/rooms/${id}/messages`);
  if (state.roomId !== id) return;
  const known = new Set(page.messages.map((message) => message.id));
  state.messages = [...page.messages, ...state.messages.filter((message) => !known.has(message.id))];
  state.more = page.more;
  renderMessages(true);
}

const COLOR_NAMES = ['Vermelho', 'Coral', 'Rosa claro', 'Branco', 'Prata', 'Grafite'];
$('server-colors').append(...COLOR_NAMES.map((name, index) => {
  const input = h('input', { type: 'radio', name: 'color', value: index });
  input.setAttribute('aria-label', name);
  const label = h('label', { title: name }, input, h('span', { className: 'chip' }));
  label.dataset.color = index;
  return label;
}));

/** A mesma janela cria um servidor novo ou edita o atual. */
function askServer(group) {
  const dialog = $('server-dialog');
  $('server-title').textContent = group ? 'Configurações do servidor' : 'Criar servidor';
  $('server-ok').textContent = group ? 'Salvar' : 'Criar servidor';
  $('server-input').value = group?.name ?? '';
  $('server-owner').hidden = !group;
  $('server-colors').querySelector(`[value="${group?.color ?? 0}"]`).checked = true;
  dialog.returnValue = '';
  dialog.showModal();
  $('server-input').focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue !== 'ok' ? null : {
      name: $('server-input').value,
      color: Number($('server-colors').querySelector(':checked').value),
    }), { once: true });
  });
}

async function createServer() {
  const data = await askServer(null);
  if (!data) return;
  const group = await api('POST', '/api/groups', data);
  state.groups.push(group);
  await openGroup(group.id);
}

async function joinGroup(raw) {
  // Aceita o código sozinho ou o link inteiro.
  const code = raw.match(/convite=([\w-]+)/)?.[1] ?? raw;
  const group = await api('POST', '/api/join', { code });
  if (!state.groups.some((item) => item.id === group.id)) state.groups.push(group);
  await openGroup(group.id);
}

async function askInvite() {
  const code = await ask({
    title: 'Usar convite', label: 'Link ou código do convite', ok: 'Entrar no servidor', maxLength: 300,
  });
  if (code) await joinGroup(code);
}

/** Tira um servidor da tela, por saída, remoção ou exclusão. */
async function forgetGroup(id) {
  if (call.active && stageRoom?.groupId === id) call.teardown();
  state.groups = state.groups.filter((group) => group.id !== id);
  if (state.group?.id === id) await openGroup(state.groups[0]?.id);
  else renderServers();
  renderStage();
}

onClick('new-server', createServer);
onClick('welcome-new', createServer);
onClick('join-server', askInvite);
onClick('welcome-join', askInvite);

onClick('server-settings', async () => {
  const { id } = state.group;
  const data = await askServer(state.group);
  if (data) await api('POST', `/api/groups/${id}/settings`, data);
});
onClick('renew-invite', async () => {
  await api('POST', `/api/groups/${state.group.id}/invite`, {});
  $('server-dialog').close('');
  toast('Convite novo gerado. O link antigo parou de funcionar.');
});
onClick('delete-server', async () => {
  const { id, name } = state.group;
  $('server-dialog').close('');
  const typed = await ask({
    title: `Apagar ${name}?`,
    text: 'Todos os canais e mensagens serão apagados para todo mundo e não podem ser recuperados.',
    label: `Digite "${name}" para confirmar`, ok: 'Apagar servidor',
  });
  if (typed === null) return;
  if (typed !== name) throw new Error('O nome não confere. Nada foi apagado.');
  await api('DELETE', `/api/groups/${id}`);
});
/** No programa para PC: { hosting, publicUrl, others, internet }. No navegador, nada. */
let desktopInfo = null;
let sameNetwork = false; // a pessoa pediu o link que só vale dentro de casa

function renderInvite() {
  const { hosting = false, internet = false, backup = false, others = [], publicUrl } = desktopInfo ?? {};
  // Um link local copiado sem querer não abre para quem está em outra casa: primeiro, a pergunta.
  const choosing = hosting && !internet && !sameNetwork;
  $('invite-title').textContent = choosing ? 'Onde está seu amigo?' : `Convidar para ${state.group.name}`;
  $('invite-link').value = `${publicUrl ?? location.origin}/?convite=${state.group.invite}`;
  $('invite-field').hidden = $('invite-copy').hidden = choosing;
  $('invite-text').textContent = choosing ? ''
    : !hosting ? 'Quem abrir este link pode entrar no servidor.'
      : backup
        ? 'A Cloudflare não respondeu, então este é o link reserva (localhost.run). Funciona de qualquer rede, com o programa aberto. É mais lento: a página pode levar até meio minuto para abrir, e as mensagens, uns 3 segundos. O endereço pode mudar sozinho: se mudar, a Fogueira avisa e você manda o novo. Peça para ninguém repetir uma senha de outro lugar.'
      : internet
        ? 'Funciona de qualquer rede, na Fogueira do PC ou no navegador. Deixe o programa aberto: se você fechar ou desligar o acesso, este link para de funcionar.'
        : `Só funciona na mesma rede que a sua, colado em "Conectar a um amigo" na Fogueira do PC.${others.length ? ` Outros endereços deste PC: ${others.join(', ')}.` : ''}`;
  $('internet-box').hidden = !hosting;
  $('internet').textContent = internet ? 'Desligar acesso pela internet' : 'Em outra casa: criar link da internet';
  $('internet').classList.toggle('primary', !internet);
  $('same-network').hidden = !choosing;
  $('internet-badge').hidden = !internet;
}
async function refreshDesktop() {
  const before = desktopInfo;
  desktopInfo = await window.desktop?.info() ?? null;
  $('internet-badge').hidden = !desktopInfo?.internet;
  if ($('invite-dialog').open) renderInvite();
  return before;
}

async function openInvite() {
  sameNetwork = false;
  await refreshDesktop();
  renderInvite();
  $('invite-dialog').showModal();
  if (!$('invite-field').hidden) $('invite-link').select();
}
onClick('invite', openInvite);
onClick('internet-badge', () => state.group && openInvite());
onClick('internet', async () => {
  const button = $('internet');
  const opening = !desktopInfo.internet;
  button.disabled = true;
  if (opening) button.textContent = 'Criando o link, pode levar até 1 minuto…';
  else sameNetwork = false;
  try {
    const { error } = await window.desktop.internet(opening);
    if (error) throw new Error(error);
  } finally {
    button.disabled = false;
    await refreshDesktop();
  }
});
onClick('same-network', () => { sameNetwork = true; renderInvite(); });
onClick('invite-copy', async () => {
  try {
    await navigator.clipboard.writeText($('invite-link').value);
    toast('Link copiado.');
    $('invite-dialog').close();
  } catch {
    $('invite-link').select();
    toast('Não deu para copiar sozinho. Aperte Ctrl+C.');
  }
});
async function createChannel(kind) {
  const name = await ask({
    title: kind === 'voice' ? 'Criar canal de voz' : 'Criar canal de texto',
    label: 'Nome do canal', ok: 'Criar canal', maxLength: 30,
  });
  if (!name) return;
  const room = await api('POST', `/api/groups/${state.group.id}/rooms`, { name, kind });
  addRoom(room);
  await openRoom(room.id);
}
onClick('new-text', () => createChannel('text'));
onClick('new-voice', () => createChannel('voice'));
onClick('delete-room', async () => {
  const room = currentRoom();
  const ok = await ask({
    title: `Apagar o canal ${room.name}?`,
    text: 'As mensagens dele serão apagadas para todos e não podem ser recuperadas.', ok: 'Apagar canal',
  });
  if (ok) await api('DELETE', `/api/rooms/${room.id}`);
});

function togglePeople(open) {
  $('people-panel').hidden = !open;
  $('people').setAttribute('aria-expanded', String(open));
}
function toggleChannels(open) {
  $('channels').classList.toggle('open', open);
  $('toggle-channels').setAttribute('aria-expanded', String(open));
}
onClick('people', () => togglePeople($('people-panel').hidden));
onClick('toggle-channels', () => toggleChannels(!$('channels').classList.contains('open')));
// Em telas largas os membros ficam abertos nos canais de texto; nos de voz, o espaço vai para a imagem.
const wide = matchMedia('(min-width: 1101px)');
const fitPeople = () => togglePeople(wide.matches && currentRoom()?.kind !== 'voice');
wide.addEventListener('change', fitPeople);

onClick('leave-server', async () => {
  const { id, name } = state.group;
  const ok = await ask({ title: `Sair de ${name}?`, text: 'Para voltar, você vai precisar de um convite.', ok: 'Sair do servidor' });
  if (ok) await api('POST', `/api/groups/${id}/leave`, {});
});

function addRoom(room) {
  if (!state.group.rooms.some((item) => item.id === room.id)) state.group.rooms.push(room);
  renderRooms();
}

function renderServers() {
  $('servers').replaceChildren(...state.groups.map((group) => {
    const tab = h('button', { className: 'server' }, chip(group.name), h('span', { textContent: group.name }));
    tab.dataset.color = group.color;
    const current = group.id === state.group?.id;
    if (current) tab.setAttribute('aria-current', 'true');
    else if ([...state.unread.values()].includes(group.id)) {
      tab.append(h('span', { className: 'led alert', title: 'Mensagens novas' }));
    }
    tab.addEventListener('click', () => openGroup(group.id).catch((err) => toast(err.message)));
    return tab;
  }));
}

function renderGroup() {
  const { group } = state;
  renderServers();
  $('welcome').hidden = Boolean(group);
  $('space').hidden = !group;
  if (!group) return;
  $('channels').dataset.color = group.color;
  $('server-name').textContent = group.name;
  $('server-settings').hidden = !isOwner();
  $('leave-server').hidden = isOwner();
  renderRooms();
  renderMembers();
}

function rider(person) {
  const el = h('li', {}, chip(person.name), h('span', { className: 'name', textContent: person.name }));
  el.dataset.cid = person.cid;
  if (person.screenId) el.append(h('span', { className: 'tag', textContent: 'TELA' }));
  else if (person.muted) el.append(icon('mic-off'));
  return el;
}

function renderRooms() {
  for (const kind of ['text', 'voice']) {
    const rooms = state.group.rooms.filter((room) => room.kind === kind);
    $(`${kind}-channels`).replaceChildren(...rooms.map((room) => {
      const unread = state.unread.has(room.id);
      const button = h('button', { className: unread ? 'channel unread' : 'channel' },
        icon(kind), h('span', { textContent: room.name }));
      if (unread) button.append(h('span', { className: 'led alert', title: 'Mensagens novas' }));
      if (room.id === state.roomId) button.setAttribute('aria-current', 'page');
      button.addEventListener('click', () => openRoom(room.id).catch((err) => toast(err.message)));
      return h('li', {}, button,
        room.participants.length ? h('ul', { className: 'riders' }, ...room.participants.map(rider)) : null);
    }));
  }
  const light = (kind, on, className, title) => {
    $(`${kind}-led`).className = on ? `led ${className}` : 'led';
    $(`${kind}-led`).title = on ? title : '';
  };
  light('text', state.group.rooms.some((room) => state.unread.has(room.id)), 'alert', 'Mensagens novas');
  light('voice', state.group.rooms.some((room) => room.participants.length), 'ok', 'Tem gente em chamada');
  const room = currentRoom();
  $('room-name').textContent = room?.name ?? '';
  $('room-icon').setAttribute('href', `#i-${room?.kind ?? 'text'}`);
  $('draft').placeholder = room ? `Mensagem em ${room.name}` : '';
  $('delete-room').hidden = !isOwner() || state.group.rooms.length < 2;
}

function memberItem(member) {
  const el = h('li', { className: member.online ? 'on' : '' },
    chip(member.name), h('span', { className: 'name', textContent: member.name }));
  if (member.id === state.group.ownerId) el.append(h('small', { textContent: 'dono' }));
  else if (isOwner()) {
    const button = h('button', { className: 'link', textContent: 'Remover' });
    button.setAttribute('aria-label', `Remover ${member.name} do servidor`);
    button.addEventListener('click', async () => {
      const ok = await ask({
        title: `Remover ${member.name}?`,
        text: 'Para impedir a volta com o mesmo link, gere um convite novo nas configurações.', ok: 'Remover',
      });
      if (ok) api('POST', `/api/groups/${state.group.id}/kick`, { userId: member.id }).catch((err) => toast(err.message));
    });
    el.append(button);
  }
  return el;
}

function renderMembers() {
  const sorted = [...state.group.members].sort((a, b) => a.name.localeCompare(b.name));
  $('members').replaceChildren(...[['Online', true], ['Offline', false]].flatMap(([title, online]) => {
    const list = sorted.filter((member) => member.online === online);
    return list.length
      ? [h('h2', { textContent: `${title} (${list.length})` }), h('ul', {}, ...list.map(memberItem))]
      : [];
  }));
}

// ---------- conversa ----------

const time = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' });

function withLinks(text) {
  return text.split(/(https?:\/\/[^\s<>"]+)/g).filter(Boolean).map((part) => (
    /^https?:\/\//.test(part)
      ? h('a', { href: part, textContent: part, target: '_blank', rel: 'noopener noreferrer' })
      : part
  ));
}

function renderMessages(toBottom = false) {
  const log = $('log');
  const stick = toBottom || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const items = [];
  let previous = null;
  for (const message of state.messages) {
    const date = day.format(message.at);
    const newDay = !previous || day.format(previous.at) !== date;
    if (newDay) items.push(h('li', { className: 'day', textContent: date }));
    const follows = !newDay && previous.userId === message.userId && message.at - previous.at < 5 * 60_000;
    const mine = message.userId === state.me.id;
    const item = h('li', { className: `message${mine ? ' mine' : ''}${follows ? ' follows' : ''}` },
      follows ? null : chip(message.name),
      follows ? null : h('header', {}, h('strong', { textContent: message.name }), h('time', { textContent: time.format(message.at) })),
      h('p', {}, ...withLinks(message.text)));
    if (mine || isOwner()) {
      const remove = h('button', { className: 'link remove', textContent: 'Apagar' });
      remove.setAttribute('aria-label', `Apagar mensagem de ${message.name}`);
      remove.addEventListener('click', () => {
        api('DELETE', `/api/messages/${message.id}`).catch((err) => toast(err.message));
      });
      item.append(remove);
    }
    items.push(item);
    previous = message;
  }
  if (!items.length) items.push(h('li', { className: 'empty', textContent: 'Nenhuma mensagem ainda. Puxe assunto!' }));
  $('messages').replaceChildren(...items);
  $('older').hidden = !state.more;
  if (stick) log.scrollTop = log.scrollHeight;
}

onClick('older', async () => {
  const { roomId } = state;
  const page = await api('GET', `/api/rooms/${roomId}/messages?before=${state.messages[0].id}`);
  if (state.roomId !== roomId) return;
  state.messages = [...page.messages, ...state.messages];
  state.more = page.more;
  const log = $('log');
  const fromBottom = log.scrollHeight - log.scrollTop;
  renderMessages();
  log.scrollTop = log.scrollHeight - fromBottom;
});

function receiveMessage(message) {
  if (message.roomId !== state.roomId) {
    state.unread.set(message.roomId, message.groupId);
    if (message.groupId === state.group?.id) renderRooms();
    else renderServers();
    return;
  }
  if (state.messages.some((item) => item.id === message.id)) return;
  state.typing.delete(message.userId);
  state.messages.push(message);
  renderMessages(message.userId === state.me.id);
  renderTyping();
}

const draft = $('draft');
const fitDraft = () => {
  draft.style.height = 'auto';
  draft.style.height = `${Math.min(draft.scrollHeight + 2, 160)}px`;
};
let typedAt = 0;
draft.addEventListener('input', () => {
  fitDraft();
  if (draft.value.trim() && Date.now() - typedAt > 3000) {
    typedAt = Date.now();
    api('POST', `/api/rooms/${state.roomId}/typing`, {}).catch(() => {});
  }
});
draft.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $('composer').requestSubmit();
  }
});
$('composer').addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = draft.value.trim();
  if (!text) return;
  draft.value = '';
  fitDraft();
  typedAt = 0;
  try {
    receiveMessage(await api('POST', `/api/rooms/${state.roomId}/messages`, { text }));
  } catch (err) {
    if (!draft.value) draft.value = text; // não perde o que foi escrito
    fitDraft();
    toast(err.message);
  }
});

function renderTyping() {
  const names = [...state.typing.values()].map((item) => item.name);
  $('typing').textContent = names.length === 0 ? ''
    : names.length === 1 ? `${names[0]} está escrevendo…`
      : names.length < 4 ? `${names.slice(0, -1).join(', ')} e ${names.at(-1)} estão escrevendo…`
        : 'Várias pessoas estão escrevendo…';
}

// ---------- estado do sistema ----------

const samples = []; // tempos de resposta do servidor, em ms; null = sem resposta
let linked = false;
let latencyTimer;
let listening = false; // a escuta de eventos está de pé

function setLinked(on) {
  linked = on;
  const led = on ? 'led ok' : 'led wait';
  $('link-led').className = $('me-led').className = led;
  $('link-text').textContent = on ? 'Servidor conectado' : 'Reconectando…';
  $('me-led').title = $('link-text').textContent;
  if (!on) $('latency').textContent = '';
}

async function measureLatency() {
  if (state.me && !document.hidden) {
    const start = performance.now();
    const ok = await fetch('/saude', { cache: 'no-store', signal: AbortSignal.timeout(10_000) }).then((res) => res.ok, () => false);
    const ms = Math.max(1, Math.round(performance.now() - start));
    if (!ok) setLinked(false);
    else if (listening && !linked) setLinked(true);
    samples.push(ok ? ms : null);
    if (samples.length > 30) samples.shift();
    $('latency').textContent = ok && linked ? `${ms} ms` : '';
    // A escala acompanha a maior medida, sem ampliar variações de poucos milissegundos.
    const top = Math.max(20, ...samples);
    let pen = 'M';
    $('trend').setAttribute('d', samples.map((value, i) => {
      if (value === null) { pen = 'M'; return ''; }
      const point = `${pen}${((i + 30 - samples.length) * 100 / 29).toFixed(1)} ${(25 - value / top * 20).toFixed(1)}`;
      pen = 'L';
      return point;
    }).join('') + 'h0'); // o h0 desenha um ponto quando só há uma medida
  }
  clearTimeout(latencyTimer);
  latencyTimer = setTimeout(measureLatency, 5000);
}

function renderVoiceLink() {
  const links = [...call.peers.values()].map((peer) => peer.pc.connectionState);
  const failed = links.includes('failed');
  const waiting = links.some((link) => link !== 'connected');
  $('voice-link-led').className = !call.active ? 'led' : failed ? 'led alert' : waiting ? 'led wait' : 'led ok';
  $('voice-link-text').textContent = !call.active ? 'Fora de chamada'
    : failed ? 'Alguém sem conexão direta'
      : waiting ? 'Ligando a chamada…'
        : !links.length ? 'Só você na chamada'
          : links.length === 1 ? 'Voz ligada a 1 pessoa' : `Voz ligada a ${links.length} pessoas`;
}

// ---------- tempo real ----------

async function connect() {
  const mine = ++link;
  const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  let after = 0;
  let delay = 500;
  let first = true;
  let held;
  const alive = () => { clearTimeout(held); listening = true; if (!linked) { setLinked(true); measureLatency(); } };
  state.cid = null;
  while (mine === link) {
    try {
      if (!state.cid) {
        const { cid } = await api('POST', '/api/connect', {});
        if (mine !== link) return;
        state.cid = cid;
        after = 0;
        if (!first) recover(cid);
        first = false;
      }
      // Sem novidades, o servidor segura a resposta: se não recusou logo, a escuta está de pé.
      held = setTimeout(alive, 1000);
      const { events } = await api('GET', `/api/events?cid=${state.cid}&after=${after}`);
      alive();
      for (const event of events) {
        if (mine !== link) return;
        after = event.id;
        try { handlers[event.type]?.(event.data); } catch (err) { console.error(err); }
      }
      delay = 500;
    } catch (err) {
      clearTimeout(held);
      if (mine !== link) return;
      listening = false;
      setLinked(false);
      if (err.status === 410) state.cid = null; // ficou fora tempo demais: volta com outra identidade
      await pause(delay);
      delay = Math.min(delay * 2, 8000);
    }
  }
}

/** Recupera o que passou enquanto a página estava fora. */
async function recover(cid) {
  try {
    if (call.active) await call.rejoin(cid);
    if (state.group) await openGroup(state.group.id, state.roomId);
  } catch (err) {
    if (call.active) call.teardown();
    renderStage();
    toast(err.message);
  }
}

// Avisa na hora que a página fechou, para ninguém ficar "preso" na chamada.
addEventListener('pagehide', () => {
  if (!state.cid) return;
  navigator.sendBeacon('/api/disconnect', new Blob([JSON.stringify({ cid: state.cid })], { type: 'application/json' }));
});

const handlers = {};
{
  const on = (type, handler) => { handlers[type] = handler; };
  const here = (handler) => (data) => { if (data.groupId === state.group?.id) handler(data); };
  on('message', receiveMessage);
  on('message-removed', ({ roomId, id }) => {
    if (roomId !== state.roomId) return;
    state.messages = state.messages.filter((message) => message.id !== id);
    renderMessages();
  });
  on('typing', ({ roomId, userId, name }) => {
    if (roomId !== state.roomId || userId === state.me.id) return;
    clearTimeout(state.typing.get(userId)?.timer);
    const timer = setTimeout(() => { state.typing.delete(userId); renderTyping(); }, 5000);
    state.typing.set(userId, { name, timer });
    renderTyping();
  });
  on('presence', here(({ userId, name, online }) => {
    const member = state.group.members.find((item) => item.id === userId);
    if (member) member.online = online;
    else state.group.members.push({ id: userId, name, online });
    renderMembers();
  }));
  on('member-left', here(({ userId }) => {
    state.group.members = state.group.members.filter((item) => item.id !== userId);
    renderMembers();
  }));
  on('group-updated', ({ groupId, ...changes }) => {
    const item = state.groups.find((group) => group.id === groupId);
    if (item) Object.assign(item, changes);
    if (state.group?.id !== groupId) return renderServers();
    Object.assign(state.group, changes);
    renderGroup();
  });
  on('group-removed', ({ groupId }) => {
    const name = state.groups.find((group) => group.id === groupId)?.name;
    forgetGroup(groupId).catch((err) => toast(err.message));
    if (name) toast(`Você não está mais em ${name}.`);
  });
  on('room-added', here(({ room }) => addRoom(room)));
  on('room-removed', ({ groupId, roomId }) => {
    if (call.roomId === roomId) { call.teardown(); toast('O canal da sua chamada foi apagado.'); }
    if (groupId !== state.group?.id) return;
    state.group.rooms = state.group.rooms.filter((room) => room.id !== roomId);
    renderRooms();
    if (state.roomId === roomId) openRoom(state.group.rooms[0].id).catch((err) => toast(err.message));
    else renderStage();
  });
  on('call', ({ groupId, roomId, participants }) => {
    if (groupId === state.group?.id) {
      const room = state.group.rooms.find((item) => item.id === roomId);
      if (room) room.participants = participants;
      renderRooms();
    }
    if (roomId === call.roomId) {
      call.update(participants);
      if (stageRoom?.id === roomId) stageRoom.participants = participants;
    } else renderStage();
  });
  on('signal', (data) => call.handleSignal(data));
}

// ---------- chamada ----------

let stageRoom = null; // o canal da chamada, mesmo quando outro servidor está aberto

const call = new Call({
  post,
  onChange: renderStage,
  onError: toast,
  onLevels(levels) {
    for (const el of document.querySelectorAll('[data-cid]')) {
      const level = levels.get(el.dataset.cid) ?? 0;
      el.classList.toggle('speaking', level > 0.12);
      if (el.classList.contains('tile')) el.style.setProperty('--level', level.toFixed(2));
    }
  },
});

function tile(person, here) {
  const self = person.cid === call.cid;
  const status = h('span', { className: 'status' });
  const connection = call.peers.get(person.cid)?.pc.connectionState;
  if (here && !self && connection !== 'connected') {
    status.append(connection === 'failed' ? 'sem conexão direta' : 'conectando…');
  } else if (person.muted) status.append(icon('mic-off'), 'mudo');
  const el = h('div', { className: 'tile' }, chip(person.name),
    h('span', { className: 'name', textContent: self ? `${person.name} (você)` : person.name }),
    status, h('span', { className: 'vu' }));
  el.dataset.cid = person.cid;
  if (person.screenId && here && !self && !call.peers.get(person.cid)?.watching) {
    const button = h('button', { className: 'watch', textContent: 'Assistir' });
    button.setAttribute('aria-label', `Assistir à tela de ${person.name}`);
    button.addEventListener('click', () => call.watch(person.cid, true));
    status.replaceWith(button);
  } else if (person.screenId) {
    status.replaceChildren(h('span', { className: 'tag', textContent: 'TRANSMITINDO' }));
  }
  return el;
}

function renderConsole() {
  renderVoiceLink();
  document.querySelector('.console').classList.toggle('live', call.active);
  for (const button of document.querySelectorAll('.in-call')) button.hidden = !call.active;
  $('quality').hidden = !call.screen;
  $('call-place').textContent = `Conectado em ${stageRoom?.name ?? 'voz'}`;
  $('call-place').title = 'Abrir o canal da chamada';
  setButton('mute', call.muted ? 'mic-off' : 'mic', call.muted ? 'Ligar microfone' : 'Silenciar');
  $('mute').classList.toggle('off', call.muted);
  setButton('deafen', call.deafened ? 'sound-off' : 'sound', call.deafened ? 'Ligar som' : 'Desligar som');
  $('deafen').classList.toggle('off', call.deafened);
  setButton('share', 'screen', call.screen ? 'Parar transmissão' : 'Transmitir tela');
  $('share').classList.toggle('sharing', Boolean(call.screen));
}

// ---------- telas assistidas ----------

const screens = new Map(); // peerId -> quadro na página; cada um continua tocando enquanto os outros mudam
const volumes = new Map();
let focused = null; // a tela ampliada, quando há mais de uma

const fullscreen = (el) => (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen())
  .catch(() => toast('Não foi possível abrir em tela cheia.'));

function screenButton(iconName, label, action) {
  const button = h('button', { title: label }, icon(iconName), h('span', { textContent: label }));
  button.setAttribute('aria-label', label);
  button.addEventListener('click', action);
  return button;
}

function setFocus(peerId) {
  focused = focused === peerId ? null : peerId;
  renderStage();
}

function createScreen({ peerId, own }) {
  const video = h('video', { autoplay: true, playsInline: true, volume: volumes.get(peerId) ?? 1 });
  video.addEventListener('click', () => { if (screens.size > 1) setFocus(peerId); });
  const wait = h('p', { className: 'video-wait', textContent: 'Conectando à transmissão…' });
  const name = h('span', { className: 'screen-name' });
  const stats = h('span', { className: 'stats' });
  const volume = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: video.volume });
  volume.addEventListener('input', () => {
    video.volume = Number(volume.value);
    volumes.set(peerId, video.volume);
  });
  const sound = h('label', {}, 'Som ', volume);
  const focus = screenButton('focus', 'Ampliar', () => setFocus(peerId));
  const el = h('figure', { className: 'screen' }, video, wait);
  el.append(h('figcaption', {}, name, stats, h('span', { className: 'grow' }),
    own ? null : sound, focus,
    screenButton('full', 'Tela cheia', () => fullscreen(el)),
    own ? null : screenButton('close', 'Parar de assistir', () => call.watch(peerId, false))));
  return { el, video, wait, name, stats, sound, focus };
}

function renderScreens(stages) {
  const wanted = new Set(stages.map((stage) => stage.peerId));
  for (const [peerId, view] of screens) {
    if (wanted.has(peerId)) continue;
    view.video.srcObject = null;
    view.el.remove();
    screens.delete(peerId);
  }
  if (stages.length < 2 || !wanted.has(focused)) focused = null;
  const { viewers } = call;
  for (const stage of stages) {
    let view = screens.get(stage.peerId);
    if (!view) {
      view = createScreen(stage);
      screens.set(stage.peerId, view);
      $('screen-grid').append(view.el);
    }
    const { el, video, focus } = view;
    if (video.srcObject !== stage.stream) {
      video.srcObject = stage.stream;
      if (stage.stream) video.play().catch(() => {});
    }
    video.muted = Boolean(stage.own) || call.deafened;
    view.wait.hidden = Boolean(stage.stream);
    view.sound.hidden = !stage.stream?.getAudioTracks().length;
    view.name.textContent = !stage.own ? `Tela de ${stage.name}`
      : `Sua transmissão, ${viewers === 1 ? '1 pessoa assistindo' : `${viewers} pessoas assistindo`}`;
    const big = focused === stage.peerId;
    el.classList.toggle('focused', big);
    focus.hidden = stages.length < 2;
    focus.title = focus.lastChild.textContent = big ? 'Voltar à grade' : 'Ampliar';
    focus.setAttribute('aria-label', `${focus.title}: ${view.name.textContent}`);
  }
  $('screens').hidden = !stages.length;
  $('all-screens').hidden = stages.length < 2;
  $('screen-grid').classList.toggle('focusing', focused !== null);
  $('screen-grid').style.setProperty('--others', Math.max(1, stages.length - 1));
}

function renderStage() {
  renderConsole();
  const room = currentRoom();
  const here = Boolean(room) && call.active && call.roomId === room.id;
  const stages = here ? call.stages() : [];
  renderScreens(stages);
  if (!room) return;

  $('stage').hidden = room.kind !== 'voice';
  $('stage').classList.toggle('watching', stages.length > 0);
  const people = room.participants;
  $('tiles').replaceChildren(...people.map((person) => tile(person, here)));

  document.querySelector('.join').hidden = here;
  $('join-call').textContent = call.active ? 'Mudar para este canal' : 'Entrar na chamada';
  $('stage-hint').textContent = !people.length ? 'O canal está vazio. Entre e chame a galera.'
    : people.some((person) => person.screenId) ? 'Tem transmissão rolando. Entre para assistir.' : '';
}

async function refreshStats() {
  await Promise.all(call.stages().map(async (stage) => {
    const stats = await call.stats(stage).catch(() => null);
    const view = screens.get(stage.peerId);
    if (!view) return;
    view.stats.textContent = !stats?.width ? ''
      : [`${stats.width}×${stats.height}`, `${stats.fps} fps`,
        stats.mbps == null ? null : `${stats.mbps.toFixed(1).replace('.', ',')} Mb/s`].filter(Boolean).join(' · ');
  }));
  setTimeout(refreshStats, 2000);
}
refreshStats();

onClick('join-call', async () => {
  if (!state.cid) throw new Error('Ainda conectando ao servidor. Tente de novo em instantes.');
  const button = $('join-call');
  button.disabled = true;
  try {
    const room = currentRoom();
    stageRoom = { ...room, groupId: state.group.id };
    await call.join(room.id, state.cid);
    renderStage();
  } finally {
    button.disabled = false;
  }
});
onClick('leave-call', () => call.leave());
onClick('mute', () => call.toggleMute());
onClick('deafen', () => call.toggleDeafen());
onClick('call-place', () => openGroup(stageRoom.groupId, stageRoom.id));
onClick('all-screens', () => fullscreen($('screens')));

// ---------- qualidade ----------

for (const [key, preset] of Object.entries(QUALITIES)) {
  $('quality-options').append(h('label', { className: 'option' },
    h('input', { type: 'radio', name: 'quality', value: key }),
    h('span', {}, h('strong', { textContent: preset.label }), ` ${preset.detail}`),
    h('small', { textContent: `até ${String(preset.mbps).replace('.', ',')} Mb/s` })));
}
let applyQuality = null;
function openQuality(title, ok, action) {
  const saved = localStorage.getItem('qualidade');
  const current = call.screen ? call.quality : (QUALITIES[saved] ? saved : 'fluida');
  $('quality-title').textContent = title;
  $('quality-ok').textContent = ok;
  $('quality-options').querySelector(`[value=${current}]`).checked = true;
  applyQuality = action;
  $('quality-dialog').showModal();
}
// Direto no clique: o navegador só abre a escolha de tela a partir de um gesto.
onClick('quality-ok', async () => {
  const choice = $('quality-options').querySelector(':checked').value;
  localStorage.setItem('qualidade', choice);
  await applyQuality(choice);
});
onClick('share', () => {
  if (call.screen) return call.stopShare();
  openQuality('Transmitir tela', 'Escolher tela', (choice) => call.startShare(choice));
});
onClick('quality', () => openQuality('Mudar qualidade', 'Aplicar', (choice) => call.changeQuality(choice)));

for (const button of document.querySelectorAll('dialog [id$=-cancel]')) {
  button.addEventListener('click', () => button.closest('dialog').close(''));
}

// ---------- programa para PC ----------

$('switch-connection').hidden = !window.desktop;
onClick('switch-connection', () => window.desktop.home());
let lostLink = null; // último link que caiu ou foi trocado sozinho
window.desktop?.onChange(async () => {
  const before = await refreshDesktop();
  if (before?.internet && before.publicUrl !== desktopInfo?.publicUrl) lostLink = before.publicUrl;
  if (!lostLink || desktopInfo?.opening) return;
  toast(desktopInfo?.internet
    ? 'O link da internet mudou. Mande o novo para seus amigos em Convidar pessoas.'
    : 'O link da internet caiu. Crie outro em Convidar pessoas.');
  lostLink = null;
});

// ---------- início ----------

measureLatency();
setAuthMode(Boolean(inviteCode));
api('GET', '/api/me').then(showApp, showAuth);
