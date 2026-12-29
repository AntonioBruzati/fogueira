// Voz e transmissão de tela ponto a ponto (WebRTC). O servidor só apresenta as pessoas
// umas às outras; áudio e vídeo vão direto de um navegador para o outro.

export const QUALITIES = {
  leve: { label: 'Leve', detail: '720p a 30 fps', width: 1280, height: 720, fps: 30, mbps: 2.5, hint: 'motion' },
  texto: { label: 'Texto nítido', detail: '1080p a 15 fps', width: 1920, height: 1080, fps: 15, mbps: 5, hint: 'detail' },
  fluida: { label: 'Fluida', detail: '1080p a 60 fps', width: 1920, height: 1080, fps: 60, mbps: 8, hint: 'motion' },
  alta: { label: 'Alta', detail: '1440p a 60 fps', width: 2560, height: 1440, fps: 60, mbps: 14, hint: 'motion' },
  maxima: { label: 'Máxima', detail: '4K a 60 fps', width: 3840, height: 2160, fps: 60, mbps: 25, hint: 'motion' },
};

const CODEC_ORDER = ['video/VP9', 'video/H264', 'video/AV1', 'video/VP8'];

function preferCodecs(transceiver) {
  const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
  if (!codecs || !transceiver?.setCodecPreferences) return;
  const rank = (codec) => {
    const index = CODEC_ORDER.indexOf(codec.mimeType);
    return index < 0 ? CODEC_ORDER.length : index;
  };
  try {
    transceiver.setCodecPreferences([...codecs].sort((a, b) => rank(a) - rank(b)));
  } catch { /* o navegador fica com a ordem dele */ }
}

export class Call {
  constructor({ post, onChange, onLevels, onError }) {
    Object.assign(this, { post, onChange, onLevels, onError });
    this.reset();
  }

  reset() {
    this.roomId = null;
    this.cid = null;
    this.participants = [];
    this.peers = new Map();
    this.iceServers = [];
    this.mic = null;
    this.muted = false;
    this.deafened = false;
    this.screen = null;
    this.quality = 'fluida';
    this.meters = new Map();
  }

  get active() { return this.roomId !== null; }

  // ---------- entrar e sair ----------

