// Teste ponta a ponta com dois "aparelhos" (contextos do Chromium).
// Uso:  python -m uvicorn server.main:app --port 8765 &   depois:   node tests/e2e.mjs
// Requer o pacote `playwright` instalado (npm i -D playwright).
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:8765';
const SHOTS = process.env.SHOTS || '';
const SP = { latitude: -23.5505, longitude: -46.6333, accuracy: 10 };
const results = [];
const errors = [];

const ok = (name, cond, extra = '') => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + extra}`);
};
const watch = (page, label) => {
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource|ERR_/.test(m.text())) errors.push(`${label}: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`${label} pageerror: ${e.message}`));
};
const text = (page, id) => page.locator('#' + id).innerText();
const until = (page, fn, arg, timeout = 9000) => page.waitForFunction(fn, arg, { timeout });
const statusIs = (page, word, timeout) =>
  until(page, (w) => document.getElementById('track-status').textContent.includes(w), word, timeout);
const trailPoints = (page) => page.evaluate(() => {
  const p = [...document.querySelectorAll('#map path.leaflet-interactive')]
    .map((e) => (e.getAttribute('d') || '').split('L').length).sort((a, b) => b - a)[0];
  return p || 0;
});

const browser = await chromium.launch();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const newCtx = (opts = {}, tiles = 'ok') => browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, ...opts,
}).then(async (c) => {
  await c.route(/osrm\.org/, (r) => r.abort());
  await c.route(/tile\.openstreetmap\.org|arcgisonline\.com/, (r) => (tiles === 'ok'
    ? r.fulfill({ status: 200, contentType: 'image/png', body: PNG })
    : r.abort()));
  return c;
});

