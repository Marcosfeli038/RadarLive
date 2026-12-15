// Lado de quem COMPARTILHA a localização.
import { CONFIG } from './config.js';
import { $, show, toast, copyText, storageGetJson, storageSet, storageRemove, confirmTap } from './ui.js';
import { PersonMarker } from './map.js';
import { bearing, formatClock, haversine } from './geo.js';
import { initBattery, readBattery, acquireWakeLock, releaseWakeLock, wakeLockSupported } from './device.js';

const STORE_KEY = 'radarlive.share';

const END_MESSAGES = {
  stopped: 'Compartilhamento encerrado.',
  expired: 'O tempo do código acabou. Compartilhamento encerrado.',
  idle: 'Compartilhamento encerrado por inatividade.',
  regenerated: 'Código anterior revogado.',
  gone: 'Esse compartilhamento não existe mais.',
  replaced: 'Outro aparelho assumiu este compartilhamento. Este parou de enviar.',
};

export function initShare(ctx) {
  const { map } = ctx;
  const S = {
    session: null,      // {code, token, expiresAt, name, ttl}
    channel: null,
    watchId: null,
    simTimer: null,
    simPos: null,
    sim: false,
    tick: null,
    lastPos: null,      // última posição conhecida (enviada ou pendente)
    lastGood: null,
    lastSentAt: 0,
    pending: false,
    paused: false,
    viewers: 0,
    conn: 'closed',
    retries: 0,
    offset: 0,          // servidor - cliente (ms)
    marker: null,
  };

  const serverNow = () => Date.now() + S.offset;
  const setWarn = (msg) => { const el = $('share-warn'); el.textContent = msg || ''; show(el, !!msg); };

  // ------------------------------------------------------------ interface
  function renderBanner() {
    const el = $('share-banner');
    show(el, !!S.session);
    if (!S.session) return;
    el.classList.toggle('paused', S.paused);
    const who = S.viewers === 0 ? 'ninguém acompanhando' : S.viewers === 1 ? '1 pessoa acompanhando' : `${S.viewers} pessoas acompanhando`;
    $('banner-text').textContent = S.paused
      ? 'Compartilhamento pausado'
      : `Você está compartilhando sua localização · ${who}`;
    $('btn-pause').textContent = S.paused ? 'Retomar' : 'Pausar';
  }

  function renderConn() {
    const labels = { connecting: 'Conectando…', online: 'Conectado', reconnecting: 'Reconectando…', closed: 'Desconectado' };
    const el = $('share-conn');
    el.textContent = S.conn === 'reconnecting' && S.retries > 1
      ? `Reconectando… (tentativa ${S.retries})`
      : (labels[S.conn] || '');
    el.dataset.state = S.conn;
  }

  function renderTelemetry(p) {
    $('share-speed').textContent = p.speed == null ? '--' : `${p.speed} km/h`;
    $('share-acc').textContent = p.accuracy ? `${p.accuracy} m` : '-- m';
    const b = readBattery();
    $('share-bat').textContent = b.level == null ? '--%' : `${b.level}%${b.charging ? ' ⚡' : ''}`;
  }

  function renderExpiry() {
    const badge = $('share-timer');
    if (!S.session) return;
    if (S.session.expiresAt == null) { badge.textContent = 'Tempo contínuo'; return; }
    const remaining = (S.session.expiresAt - serverNow()) / 1000;
    if (remaining <= 0) { finish('expired'); return; }
    badge.textContent = `Expira em ${formatClock(remaining)}`;
  }

  // ------------------------------------------------------------ envio de posição
  function sendLast(force = false) {
    if (!S.channel || !S.lastPos || S.paused) return;
    const now = Date.now();
    if (!force && now - S.lastSentAt < CONFIG.PUBLISH_MIN_INTERVAL_MS) return;
    const b = readBattery();
    const p = S.lastPos;
    const ok = S.channel.send({
      type: 'pos', lat: p.lat, lng: p.lng, speed: p.speed, accuracy: p.accuracy,
      heading: p.heading, sim: !!p.sim, battery: b.level, charging: b.charging,
    });
    if (ok) { S.lastSentAt = now; S.pending = false; }
  }

  function publish(fix) {
    S.lastPos = fix;
    S.pending = true;
    renderTelemetry(fix);

    const first = !S.marker;
    if (first) { S.marker = new PersonMarker(map, 'me', 'Você'); }
    S.marker.update(fix);
    S.marker.setState(S.paused ? 'stale' : 'live');
    ctx.setMyCoords({ lat: fix.lat, lng: fix.lng });

    if (first) ctx.focusOn([fix.lat, fix.lng], Math.max(map.getZoom(), 16));
    else if (ctx.follow.on && ctx.mode() === 'share') ctx.focusOn([fix.lat, fix.lng]);

    sendLast();
  }

  // ------------------------------------------------------------ GPS real
  function onFix(pos) {
    if (S.sim) return;
    const c = pos.coords;
    const fix = {
      lat: c.latitude,
      lng: c.longitude,
      speed: Number.isFinite(c.speed) ? Math.round(c.speed * 3.6) : null,
      accuracy: Math.round(c.accuracy || 0),
      heading: Number.isFinite(c.heading) ? Math.round(c.heading) : null,
      sim: false,
    };
    if (S.lastGood && fix.accuracy > CONFIG.MAX_ACCURACY_M) {
      setWarn(`Sinal de GPS fraco (±${fix.accuracy} m). Mantendo a última posição boa.`);
      return;
    }
    setWarn('');
    S.lastGood = fix;
    publish(fix);
  }

  // Nunca publicamos posição inventada: erro de GPS só vira aviso na tela.
  function onGeoError(err) {
    if (S.sim) return;
    const msgs = {
      1: 'Permissão de localização negada. Libere o acesso nas configurações do navegador e inicie de novo (ou use a simulação para testar).',
      2: 'Posição indisponível. Verifique se o GPS está ligado.',
      3: 'O GPS está demorando para responder…',
    };
    setWarn(msgs[err.code] || 'Não foi possível obter sua localização.');
  }

  function startGeo() {
    if (!('geolocation' in navigator)) {
      setWarn('Este navegador não tem GPS. Use a simulação para testar.');
      return;
    }
    if (!window.isSecureContext) {
      setWarn('O GPS só funciona em HTTPS (ou localhost). Abra o app por um endereço seguro.');
    }
    S.watchId = navigator.geolocation.watchPosition(onFix, onGeoError, {
      enableHighAccuracy: true, maximumAge: 2000, timeout: 20_000,
    });
  }

  // ------------------------------------------------------------ simulação
  function startSim() {
    S.sim = true;
    const c = S.lastGood || ctx.getMyCoords() ||
      (map.getZoom() >= 10 ? map.getCenter() : { lat: CONFIG.SIM_START[0], lng: CONFIG.SIM_START[1] });
    S.simPos = { lat: c.lat, lng: c.lng };
    let angle = 0;
    const STEP_S = 1.5;
    S.simTimer = setInterval(() => {
      angle += 0.15;
      const prev = { ...S.simPos };
      S.simPos.lat += Math.cos(angle) * 0.00025;
      S.simPos.lng += Math.sin(angle) * 0.00025;
      const dist = haversine(prev.lat, prev.lng, S.simPos.lat, S.simPos.lng);
      setWarn('');
      publish({
        lat: S.simPos.lat, lng: S.simPos.lng, accuracy: 6, sim: true,
        speed: Math.round((dist / STEP_S) * 3.6),
        heading: Math.round(bearing(prev.lat, prev.lng, S.simPos.lat, S.simPos.lng)),
      });
    }, STEP_S * 1000);
    toast('Simulação de movimento ativada');
  }

  function stopSim() {
    S.sim = false;
    clearInterval(S.simTimer);
    S.simTimer = null;
  }

  // ------------------------------------------------------------ ciclo de vida
  function begin(session, resumed = false) {
    S.session = session;
    S.paused = false;
    S.viewers = 0;
    S.offset = 0;
    S.lastPos = S.lastGood = null;
    storageSet(STORE_KEY, JSON.stringify(session));

    $('generated-code').textContent = session.code;
    $('sender-name').value = session.name || '';
    show($('share-setup'), false);
    show($('share-active'), true);
    $('btn-start-share').disabled = false;
    setWarn('');
    show($('share-local'), ctx.provider.kind === 'local');
    renderBanner();
    renderExpiry();

    const ch = ctx.provider.senderChannel(session.code, session.token, { name: session.name, expiresAt: session.expiresAt });
    S.channel = ch;
    ch.on('status', (st) => { S.conn = st; if (st === 'online') S.retries = 0; renderConn(); });
    ch.on('retry', ({ attempt }) => { S.retries = attempt; renderConn(); });
    ch.on('hello', (m) => {
      if (m.server_time) S.offset = m.server_time - Date.now();
      if (m.expires_at !== undefined && m.expires_at !== null) S.session.expiresAt = m.expires_at;
      S.viewers = m.viewers || 0;
      S.paused = !!m.paused;
      renderBanner();
      renderExpiry();
      if (S.lastPos) sendLast(true); // após reconectar, manda a posição atual
    });
    ch.on('viewers', (m) => { S.viewers = m.count; renderBanner(); });
    ch.on('ended', (m) => finish(m.reason || 'stopped', { remote: true }));
    ch.on('fatal', ({ code }) => finish(code === 4409 ? 'replaced' : 'gone', { remote: true }));
    ch.open();

    startGeo();
    initBattery();
    S.tick = setInterval(() => {
      renderExpiry();
      // Reenvia pendências/keepalive (GPS parado não gera eventos novos).
      if (S.lastPos && (S.pending || Date.now() - S.lastSentAt >= CONFIG.KEEPALIVE_MS)) sendLast(true);
    }, 1000);

    acquireWakeLock().then((ok) => {
      if (!ok && !wakeLockSupported()) toast('Dica: mantenha a tela ligada para o GPS não pausar.', 4500);
    });
    toast(resumed ? 'Compartilhamento retomado.' : 'Código gerado! Compartilhe com a outra pessoa.');
  }

  async function start() {
    const btn = $('btn-start-share');
    btn.disabled = true;
    const name = $('sender-name').value.trim().slice(0, 24);
    const ttl = parseInt($('expire-time').value, 10);
    try {
      const created = await ctx.provider.create({ name, ttlMinutes: ttl });
      begin({ ...created, name, ttl });
    } catch (e) {
      toast(e.message || 'Não foi possível iniciar.');
      btn.disabled = false;
    }
  }

  function finish(reason, { remote = false } = {}) {
    const s = S.session;
    if (!s) return;
    S.session = null;
    // Avisa pelo canal; se ele estiver fora do ar, revoga pela API REST.
    const sent = !remote && S.channel?.send({ type: 'stop', reason });
    if (!remote && !sent) ctx.provider.end(s.code, s.token);
    S.channel?.close();
    S.channel = null;
    if (S.watchId !== null) navigator.geolocation.clearWatch(S.watchId);
    S.watchId = null;
    stopSim();
    clearInterval(S.tick);
    releaseWakeLock();
    S.marker?.remove();
    S.marker = null;
    S.lastPos = S.lastGood = null;
    if (reason !== 'replaced') storageRemove(STORE_KEY);
    $('chk-simulate').checked = false;
    show($('share-active'), false);
    show($('share-setup'), true);
    setWarn('');
    renderBanner();
    if (END_MESSAGES[reason]) toast(END_MESSAGES[reason]);
  }

  // ------------------------------------------------------------ eventos de UI
  const linkFor = (code) => `${location.origin}${location.pathname}?code=${code}`;
  const inviteText = () =>
    `${S.session.name || 'Alguém'} está compartilhando a localização em tempo real (RadarLive).\nCódigo: ${S.session.code}\n${linkFor(S.session.code)}`;

  $('btn-start-share').addEventListener('click', start);
  $('btn-stop-share').addEventListener('click', () => finish('stopped'));
  $('btn-banner-stop').addEventListener('click', () => finish('stopped'));

  $('btn-pause').addEventListener('click', () => {
    if (!S.session) return;
    S.paused = !S.paused;
    S.channel?.send({ type: S.paused ? 'pause' : 'resume' });
    S.marker?.setState(S.paused ? 'stale' : 'live');
    renderBanner();
    if (!S.paused) sendLast(true);
    toast(S.paused ? 'Compartilhamento pausado.' : 'Compartilhamento retomado.');
  });

  $('btn-copy-code').addEventListener('click', async () => {
    if (!S.session) return;
    toast((await copyText(S.session.code)) ? `Código copiado: ${S.session.code}` : 'Não foi possível copiar.');
  });
  $('btn-copy-link').addEventListener('click', async () => {
    if (!S.session) return;
    toast((await copyText(linkFor(S.session.code))) ? 'Link direto copiado!' : 'Não foi possível copiar.');
  });

  if (navigator.share) {
    show($('btn-native-share'), true);
    $('btn-native-share').addEventListener('click', async () => {
      if (!S.session) return;
      try { await navigator.share({ title: 'RadarLive', text: inviteText() }); } catch { /* cancelado */ }
    });
  }
  $('btn-whatsapp').addEventListener('click', () => {
    if (!S.session) return;
    window.open(`https://wa.me/?text=${encodeURIComponent(inviteText())}`, '_blank', 'noopener');
  });

  confirmTap($('btn-sos'), 'Toque de novo para enviar SOS', () => {
    if (!S.session || !S.channel) return;
    const p = S.lastPos;
    S.channel.send({ type: 'sos', lat: p?.lat ?? null, lng: p?.lng ?? null });
    toast('Alerta SOS enviado para quem está acompanhando.', 4000);
  });

  confirmTap($('btn-regen'), 'Toque de novo: revogar e criar outro', async () => {
    if (!S.session) return;
    finish('regenerated');
    await start();
  });

  $('chk-simulate').addEventListener('change', (e) => (e.target.checked ? startSim() : stopSim()));

  // ------------------------------------------------------------ retomada após recarregar a página
  const saved = storageGetJson(STORE_KEY);
  if (saved && saved.code && saved.token && (saved.expiresAt == null || saved.expiresAt > Date.now())) {
    begin(saved, true);
  } else if (saved) {
    storageRemove(STORE_KEY);
  }

  return {
    isSharing: () => !!S.session,
    getFocus: () => S.marker?.getLatLng() ?? null,
  };
}