  async join(roomId, cid) {
    if (this.active) await this.leave();
    let mic = null;
    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      this.onError(window.isSecureContext
        ? 'Sem acesso ao microfone: você entrou só para ouvir.'
        : 'O navegador só libera microfone e tela em HTTPS ou em localhost. Você entrou só para ouvir.');
    }
    this.mic = mic;
    this.muted = !mic;
    this.audio = new AudioContext();
    this.audio.resume();
    this.timer = setInterval(() => this.measure(), 120);
    try {
      await this.enter(roomId, cid);
    } catch (err) {
      this.teardown();
      throw err;
    }
    if (mic) this.addMeter(cid, mic);
    this.onChange();
  }

  async enter(roomId, cid) {
    // Definidos antes da resposta: um sinal pode chegar primeiro.
    this.roomId = roomId;
    this.cid = cid;
    const { peers, iceServers } = await this.post('/api/call', {
      op: 'join', cid, roomId, state: this.state(),
    });
    this.iceServers = iceServers;
    // Quem chega faz a oferta; quem já estava responde.
    for (const peer of peers) this.ensurePeer(peer.cid);
  }

  /** A conexão com o servidor caiu e voltou com outra identidade. */
  async rejoin(cid) {
    for (const peerId of [...this.peers.keys()]) this.dropPeer(peerId);
    this.meters.delete(this.cid);
    await this.enter(this.roomId, cid);
    if (this.mic) this.addMeter(cid, this.mic);
    this.onChange();
  }

  async leave() {
    const { cid } = this;
    this.teardown();
    this.onChange();
    await this.post('/api/call', { op: 'leave', cid }).catch(() => {});
  }

  teardown() {
    clearInterval(this.timer);
    for (const peerId of [...this.peers.keys()]) this.dropPeer(peerId);
    for (const stream of [this.mic, this.screen]) stream?.getTracks().forEach((track) => track.stop());
    this.audio?.close();
    this.reset();
  }

  // ---------- estado ----------

  state() { return { muted: this.muted, screenId: this.screen?.id ?? null }; }

  publishState() {
    return this.post('/api/call', { op: 'state', cid: this.cid, roomId: this.roomId, state: this.state() });
  }

  signal(to, data) {
    this.post('/api/call', { op: 'signal', cid: this.cid, roomId: this.roomId, to, data })
      .catch((err) => this.onError(err.message));
  }

  /** Lista oficial de participantes, vinda do servidor. */
  update(participants) {
    this.participants = participants;
    const present = new Map(participants.map((item) => [item.cid, item]));
    for (const [peerId, peer] of [...this.peers]) {
      const info = present.get(peerId);
      if (!info) this.dropPeer(peerId);
      else if (!info.screenId) peer.watching = false;
    }
    for (const peerId of this.peers.keys()) this.routeAudio(peerId);
    this.onChange();
  }

  info(peerId) { return this.participants.find((item) => item.cid === peerId); }

  toggleMute() {
    if (!this.mic) return this.onError('Libere o microfone no navegador e entre de novo no canal.');
    this.muted = !this.muted;
    for (const track of this.mic.getAudioTracks()) track.enabled = !this.muted;
    this.onChange();
    this.publishState().catch((err) => this.onError(err.message));
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    for (const peer of this.peers.values()) {
      for (const player of peer.players.values()) player.muted = this.deafened;
    }
    this.onChange();
  }

  // ---------- conexões ----------

  ensurePeer(peerId) {
    const existing = this.peers.get(peerId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer = {
      pc,
      polite: this.cid < peerId,
      makingOffer: false,
      ignoreOffer: false,
      queue: Promise.resolve(),
      streams: new Map(),
      players: new Map(),
      watching: false, // eu assisto à tela dela
      viewer: false, // ela assiste à minha
      senders: [],
    };
    this.peers.set(peerId, peer);

    pc.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        await pc.setLocalDescription();
        this.signal(peerId, { description: pc.localDescription });
      } catch (err) {
        if (pc.signalingState !== 'closed') console.error(err);
      } finally {
        peer.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.signal(peerId, { candidate });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') pc.restartIce();
      if (pc.connectionState === 'connected') this.tune(peer);
      this.onChange();
    };
    pc.ontrack = ({ streams: [stream] }) => {
      if (!stream) return;
      peer.streams.set(stream.id, stream);
      stream.onremovetrack = () => {
        if (stream.getTracks().length) return;
        peer.streams.delete(stream.id);
        this.stopPlayer(peer, stream.id);
        this.onChange();
      };
      this.routeAudio(peerId);
      this.onChange();
    };

    if (this.mic) for (const track of this.mic.getTracks()) pc.addTrack(track, this.mic);
    else pc.addTransceiver('audio', { direction: 'recvonly' });
    return peer;
  }

  dropPeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.peers.delete(peerId);
    this.meters.delete(peerId);
    for (const streamId of [...peer.players.keys()]) this.stopPlayer(peer, streamId);
    peer.pc.close();
  }

  handleSignal({ from, data }) {
    if (!this.active) return;
    const peer = this.ensurePeer(from);
    // Um sinal por vez: a ordem importa na negociação.
    peer.queue = peer.queue.then(() => this.applySignal(from, peer, data)).catch((err) => {
      if (peer.pc.signalingState !== 'closed') console.error(err);
    });
  }

  async applySignal(from, peer, data) {
    const { pc } = peer;
    if ('watch' in data) {
      if (data.watch) this.sendScreenTo(peer);
      else this.stopScreenTo(peer);
    } else if (data.description) {
      const isOffer = data.description.type === 'offer';
      const collision = isOffer && (peer.makingOffer || pc.signalingState !== 'stable');
      peer.ignoreOffer = !peer.polite && collision;
      if (peer.ignoreOffer) return;
      await pc.setRemoteDescription(data.description);
      if (isOffer) {
        await pc.setLocalDescription();
        this.signal(from, { description: pc.localDescription });
      } else {
        this.tune(peer);
      }
    } else if (data.candidate) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (err) {
        if (!peer.ignoreOffer) throw err;
      }
    }
  }

  // ---------- áudio recebido ----------

  /** Toca a voz. O som da tela sai pelo próprio vídeo. */
  routeAudio(peerId) {
    const peer = this.peers.get(peerId);
    const info = this.info(peerId);
    if (!peer || !info) return;
    for (const [streamId, stream] of peer.streams) {
      const isVoice = streamId !== info.screenId && stream.getVideoTracks().length === 0;
      if (!isVoice) {
        this.stopPlayer(peer, streamId);
      } else if (!peer.players.has(streamId)) {
        const player = new Audio();
        player.srcObject = stream;
        player.muted = this.deafened;
        player.play().catch(() => this.onError('O navegador bloqueou o som. Clique na página para liberar.'));
        peer.players.set(streamId, player);
        this.addMeter(peerId, stream);
      }
    }
  }

  stopPlayer(peer, streamId) {
    const player = peer.players.get(streamId);
    if (!player) return;
    player.srcObject = null;
    peer.players.delete(streamId);
  }

  addMeter(id, stream) {
    if (!stream.getAudioTracks().length) return;
    const analyser = this.audio.createAnalyser();
    analyser.fftSize = 512;
    const source = this.audio.createMediaStreamSource(stream);
    source.connect(analyser);
    // A fonte fica guardada para não ser recolhida pelo coletor de lixo.
    this.meters.set(id, { source, analyser, buffer: new Float32Array(analyser.fftSize) });
  }

  measure() {
    const levels = new Map();
    for (const [id, { analyser, buffer }] of this.meters) {
      analyser.getFloatTimeDomainData(buffer);
      const rms = Math.sqrt(buffer.reduce((sum, value) => sum + value * value, 0) / buffer.length);
      levels.set(id, Math.min(1, rms * 8));
    }
    this.onLevels(levels);
  }

  // ---------- transmissão de tela ----------

  async startShare(quality) {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error(window.isSecureContext
        ? 'Este navegador não transmite tela. Use Chrome, Edge ou Firefox no computador.'
        : 'Para transmitir a tela, abra o site em HTTPS ou em localhost.');
    }
    const preset = QUALITIES[quality];
    let screen;
    try {
      screen = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: preset.width, max: preset.width },
          height: { ideal: preset.height, max: preset.height },
          frameRate: { ideal: preset.fps, max: preset.fps },
        },
        // Som de jogo ou vídeo, sem os filtros feitos para voz.
        audio: {
          echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true,
        },
        systemAudio: 'include',
        windowAudio: 'system', // no navegador, oferece som também ao escolher uma janela
        surfaceSwitching: 'include',
        selfBrowserSurface: 'exclude',
      });
    } catch (err) {
      if (['NotAllowedError', 'AbortError'].includes(err.name)) return; // a pessoa desistiu na janela de escolha
      throw new Error('Não foi possível capturar a tela. Tente escolher outra janela.');
    }
    if (!this.active) return void screen.getTracks().forEach((track) => track.stop());
    this.stopTracksOnly();
    this.screen = screen;
    this.quality = quality;
    const [video] = screen.getVideoTracks();
    video.contentHint = preset.hint;
    video.addEventListener('ended', () => { if (this.screen === screen) this.stopShare(); });
    this.onChange();
    await this.publishState();
  }

  async changeQuality(quality) {
    const preset = QUALITIES[quality];
    this.quality = quality;
    const [video] = this.screen.getVideoTracks();
    video.contentHint = preset.hint;
    await video.applyConstraints({
      width: { ideal: preset.width, max: preset.width },
      height: { ideal: preset.height, max: preset.height },
      frameRate: { ideal: preset.fps, max: preset.fps },
    }).catch(() => {}); // o limite de envio abaixo vale mesmo se a captura não mudar
    for (const peer of this.peers.values()) this.tune(peer);
    this.onChange();
  }

  stopTracksOnly() {
    if (!this.screen) return;
    for (const peer of this.peers.values()) this.stopScreenTo(peer);
    this.screen.getTracks().forEach((track) => track.stop());
    this.screen = null;
  }

  stopShare() {
    this.stopTracksOnly();
    this.onChange();
    if (this.active) this.publishState().catch((err) => this.onError(err.message));
  }

  /** O vídeo só é enviado a quem clicou em Assistir, para poupar a internet de quem transmite. */
  sendScreenTo(peer) {
    if (!this.screen || peer.viewer) return;
    peer.viewer = true;
    for (const track of this.screen.getTracks()) {
      const sender = peer.pc.addTrack(track, this.screen);
      peer.senders.push(sender);
      if (track.kind === 'video') {
        preferCodecs(peer.pc.getTransceivers().find((item) => item.sender === sender));
      }
    }
    this.tune(peer);
    this.onChange();
  }

  stopScreenTo(peer) {
    for (const sender of peer.senders) {
      if (peer.pc.signalingState !== 'closed') peer.pc.removeTrack(sender);
    }
    peer.senders = [];
    peer.viewer = false;
    this.onChange();
  }

  tune(peer) {
    const preset = QUALITIES[this.quality];
    for (const sender of peer.senders) {
      const params = sender.getParameters();
      if (!sender.track || !params.encodings?.length) continue;
      if (sender.track.kind === 'video') {
        params.encodings[0].maxBitrate = preset.mbps * 1_000_000;
        params.encodings[0].maxFramerate = preset.fps;
        // Sem isto o navegador começa em 360p e leva dezenas de segundos para chegar à resolução escolhida.
        params.degradationPreference = 'maintain-resolution';
      } else {
        params.encodings[0].maxBitrate = 192_000;
      }
      sender.setParameters(params).catch(() => {}); // refeito quando a negociação termina
    }
  }

  watch(peerId, on) {
    const peer = this.ensurePeer(peerId);
    peer.watching = on;
    this.signal(peerId, { watch: on });
    this.onChange();
  }

  get viewers() { return [...this.peers.values()].filter((peer) => peer.viewer).length; }

  /** O que mostrar no palco: todas as telas que estou vendo ou, se nenhuma, a minha. */
  stages() {
    const watched = [...this.peers].filter(([, peer]) => peer.watching).map(([peerId, peer]) => {
      const info = this.info(peerId);
      return { peerId, name: info?.name ?? '', stream: peer.streams.get(info?.screenId) ?? null };
    });
    if (watched.length || !this.screen) return watched;
    return [{ peerId: this.cid, name: 'você', own: true, stream: this.screen }];
  }

  /** Resolução, quadros e taxa reais de uma tela, medidos na conexão. */
  async stats(stage) {
    if (!stage.stream) return null;
    const peer = stage.own
      ? [...this.peers.values()].find((item) => item.viewer)
      : this.peers.get(stage.peerId);
    if (!peer) {
      const { width, height, frameRate } = stage.stream.getVideoTracks()[0].getSettings();
      return { width, height, fps: Math.round(frameRate ?? 0), mbps: null };
    }
    const wanted = stage.own ? 'outbound-rtp' : 'inbound-rtp';
    for (const report of (await peer.pc.getStats()).values()) {
      if (report.type !== wanted || report.kind !== 'video' || !report.frameWidth) continue;
      const bytes = report.bytesSent ?? report.bytesReceived;
      const last = peer.lastStats;
      peer.lastStats = { id: report.id, bytes, at: report.timestamp };
      const mbps = last?.id === report.id && report.timestamp > last.at
        ? ((bytes - last.bytes) * 8) / (report.timestamp - last.at) / 1000
        : null;
      return {
        width: report.frameWidth, height: report.frameHeight, fps: Math.round(report.framesPerSecond ?? 0), mbps,
      };
    }
    return null;
  }
}