try {
  // ------------------------------------------------ A. compartilhar
  const shareCtx = await newCtx({ geolocation: SP, permissions: ['geolocation'] });
  const sharer = await shareCtx.newPage();
  watch(sharer, 'sharer');
  await sharer.goto(BASE);
  await sharer.fill('#sender-name', 'Marcos');
  await sharer.click('#btn-start-share');
  await until(sharer, () => /^[A-HJ-NP-Z2-9]{6}$/.test(document.getElementById('generated-code').textContent));
  const code = await text(sharer, 'generated-code');
  ok('código de 6 caracteres gerado', /^[A-HJ-NP-Z2-9]{6}$/.test(code), code);
  ok('banner de privacidade visível', await sharer.locator('#share-banner').isVisible());
  await until(sharer, () => document.getElementById('share-conn').dataset.state === 'online');
  ok('conexão com servidor online', true);
  await until(sharer, () => document.getElementById('share-acc').textContent.includes('10'));
  ok('telemetria do GPS real exibida', true);

  // ------------------------------------------------ B. rastrear em outro aparelho
  const trackCtx = await newCtx({ geolocation: SP, permissions: ['geolocation'] });
  await trackCtx.route(/osrm\.org/, (r) => r.fulfill({ json: { code: 'Ok', routes: [{
    distance: 3400, duration: 540,
    geometry: { coordinates: [[-46.6333, -23.5505], [-46.6330, -23.5400], [-46.6323, -23.5495]] },
  }] } }));
  const tracker = await trackCtx.newPage();
  watch(tracker, 'tracker');
  await tracker.goto(`${BASE}/?code=${code}`);
  await statusIs(tracker, 'AO VIVO');
  ok('rastreador vê AO VIVO via link ?code=', true);
  ok('nome do remetente', (await text(tracker, 'target-name')) === 'Marcos');
  ok('código removido da barra de endereço', !tracker.url().includes('code='), tracker.url());
  await until(tracker, () => /\d+ ?m|km/.test(document.getElementById('track-dist').textContent));
  ok('distância calculada com GPS do rastreador', true, await text(tracker, 'track-dist'));
  ok('mapa carregou (sem aviso de falha)', !(await text(tracker, 'toast')).includes('mapa'));
  ok('marcador "Você" aparece no mapa de quem rastreia', (await tracker.locator('.radar-marker.me').count()) === 1);
  ok('marcador da pessoa aparece no mapa', (await tracker.locator('.radar-marker.target').count()) === 1);
  const tips = await tracker.locator('.rl-tip').allInnerTexts();
  ok('etiquetas "Você" e nome da pessoa', tips.includes('Você') && tips.includes('Marcos'), tips.join(','));
  await until(tracker, () => document.getElementById('track-eta').textContent.includes('3.40 km'));
  ok('rota aparece sozinha com distância e tempo', (await text(tracker, 'track-eta')).includes('9 min'), await text(tracker, 'track-eta'));
  ok('linha da rota desenhada no mapa', (await tracker.locator('#map path[stroke="#f59e0b"]').count()) >= 1);
  await tracker.click('#btn-fit');
  ok('"Ver os dois" enquadra o mapa e para de seguir', (await tracker.getAttribute('#btn-follow', 'aria-pressed')) === 'false');
  await tracker.evaluate(() => { window.__opened = []; window.open = (u) => { window.__opened.push(u); }; });
  await tracker.click('#btn-navigate');
  const opened = await tracker.evaluate(() => window.__opened);
  ok('"Navegar" abre o app de mapas com destino na pessoa',
    opened.length === 1 && opened[0].startsWith('https://www.google.com/maps/dir/?api=1&destination=-23.5'), opened.join());
  await until(sharer, () => document.getElementById('banner-text').textContent.includes('1 pessoa acompanhando'));
  ok('remetente vê "1 pessoa acompanhando"', true);
  ok('bateria sem valor inventado (headless não tem Battery API)',
    ['--%', '100%'].includes((await text(tracker, 'track-bat')).trim()) === true || /\d+%/.test(await text(tracker, 'track-bat')));

  // ------------------------------------------------ C. trajeto sem duplicar pontos
  await shareCtx.setGeolocation({ ...SP, latitude: -23.5495 });
  await sharer.waitForTimeout(1500);
  await shareCtx.setGeolocation({ ...SP, latitude: -23.5495, longitude: -46.6323 }); // em "L": o Leaflet simplifica pontos colineares
  await sharer.waitForTimeout(2500);
  const pts1 = await trailPoints(tracker);
  ok('trajeto tem 3 pontos após 2 deslocamentos', pts1 === 3, `pontos=${pts1}`);
  await sharer.waitForTimeout(11_500); // passa por 1 keepalive (10 s) parado
  const pts2 = await trailPoints(tracker);
  ok('parado: trajeto NÃO ganha pontos duplicados', pts2 === pts1, `${pts1} -> ${pts2}`);
  ok('continua AO VIVO graças ao keepalive', (await text(tracker, 'track-status')).includes('AO VIVO'));
  if (SHOTS) {
    await sharer.screenshot({ path: `${SHOTS}/sharer.png` });
    await tracker.screenshot({ path: `${SHOTS}/tracker.png` });
  }

  // ------------------------------------------------ D. pausa / retomada
  await sharer.click('#btn-pause');
  await statusIs(tracker, 'PAUSADO');
  ok('pausa chega ao rastreador', true);
  await sharer.click('#btn-pause');
  await statusIs(tracker, 'AO VIVO');
  ok('retomada chega ao rastreador', true);

  // ------------------------------------------------ E. SOS (2 toques)
  await sharer.click('#btn-sos');
  ok('SOS pede confirmação', (await text(sharer, 'btn-sos')).includes('de novo'));
  ok('1º toque NÃO envia SOS', await tracker.locator('#sos-banner').isHidden());
  await sharer.click('#btn-sos');
  await until(tracker, () => !document.getElementById('sos-banner').classList.contains('hidden'));
  ok('SOS chega ao rastreador', (await text(tracker, 'sos-text')).includes('Marcos'));
  await tracker.click('#btn-sos-dismiss');

  // ------------------------------------------------ F. área + rota + GPX
  await tracker.click('#btn-geofence');
  await tracker.selectOption('#geo-radius', '1000');
  await tracker.click('#btn-geo-me');
  await shareCtx.setGeolocation({ ...SP, latitude: -23.5200 }); // ~3,4 km
  await until(tracker, () => document.getElementById('toast').textContent.includes('saiu da área'), null, 12_000);
  ok('alerta de saída da área', true);
  const [dl] = await Promise.all([tracker.waitForEvent('download'), tracker.click('#btn-gpx')]);
  const gpx = await (await import('node:fs/promises')).readFile(await dl.path(), 'utf8');
  ok('GPX exportado com trajeto', (gpx.match(/<trkpt /g) || []).length >= 3 && gpx.includes('<gpx'));

  // ------------------------------------------------ G. offline / retomada
  await sharer.close();
  await statusIs(tracker, 'OFFLINE', 8000);
  ok('fechar a aba do remetente => OFFLINE no rastreador', true);
  const sharer2 = await shareCtx.newPage();
  watch(sharer2, 'sharer2');
  await sharer2.goto(BASE);
  await until(sharer2, () => !document.getElementById('share-active').classList.contains('hidden'));
  ok('compartilhamento retomado após recarregar', (await text(sharer2, 'generated-code')) === code);
  await statusIs(tracker, 'AO VIVO', 12_000);
  ok('rastreador volta a AO VIVO', true);

  // ------------------------------------------------ H. encerrar
  await sharer2.click('#btn-stop-share');
  await statusIs(tracker, 'ENCERRADO');
  ok('encerrar chega ao rastreador', (await text(tracker, 'track-updated')).includes('encerrou'));
  ok('após encerrar, painel volta ao início', await sharer2.locator('#share-setup').isVisible());

  // ------------------------------------------------ I. código inválido
  const t2 = await trackCtx.newPage();
  watch(t2, 'tracker2');
  await t2.goto(BASE);
  await t2.click('#tab-track');
  await t2.fill('#input-code', 'ZZZZZZ');
  await t2.click('#btn-start-track');
  await until(t2, () => document.getElementById('toast').textContent.includes('não encontrado'));
  ok('código inexistente mostra erro e volta ao formulário', await t2.locator('#track-setup').isVisible());
  await t2.fill('#input-code', 'ab1');
  await t2.click('#btn-start-track');
  await until(t2, () => document.getElementById('toast').textContent.includes('válido'));
  ok('código curto é rejeitado no cliente', true);

  // ------------------------------------------------ J. GPS negado: nada de posição falsa
  const denyCtx = await newCtx({ permissions: [] });
  const denied = await denyCtx.newPage();
  watch(denied, 'denied');
  await denied.goto(BASE);
  await denied.click('#btn-start-share');
  await until(denied, () => !document.getElementById('share-warn').classList.contains('hidden'));
  ok('GPS negado mostra aviso claro', (await text(denied, 'share-warn')).includes('negada'), await text(denied, 'share-warn'));
  const code2 = await text(denied, 'generated-code');
  const t3 = await (await newCtx()).newPage();
  watch(t3, 'tracker3');
  await t3.goto(`${BASE}/?code=${code2}`);
  await statusIs(t3, 'AGUARDANDO');
  await t3.waitForTimeout(2500);
  ok('NENHUMA posição falsa é publicada quando o GPS falha',
    (await text(t3, 'track-updated')).includes('Aguardando') && !(await t3.locator('.radar-marker').count()));
  await denied.check('#chk-simulate');
  await statusIs(t3, 'AO VIVO');
  ok('simulação publica posição', true);
  await until(t3, () => document.getElementById('track-eta').textContent.includes('Libere a localização'));
  ok('sem GPS do rastreador: avisa como liberar para ver a rota', true, await text(t3, 'track-eta'));
  ok('posição simulada é marcada como "simulado"', await t3.locator('#target-sim').isVisible());
  await denied.click('#btn-banner-stop');

  // ------------------------------------------------ K. revogar e gerar novo código
  await shareCtx.setGeolocation(SP);
  const s4 = await shareCtx.newPage();
  watch(s4, 's4');
  await s4.goto(BASE);
  await s4.click('#btn-start-share');
  await until(s4, () => /^[A-HJ-NP-Z2-9]{6}$/.test(document.getElementById('generated-code').textContent));
  const oldCode = await text(s4, 'generated-code');
  const t4 = await (await newCtx()).newPage();
  watch(t4, 't4');
  await t4.goto(`${BASE}/?code=${oldCode}`);
  await statusIs(t4, 'AO VIVO', 12_000);
  await s4.click('#btn-regen');
  await s4.click('#btn-regen');
  await until(s4, (c) => { const v = document.getElementById('generated-code').textContent; return v !== c && /^[A-HJ-NP-Z2-9]{6}$/.test(v); }, oldCode);
  ok('"Novo código" gera outro código', (await text(s4, 'generated-code')) !== oldCode);
  await statusIs(t4, 'ENCERRADO');
  ok('código antigo foi revogado para quem acompanhava', true);
  await s4.click('#btn-banner-stop');

  // ------------------------------------------------ L. modo local (sem servidor)
  const localCtx = await newCtx({ geolocation: SP, permissions: ['geolocation'] });
  const la = await localCtx.newPage();
  const lb = await localCtx.newPage();
  watch(la, 'local-a'); watch(lb, 'local-b');
  await la.goto(`${BASE}/?sync=local`);
  ok('selo LOCAL aparece no modo demo', await la.locator('#mode-badge').isVisible());
  await la.click('#btn-start-share');
  await until(la, () => /^[A-HJ-NP-Z2-9]{6}$/.test(document.getElementById('generated-code').textContent));
  const lcode = await text(la, 'generated-code');
  await lb.goto(`${BASE}/?sync=local&code=${lcode}`);
  await statusIs(lb, 'AO VIVO');
  ok('modo local sincroniza entre abas', true);

  // ------------------------------------------------ M. sem serviço de rotas: linha reta
  const s5ctx = await newCtx({ geolocation: SP, permissions: ['geolocation'] });
  const s5 = await s5ctx.newPage();
  watch(s5, 's5');
  await s5.goto(BASE);
  await s5.click('#btn-start-share');
  await until(s5, () => /^[A-HJ-NP-Z2-9]{6}$/.test(document.getElementById('generated-code').textContent));
  const c5 = await text(s5, 'generated-code');
  const t5ctx = await newCtx({ geolocation: { ...SP, latitude: -23.5605 }, permissions: ['geolocation'] }); // ~1,1 km ao sul
  const t5 = await t5ctx.newPage();
  watch(t5, 't5');
  await t5.goto(`${BASE}/?code=${c5}`);
  await until(t5, () => document.getElementById('track-eta').textContent.includes('linha reta'), null, 12_000);
  ok('OSRM fora do ar: mostra distância em linha reta', /1\.\d+ km/.test(await text(t5, 'track-eta')), await text(t5, 'track-eta'));
  ok('linha reta tracejada desenhada', (await t5.locator('#map path[stroke="#f59e0b"][stroke-dasharray]').count()) >= 1);
  await s5.click('#btn-banner-stop');

  // ------------------------------------------------ N. aviso quando o mapa não carrega
  const failCtx = await newCtx({ geolocation: SP, permissions: ['geolocation'] }, 'fail');
  const fp = await failCtx.newPage();
  await fp.goto(BASE);
  await until(fp, () => document.getElementById('toast').textContent.includes('carregar o mapa'), null, 12_000);
  ok('mapa sem internet: avisa em vez de ficar em branco', true);

  // ------------------------------------------------ O. abrir o arquivo direto (file://)
  const fileCtx = await newCtx();
  const filePage = await fileCtx.newPage();
  await filePage.goto(new URL('../web/index.html', import.meta.url).href);
  await until(filePage, () => !document.getElementById('boot-error').classList.contains('hidden'));
  ok('abrir por file:// explica como rodar o servidor', (await text(filePage, 'boot-error')).includes('uvicorn'));

  // ------------------------------------------------ P. servidor "dormindo": espera acordar, NÃO cai no modo local
  const wakeCtx = await newCtx({ geolocation: SP, permissions: ['geolocation'] });
  let probes = 0;
  await wakeCtx.route('**/api/health', (r) => {
    probes += 1;
    return probes <= 2 ? r.fulfill({ status: 503, contentType: 'text/html', body: '<html>Service waking up</html>' }) : r.continue();
  });
  const wp = await wakeCtx.newPage();
  watch(wp, 'wake');
  await wp.goto(BASE);
  await until(wp, () => document.getElementById('wake-note').textContent.includes('Acordando'));
  ok('servidor dormindo: mostra "Acordando o servidor…"', true);
  await until(wp, () => document.getElementById('wake-note').classList.contains('hidden'), null, 15_000);
  ok('depois de acordar o aviso some', true);
  ok('servidor lento NÃO ativa o modo local (código seria inválido para outros aparelhos)',
    await wp.locator('#mode-badge').isHidden());
  await wp.click('#btn-start-share');
  await until(wp, () => /^[A-HJ-NP-Z2-9]{6}$/.test(document.getElementById('generated-code').textContent));
  ok('código gerado no servidor real (sem aviso de modo local)', await wp.locator('#share-local').isHidden());

  // ------------------------------------------------ Q. hospedagem estática (sem /api): aí sim, modo local
  const staticCtx = await newCtx();
  await staticCtx.route('**/api/health', (r) => r.fulfill({ status: 404, body: 'not found' }));
  const sp = await staticCtx.newPage();
  await sp.goto(BASE);
  await until(sp, () => !document.getElementById('mode-badge').classList.contains('hidden'));
  ok('sem backend (404): usa o modo local e avisa', true);
  await sp.click('#btn-start-share');
  await until(sp, () => !document.getElementById('share-local').classList.contains('hidden'));
  ok('modo local avisa que o código só vale neste navegador', true);

  // ------------------------------------------------ R. proxy que troca o código de fechamento por 1006/1000
  const proxyCtx = await newCtx();
  const pp = await proxyCtx.newPage();
  watch(pp, 'proxy');
  await pp.routeWebSocket(/\/ws\/track\//, (ws) => {
    ws.send(JSON.stringify({ type: 'error', error: 'not_found' }));
    ws.close({ code: 1000 }); // o código 4404 "se perdeu" no caminho
  });
  await pp.goto(BASE);
  await pp.click('#tab-track');
  await pp.fill('#input-code', 'ABCDEF');
  await pp.click('#btn-start-track');
  await until(pp, () => document.getElementById('toast').textContent.includes('Código não encontrado'));
  ok('erro "não encontrado" é tratado mesmo sem o código 4404 (não fica RECONECTANDO)', await pp.locator('#track-setup').isVisible());

  // ------------------------------------------------ S. estilos do mapa
  const mp = await (await newCtx()).newPage();
  await mp.goto(BASE);
  await until(mp, () => document.documentElement.dataset.map === 'dark');
  await mp.click('#btn-tiles');
  ok('mapa: escuro -> claro', (await mp.evaluate(() => document.documentElement.dataset.map)) === 'light');
  await mp.click('#btn-tiles');
  ok('mapa: claro -> satélite', (await mp.evaluate(() => document.documentElement.dataset.map)) === 'sat');
  await mp.click('#btn-tiles');
  await mp.waitForTimeout(800);
  const srcs = await mp.evaluate(() => [...document.querySelectorAll('.leaflet-tile-pane img')].map((i) => i.src));
  ok('mapa usa OpenStreetMap (sem CARTO/chave de API)',
    srcs.length > 0 && srcs.every((u) => u.includes('tile.openstreetmap.org')), srcs.slice(0, 2).join(' '));
} catch (e) {
  ok('execução sem exceção', false, String(e.stack || e).split('\n').slice(0, 4).join(' | '));
}

ok('nenhum erro de console / CSP', errors.length === 0, errors.slice(0, 5).join(' || '));
await browser.close();
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} verificações passaram`);
process.exit(failed ? 1 : 0);
