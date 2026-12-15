// Lado de quem ACOMPANHA a localização.
import { CONFIG } from './config.js';
import { $, show, toast, storageGet, storageSet, storageRemove, download } from './ui.js';
import { PersonMarker } from './map.js';
import { formatAgo, formatDistance, formatDuration, haversine, normalizeCode, toGpx } from './geo.js';
import { alertUser, askNotificationPermission } from './alerts.js';
import { fetchRoute } from './route.js';

const L = window.L;
const STORE_KEY = 'radarlive.track';

const STATUS = {
  live:         { text: '● AO VIVO',        cls: 'live' },
  nosignal:     { text: '● SEM SINAL',      cls: 'warn' },
  paused:       { text: '❚❚ PAUSADO',       cls: 'idle' },
  offline:      { text: '● OFFLINE',        cls: 'warn' },
  waiting:      { text: '● AGUARDANDO GPS', cls: 'idle' },
  connecting:   { text: '● CONECTANDO',     cls: 'idle' },
  reconnecting: { text: '● RECONECTANDO',   cls: 'warn' },
  ended:        { text: '■ ENCERRADO',      cls: 'bad' },
};

const END_REASONS = {
  stopped: 'A pessoa encerrou o compartilhamento.',
  expired: 'O tempo do código acabou.',
  idle: 'Encerrado por inatividade.',
};

