import { LocalProvider, WsProvider } from './sync.js';
import { createMap } from './map.js';
import { initShare } from './share.js';
import { initTrack } from './track.js';
import { unlockAudio } from './alerts.js';
import { normalizeCode } from './geo.js';
import { $, show, toast } from './ui.js';

const L = window.L;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WAKE_TIMEOUT_MS = 120_000;

function useLocalProvider(why) {
  show($('mode-badge'), true);
  toast(why, 6000);
  return new LocalProvider();
}

/**
 * Escolhe como sincronizar. NUNCA cai no modo local só porque o servidor demorou:
 * hospedagens gratuitas "dormem" e levam cerca de 1 minuto para acordar. Nesse caso esperamos
 * (com aviso na tela), porque um código gerado em modo local não existe para os outros aparelhos.
 */
async function chooseProvider() {
  if (new URLSearchParams(location.search).get('sync') === 'local') {
    return useLocalProvider('Modo local: só funciona entre abas deste navegador.');
  }
  const ws = new WsProvider();
  const note = $('wake-note');
  const started = Date.now();
  for (;;) {
    const probe = await ws.probe();
    if (probe.state === 'ok') {
      show(note, false);
      if (!probe.websocket) {
        toast('O servidor não tem suporte a WebSocket (instale uvicorn[standard]).', 9000);
      }
      return ws;
    }
    if (probe.state === 'missing') {
      show(note, false);
      return useLocalProvider('Sem servidor nesta hospedagem: modo local (só abas deste navegador).');
    }
    const secs = Math.round((Date.now() - started) / 1000);
    if (secs * 1000 > WAKE_TIMEOUT_MS) {
      note.classList.add('error');
      note.textContent = 'Não consegui falar com o servidor. Verifique a internet e recarregue a página.';
      show(note, true);
      return ws; // o app abre mesmo assim; criar código/rastrear vai mostrar erro claro
    }
    note.classList.remove('error');
    note.textContent = `Acordando o servidor… (${secs}s). No plano gratuito isso pode levar cerca de 1 minuto.`;
    show(note, true);
    await sleep(3000);
  }
}

async function main() {
  const { map, toggleTiles } = createMap('map'); // o mapa aparece enquanto o servidor acorda
  const provider = await chooseProvider();
  let mode = 'share';
  let myCoords = null;
  const follow = { on: true };
  const focusFns = { share: () => null, track: () => null };

  // Centraliza um ponto na parte VISÍVEL do mapa (acima do painel, abaixo da barra do topo).
  function focusOn(ll, zoom) {
    const z = zoom ?? map.getZoom();
    const panel = document.querySelector('.card-panel:not(.hidden)');
    const panelH = panel ? panel.offsetHeight + 20 : 0;
    const dy = (panelH - 76) / 2;
    const target = map.project(ll, z).add([0, dy]);
    map.setView(map.unproject(target, z), z);
  }

  // Enquadra vários pontos na parte visível do mapa (sem ficar embaixo do painel ou dos botões).
  function fitPoints(points) {
    const panel = document.querySelector('.card-panel:not(.hidden)');
    const panelH = panel ? panel.offsetHeight + 20 : 0;
    map.fitBounds(L.latLngBounds(points), {
      paddingTopLeft: [50, 96],
      paddingBottomRight: [70, panelH + 24],
      maxZoom: 17,
    });
  }

  const myCoordsListeners = [];

  const ctx = {
    map,
    focusOn,
    fitPoints,
    setFollow: (on) => setFollow(on),
    onMyCoords: (fn) => myCoordsListeners.push(fn),
    provider,
    follow,
    mode: () => mode,
    isSharing: () => share.isSharing(),
    getMyCoords: () => myCoords,
    setMyCoords: (c) => { myCoords = c; myCoordsListeners.forEach((fn) => fn(c)); },
  };

  const share = initShare(ctx);
  const track = initTrack(ctx);
  focusFns.share = share.getFocus;
  focusFns.track = track.getFocus;

  // --- abas
  function switchTab(next) {
    mode = next;
    $('tab-share').classList.toggle('active', next === 'share');
    $('tab-track').classList.toggle('active', next === 'track');
    $('tab-share').setAttribute('aria-selected', String(next === 'share'));
    $('tab-track').setAttribute('aria-selected', String(next === 'track'));
    show($('panel-share'), next === 'share');
    show($('panel-track'), next === 'track');
  }
  $('tab-share').addEventListener('click', () => switchTab('share'));
  $('tab-track').addEventListener('click', () => switchTab('track'));

  // --- botão "Seguir": liga/desliga o acompanhamento automático da câmera
  function setFollow(on) {
    follow.on = on;
    $('btn-follow').classList.toggle('on', on);
    $('btn-follow').setAttribute('aria-pressed', String(on));
  }
  setFollow(true);
  $('btn-follow').addEventListener('click', () => {
    setFollow(!follow.on);
    if (follow.on) {
      const ll = focusFns[mode]();
      if (ll) focusOn(ll);
    }
  });
  map.on('dragstart', () => setFollow(false)); // se o usuário arrastar o mapa, para de seguir

  // --- minimizar/expandir painéis
  document.querySelectorAll('.collapse-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const panel = btn.closest('.card-panel');
      const collapsed = panel.classList.toggle('collapsed');
      btn.textContent = collapsed ? '▴' : '▾';
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.setAttribute('aria-label', collapsed ? 'Expandir painel' : 'Minimizar painel');
    });
  });

  // --- estilo do mapa
  $('btn-tiles').addEventListener('click', () => toast(`Mapa: ${toggleTiles()}`, 1800));

  // --- instalar como app (PWA)
  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
    show($('btn-install'), true);
  });
  $('btn-install').addEventListener('click', async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice.catch(() => {});
    installEvent = null;
    show($('btn-install'), false);
  });

  // O navegador só libera áudio depois de um toque do usuário.
  window.addEventListener('pointerdown', unlockAudio, { once: true });

  // --- ?code=XXXXXX abre direto a aba Rastrear
  const urlCode = normalizeCode(new URLSearchParams(location.search).get('code'));
  if (urlCode) {
    switchTab('track');
    $('input-code').value = urlCode;
    if (track.start(urlCode)) history.replaceState(null, '', location.pathname); // tira o código da barra de endereço
  } else {
    track.resumeSaved();
    if (track.isTracking() && !share.isSharing()) switchTab('track');
  }

  // --- service worker
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  window.__radarliveReady = true; // boot-check.js usa isto para saber que o app iniciou
}

main();