export function initTrack(ctx) {
  const { map } = ctx;
  const T = {
    code: null, channel: null, tick: null,
    conn: 'closed', retries: 0, online: false, paused: false, ended: false, endReason: '',
    name: 'Usuário', offset: 0,
    last: null, lastTs: 0,
    trail: [], marker: null, line: null, meMarker: null, meWatch: null, me: null, meError: null,
    sos: null,
    lowAlerted: false,
    routeOn: false, route: { line: null, at: 0, from: null, to: null, ctl: null },
    geo: { center: null, radius: 300, circle: null, inside: null, picking: false },
  };

  const serverNow = () => Date.now() + T.offset;

  // ------------------------------------------------------------ status
  function computeStatus() {
    if (T.ended) return 'ended';
    if (T.conn === 'reconnecting') return 'reconnecting';
    if (T.conn !== 'online') return 'connecting';
    if (T.paused) return 'paused';
    if (!T.online && T.last) return 'offline';
    if (!T.last) return 'waiting';
    if (serverNow() - T.last.ts > CONFIG.STALE_AFTER_MS) return 'nosignal';
    return 'live';
  }

  function render() {
    if (!T.code) return;
    const st = computeStatus();
    const pill = $('track-status');
    pill.textContent = STATUS[st].text;
    pill.className = `status-pill ${STATUS[st].cls}`;
    $('target-name').textContent = T.name;
    $('target-sim').classList.toggle('hidden', !T.last?.sim);

    const line = $('track-updated');
    if (T.ended) {
      line.textContent = END_REASONS[T.endReason] || 'Compartilhamento encerrado.';
    } else if (T.conn !== 'online' && T.retries >= 2) {
      line.textContent = `Sem conexão com o servidor (tentativa ${T.retries}). Se ele estava "dormindo", aguarde cerca de 1 minuto.`;
    } else if (T.last) {
      const age = serverNow() - T.last.ts;
      const t = new Date(T.last.ts).toLocaleTimeString();
      line.textContent = `Último sinal há ${formatAgo(age)} (${t})` + (T.last.accuracy ? ` · ±${T.last.accuracy} m` : '');
    } else {
      line.textContent = 'Aguardando sinal GPS...';
    }

    if (T.marker) T.marker.setState(T.sos ? 'sos' : st === 'live' ? 'live' : 'stale');

    const p = T.last;
    $('track-speed').textContent = !p || p.speed == null ? '--' : `${Math.round(p.speed)} km/h`;
    $('track-bat').textContent = !p || p.battery == null ? '--%' : `${p.battery}%${p.charging ? ' ⚡' : ''}`;
    $('track-dist').textContent = p && T.me
      ? formatDistance(haversine(T.me.lat, T.me.lng, p.lat, p.lng))
      : p ? 'Ative o GPS' : '--';
  }

  // ------------------------------------------------------------ posição recebida
  function onPos(m, { initial = false } = {}) {
    if (!m || m.ts <= T.lastTs) return; // descarta repetidas/antigas (corrige trajeto duplicado)
    T.lastTs = m.ts;
    T.last = m;

    const first = !T.marker;
    if (first) T.marker = new PersonMarker(map, 'target', T.name);
    T.marker.update(m);

    const lastPt = T.trail[T.trail.length - 1];
    if (!lastPt || haversine(lastPt.lat, lastPt.lng, m.lat, m.lng) >= CONFIG.TRAIL_MIN_MOVE_M) {
      T.trail.push({ lat: m.lat, lng: m.lng, ts: m.ts });
      if (T.trail.length > CONFIG.MAX_TRAIL_POINTS) T.trail.shift();
      const latlngs = T.trail.map((p) => [p.lat, p.lng]);
      if (!T.line) T.line = L.polyline(latlngs, { color: '#3b82f6', weight: 4, opacity: 0.8 }).addTo(map);
      else T.line.setLatLngs(latlngs);
    }

    if (first) ctx.focusOn([m.lat, m.lng], 16);
    else if (ctx.follow.on && ctx.mode() === 'track') ctx.focusOn([m.lat, m.lng]);

    if (!initial) {
      checkBattery(m);
      checkGeofence(m);
    } else {
      evaluateGeofence(m, true);
    }
    maybeRoute();
    render();
  }

  function checkBattery(m) {
    if (m.battery == null) return;
    if (m.battery <= CONFIG.LOW_BATTERY && !m.charging && !T.lowAlerted) {
      T.lowAlerted = true;
      alertUser({ title: 'Bateria baixa', body: `${T.name} está com ${m.battery}% de bateria.` });
      toast(`🔋 ${T.name} está com ${m.battery}% de bateria`, 5000);
    } else if (m.battery > CONFIG.LOW_BATTERY + 5 || m.charging) {
      T.lowAlerted = false;
    }
  }

  // ------------------------------------------------------------ área (geofence)
  function evaluateGeofence(m, silent) {
    const g = T.geo;
    if (!g.center) return;
    const inside = haversine(g.center.lat, g.center.lng, m.lat, m.lng) <= g.radius;
    if (g.inside !== null && inside !== g.inside && !silent) {
      const msg = `${T.name} ${inside ? 'entrou na' : 'saiu da'} área`;
      alertUser({ title: 'RadarLive', body: msg, urgent: false });
      toast(`📍 ${msg}`, 5000);
    }
    g.inside = inside;
  }
  const checkGeofence = (m) => evaluateGeofence(m, false);

  function setGeofence(center) {
    const g = T.geo;
    g.center = center;
    g.inside = null;
    g.radius = parseInt($('geo-radius').value, 10);
    if (g.circle) map.removeLayer(g.circle);
    g.circle = L.circle([center.lat, center.lng], {
      radius: g.radius, color: '#a855f7', weight: 2, dashArray: '6 6', fillOpacity: 0.08, interactive: false,
    }).addTo(map);
    if (T.last) evaluateGeofence(T.last, true);
    askNotificationPermission();
    show($('btn-geo-clear'), true);
    toast('Área definida. Você será avisado quando a pessoa entrar ou sair.', 4000);
  }

  function clearGeofence() {
    const g = T.geo;
    if (g.circle) map.removeLayer(g.circle);
    g.circle = null; g.center = null; g.inside = null; g.picking = false;
    show($('btn-geo-clear'), false);
  }

  $('btn-geofence').addEventListener('click', () => {
    const box = $('geofence-box');
    show(box, box.classList.contains('hidden'));
  });
  $('geo-radius').addEventListener('change', () => {
    if (!T.geo.center) return;
    T.geo.radius = parseInt($('geo-radius').value, 10);
    T.geo.circle.setRadius(T.geo.radius);
    T.geo.inside = null;
    if (T.last) evaluateGeofence(T.last, true);
  });
  $('btn-geo-me').addEventListener('click', () => {
    if (!T.me) { toast('Ative o GPS do aparelho para usar sua posição.'); return; }
    setGeofence({ lat: T.me.lat, lng: T.me.lng });
  });
  $('btn-geo-map').addEventListener('click', () => {
    T.geo.picking = true;
    toast('Toque no mapa para definir o centro da área.', 4000);
  });
  $('btn-geo-clear').addEventListener('click', clearGeofence);
  map.on('click', (e) => {
    if (!T.geo.picking) return;
    T.geo.picking = false;
    setGeofence({ lat: e.latlng.lat, lng: e.latlng.lng });
  });

  // ------------------------------------------------------------ rota e ETA
  const noGpsMessage = () => (T.meError === 'denied'
    ? 'Libere a localização do navegador para ver a rota até a pessoa.'
    : 'Aguardando o GPS do seu aparelho para traçar a rota…');

  function drawRouteLine(coords, dashed) {
    const style = dashed
      ? { color: '#f59e0b', weight: 4, opacity: 0.9, dashArray: '8 10' }
      : { color: '#f59e0b', weight: 5, opacity: 0.9, dashArray: null };
    const r = T.route;
    if (r.line) { r.line.setLatLngs(coords); r.line.setStyle(style); }
    else r.line = L.polyline(coords, style).addTo(map);
  }

  /** Enquadra no mapa você, a pessoa e a rota inteira (acima do painel). */
  function fitBoth() {
    const pts = [];
    if (T.me) pts.push([T.me.lat, T.me.lng]);
    if (T.last) pts.push([T.last.lat, T.last.lng]);
    if (pts.length === 0) { toast('Aguardando a posição da pessoa.'); return; }
    if (pts.length === 1) { ctx.focusOn(pts[0], Math.max(map.getZoom(), 16)); return; }
    if (T.route.line) T.route.line.getLatLngs().forEach((p) => pts.push([p.lat, p.lng]));
    ctx.setFollow(false); // senão a câmera voltaria a seguir só a pessoa
    ctx.fitPoints(pts);
  }

  function autoFit() {
    if (T.route.fitted) return;
    T.route.fitted = true;
    fitBoth();
  }

  async function maybeRoute(force = false) {
    if (!T.routeOn) return;
    const eta = $('track-eta');
    if (!T.last) { eta.textContent = 'Aguardando a posição da pessoa…'; return; }
    if (!T.me) { eta.textContent = noGpsMessage(); return; }
    const r = T.route;
    const to = { lat: T.last.lat, lng: T.last.lng };
    const moved = !r.from || haversine(r.from.lat, r.from.lng, T.me.lat, T.me.lng) > CONFIG.ROUTE_MIN_MOVE_M ||
      haversine(r.to.lat, r.to.lng, to.lat, to.lng) > CONFIG.ROUTE_MIN_MOVE_M;
    if (!force && (!moved || Date.now() - r.at < CONFIG.ROUTE_REFRESH_MS)) return;
    r.at = Date.now();
    r.from = { ...T.me };
    r.to = to;
    r.ctl?.abort();
    r.ctl = new AbortController();
    if (!r.line) eta.textContent = 'Calculando rota…';
    try {
      const res = await fetchRoute(T.me, to, r.ctl.signal);
      if (!T.routeOn) return;
      drawRouteLine(res.coords, false);
      eta.textContent = `🚗 ${formatDistance(res.distance)} · ~${formatDuration(res.duration)}`;
      autoFit();
    } catch (e) {
      if (e.name === 'AbortError' || !T.routeOn) return;
      // Sem serviço de rotas: pelo menos uma linha reta entre vocês dois.
      drawRouteLine([[T.me.lat, T.me.lng], [to.lat, to.lng]], true);
      eta.textContent = `📏 Em linha reta: ${formatDistance(haversine(T.me.lat, T.me.lng, to.lat, to.lng))} (rota pelas ruas indisponível)`;
      autoFit();
    }
  }

  function setRoute(on) {
    T.routeOn = on;
    $('btn-route').textContent = on ? 'Ocultar rota' : 'Rota';
    show($('track-eta'), on);
    if (on) {
      maybeRoute(true);
    } else {
      T.route.ctl?.abort();
      if (T.route.line) map.removeLayer(T.route.line);
      T.route = { line: null, at: 0, from: null, to: null, ctl: null, fitted: false };
    }
  }
  $('btn-route').addEventListener('click', () => setRoute(!T.routeOn));
  $('btn-fit').addEventListener('click', fitBoth);
  $('btn-navigate').addEventListener('click', () => {
    if (!T.last) { toast('Aguardando a posição da pessoa.'); return; }
    // Abre o app de mapas do aparelho com navegação até a pessoa (origem = onde você está).
    const url = `https://www.google.com/maps/dir/?api=1&destination=${T.last.lat},${T.last.lng}&travelmode=driving`;
    window.open(url, '_blank', 'noopener');
  });

  // ------------------------------------------------------------ SOS
  function onSos(m) {
    T.sos = m;
    $('sos-text').textContent = `🆘 ${T.name} enviou um alerta de SOS!`;
    show($('sos-banner'), true);
    alertUser({ title: '🆘 SOS — RadarLive', body: `${T.name} pediu ajuda.`, urgent: true });
    focusSos();
    render();
  }
  function focusSos() {
    const p = T.sos?.lat != null ? T.sos : T.last;
    if (p) ctx.focusOn([p.lat, p.lng], Math.max(map.getZoom(), 16));
  }
  $('btn-sos-view').addEventListener('click', focusSos);
  $('btn-sos-dismiss').addEventListener('click', () => {
    T.sos = null;
    show($('sos-banner'), false);
    render();
  });

  // ------------------------------------------------------------ minha posição (distância/rota)
  function watchMe() {
    T.meError = null;
    if (!('geolocation' in navigator)) { T.meError = 'unavailable'; return; }
    if (ctx.isSharing()) return; // o GPS já é lido pelo compartilhamento (e atualiza T.me)
    T.meWatch = navigator.geolocation.watchPosition(
      (pos) => {
        T.meError = null;
        const me = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        if (!T.meMarker) T.meMarker = new PersonMarker(map, 'me', 'Você');
        T.meMarker.update({ ...me, accuracy: pos.coords.accuracy });
        ctx.setMyCoords(me); // o ouvinte abaixo atualiza T.me, a rota e a distância
      },
      (err) => {
        T.meError = err.code === 1 ? 'denied' : 'unavailable';
        maybeRoute();
        render();
      },
      { enableHighAccuracy: false, maximumAge: 5000, timeout: 20_000 },
    );
  }

  // Qualquer leitura de GPS do aparelho (rastreio ou compartilhamento) atualiza distância e rota.
  ctx.onMyCoords((c) => {
    T.me = c;
    if (!T.code) return;
    maybeRoute();
    render();
  });

  // ------------------------------------------------------------ ciclo de vida
  function start(rawCode, { silent = false } = {}) {
    const code = normalizeCode(rawCode);
    if (!CONFIG.CODE_RE.test(code)) {
      if (!silent) toast('Digite um código válido (6 caracteres).');
      return false;
    }
    leave({ quiet: true });
    T.code = code;
    T.ended = false;
    T.conn = 'connecting';
    $('tracking-code-badge').textContent = code;
    show($('track-setup'), false);
    show($('track-active'), true);
    storageSet(STORE_KEY, code);

    T.me = ctx.getMyCoords();
    watchMe();

    const ch = ctx.provider.trackerChannel(code);
    T.channel = ch;
    ch.on('status', (st) => { T.conn = st; if (st === 'online') T.retries = 0; render(); });
    ch.on('retry', ({ attempt }) => { T.retries = attempt; render(); });
    ch.on('hello', (m) => {
      if (m.server_time) T.offset = m.server_time - Date.now();
      T.name = m.name || 'Usuário';
      T.marker?.setLabel(T.name);
      T.paused = !!m.paused;
      T.online = m.online !== false;
      if (m.last) onPos(m.last, { initial: true });
      render();
    });
    ch.on('pos', (m) => { T.online = true; onPos(m); });
    ch.on('paused', () => { T.paused = true; render(); });
    ch.on('resumed', () => { T.paused = false; render(); });
    ch.on('presence', (m) => { T.online = !!m.online; render(); });
    ch.on('sos', onSos);
    ch.on('ended', (m) => {
      T.ended = true;
      T.endReason = m.reason;
      storageRemove(STORE_KEY); // recarregar a página não reabre um código já encerrado
      ch.close();
      render();
    });
    ch.on('fatal', ({ code: c }) => {
      const msg = {
        4404: 'Código não encontrado. Confira se digitou certo ou peça para a pessoa gerar um código novo.',
        4429: 'Muitas tentativas. Aguarde um minuto.',
        4403: 'Essa sessão já tem o máximo de pessoas acompanhando.',
      }[c] || 'Não foi possível acompanhar esse código.';
      leave({ quiet: true });
      toast(msg, 4500);
    });
    ch.open();
    setRoute(true); // a rota até a pessoa aparece sozinha assim que as duas posições existirem

    T.tick = setInterval(render, 1000);
    render();
    return true;
  }

  function leave({ quiet = false } = {}) {
    if (!T.code && !quiet) return;
    T.channel?.close();
    T.channel = null;
    clearInterval(T.tick);
    if (T.meWatch !== null) navigator.geolocation.clearWatch(T.meWatch);
    T.meWatch = null;
    setRoute(false);
    clearGeofence();
    show($('geofence-box'), false);
    T.marker?.remove();
    T.meMarker?.remove();
    if (T.line) map.removeLayer(T.line);
    Object.assign(T, {
      code: null, marker: null, meMarker: null, line: null, trail: [], last: null, lastTs: 0,
      sos: null, ended: false, online: false, paused: false, lowAlerted: false, conn: 'closed',
    });
    show($('sos-banner'), false);
    show($('track-active'), false);
    show($('track-setup'), true);
    storageRemove(STORE_KEY);
  }

  // ------------------------------------------------------------ eventos de UI
  $('btn-start-track').addEventListener('click', () => start($('input-code').value));
  $('input-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') start($('input-code').value); });
  $('btn-center-target').addEventListener('click', () => {
    const ll = T.marker?.getLatLng();
    if (ll) ctx.focusOn(ll, Math.max(map.getZoom(), 16));
  });
  $('btn-stop-track').addEventListener('click', () => leave());
  $('btn-gpx').addEventListener('click', () => {
    if (T.trail.length < 2) { toast('Ainda não há trajeto suficiente para exportar.'); return; }
    download(`radarlive-${T.code}.gpx`, toGpx(T.trail, `RadarLive ${T.name} ${T.code}`));
  });

  // retomada ao recarregar
  const savedCode = storageGet(STORE_KEY);

  return {
    start,
    resumeSaved: () => { if (savedCode) start(savedCode, { silent: true }); },
    isTracking: () => !!T.code,
    getFocus: () => T.marker?.getLatLng() ?? null,
  };
}
