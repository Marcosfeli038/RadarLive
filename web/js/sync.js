// Camada de sincronização. Dois provedores com a mesma interface:
//   WsProvider    -> servidor FastAPI (funciona entre aparelhos pela internet)
//   LocalProvider -> BroadcastChannel (só abas do mesmo navegador; usado como demo/fallback)
//
// Interface:
//   provider.kind                           'ws' | 'local'
//   await provider.health()                 -> bool
//   await provider.create({name, ttlMinutes}) -> {code, token, expiresAt}
//   await provider.end(code, token)
//   provider.senderChannel(code, token, {name}) -> Channel
//   provider.trackerChannel(code)               -> Channel
// Channel: .on(evento, fn) .open() .send(obj) .close()
//   eventos: status('connecting'|'online'|'reconnecting'|'closed'), hello, pos, paused, resumed,
//            presence, viewers, sos, ended, error, fatal

export class Emitter {
  constructor() { this._h = new Map(); }
  on(ev, fn) {
    if (!this._h.has(ev)) this._h.set(ev, []);
    this._h.get(ev).push(fn);
    return this;
  }
  emit(ev, data) {
    for (const fn of this._h.get(ev) || []) {
      try { fn(data); } catch (e) { console.error(e); }
    }
  }
}

const FATAL_CODES = new Set([4401, 4403, 4404, 4409, 4429]);
// Alguns proxies trocam o código de fechamento do WebSocket por 1006. O servidor também
// manda {"type":"error"} antes de fechar; usamos isso para decidir se é um erro definitivo.
const FATAL_ERRORS = { not_found: 4404, rate_limited: 4429, full: 4403 };
const HEARTBEAT_MS = 25_000;

const wsUrl = (path) =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;

class ReconnectingSocket extends Emitter {
  constructor(path, authMessage = null) {
    super();
    this.path = path;
    this.authMessage = authMessage;
    this.ws = null;
    this.closed = false;
    this.ended = false;
    this.fatalCode = null;
    this.attempt = 0;
    this.timer = null;
    this.heartbeat = null;
    this._onOnline = () => {
      if (!this.closed && !this.ended && !this.ws) {
        clearTimeout(this.timer);
        this.attempt = 0;
        this._connect();
      }
    };
  }

  open() {
    this.closed = false;
    window.addEventListener('online', this._onOnline);
    this._connect();
    return this;
  }

  _connect() {
    this.emit('status', this.attempt === 0 ? 'connecting' : 'reconnecting');
    let ws;
    try {
      ws = new WebSocket(wsUrl(this.path));
    } catch {
      this._retry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      if (this.authMessage) ws.send(JSON.stringify(this.authMessage));
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => this.send({ type: 'ping' }), HEARTBEAT_MS);
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'hello') this.emit('status', 'online');
      if (m.type === 'ended') this.ended = true;
      if (m.type === 'error' && FATAL_ERRORS[m.error]) this.fatalCode = FATAL_ERRORS[m.error];
      this.emit(m.type, m);
    };
    ws.onerror = () => { /* o onclose cuida do resto */ };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.heartbeat);
      if (this.closed || this.ended) { this.emit('status', 'closed'); return; }
      const code = this.fatalCode ?? ev.code;
      if (FATAL_CODES.has(code)) {
        this.closed = true;
        this.emit('fatal', { code });
        this.emit('status', 'closed');
        return;
      }
      this._retry();
    };
  }

  _retry() {
    this.emit('status', 'reconnecting');
    const delay = Math.min(15_000, 1000 * 2 ** this.attempt) + Math.random() * 500;
    this.attempt += 1;
    this.emit('retry', { attempt: this.attempt });
    this.timer = setTimeout(() => { if (!this.closed) this._connect(); }, delay);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    window.removeEventListener('online', this._onOnline);
    const w = this.ws;
    this.ws = null;
    if (w) { try { w.close(1000); } catch { /* ignora */ } }
    this.emit('status', 'closed');
  }
}

export class WsProvider {
  kind = 'ws';

  /**
   * 'ok'      -> servidor RadarLive respondendo
   * 'missing' -> hospedagem estática sem backend (a rota /api não existe)
   * 'down'    -> sem resposta / erro 5xx (ex.: servidor gratuito ainda "acordando")
   */
  async probe() {
    try {
      const signal = AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined;
      const r = await fetch('/api/health', { cache: 'no-store', signal });
      if (r.status === 404) return { state: 'missing' };
      if (!r.ok) return { state: 'down' };
      const text = await r.text();
      try {
        const d = JSON.parse(text);
        return d.ok ? { state: 'ok', websocket: d.websocket !== false } : { state: 'down' };
      } catch {
        // 200 com HTML: ou é o nosso index (hospedagem estática com fallback), ou a página de "carregando" do host.
        return { state: text.includes('RadarLive') ? 'missing' : 'down' };
      }
    } catch {
      return { state: 'down' };
    }
  }

  async create({ name, ttlMinutes }) {
    let r;
    try {
      r = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, ttl_minutes: ttlMinutes }),
      });
    } catch {
      throw new Error('Sem conexão com o servidor.');
    }
    if (r.status === 429) throw new Error('Muitas tentativas. Aguarde um minuto.');
    if (!r.ok) throw new Error('Não foi possível gerar o código.');
    const d = await r.json();
    return { code: d.code, token: d.token, expiresAt: d.expires_at };
  }

  async end(code, token) {
    try {
      await fetch(`/api/sessions/${code}/end`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, keepalive: true,
      });
    } catch { /* melhor esforço */ }
  }

  senderChannel(code, token) {
    return new ReconnectingSocket(`/ws/share/${code}`, { type: 'auth', token });
  }

  trackerChannel(code) {
    return new ReconnectingSocket(`/ws/track/${code}`);
  }
}

// ------------------------------------------------------------------ modo local (demo)
const LOCAL_CHANNEL = 'radarlive-local';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode() {
  const buf = new Uint32Array(6);
  crypto.getRandomValues(buf);
  return Array.from(buf, (n) => ALPHABET[n % ALPHABET.length]).join('');
}

class LocalSender extends Emitter {
  constructor(code, meta) {
    super();
    this.code = code;
    this.meta = meta;
    this.bc = new BroadcastChannel(LOCAL_CHANNEL);
    this.viewers = new Set();
    this.last = null;
    this.paused = false;
  }

  _post(msg) { this.bc.postMessage({ code: this.code, ...msg }); }

  _hello() {
    return {
      type: 'hello', name: this.meta.name || 'Usuário', expires_at: this.meta.expiresAt ?? null,
      paused: this.paused, online: true, last: this.last, server_time: Date.now(),
    };
  }

  open() {
    this.bc.onmessage = (ev) => {
      const m = ev.data;
      if (!m || m.code !== this.code) return;
      if (m.type === 'join') {
        this.viewers.add(m.id);
        this._post({ ...this._hello(), to: m.id });
        this.emit('viewers', { count: this.viewers.size });
      } else if (m.type === 'leave') {
        this.viewers.delete(m.id);
        this.emit('viewers', { count: this.viewers.size });
      }
    };
    setTimeout(() => {
      this.emit('status', 'online');
      this.emit('hello', { ...this._hello(), viewers: 0 });
    }, 0);
    return this;
  }

  send(obj) {
    if (obj.type === 'pos') {
      if (this.paused) return true;
      this.last = { ...obj, ts: Date.now() };
      this._post({ ...this.last });
    } else if (obj.type === 'pause') { this.paused = true; this._post({ type: 'paused' }); }
    else if (obj.type === 'resume') { this.paused = false; this._post({ type: 'resumed' }); }
    else if (obj.type === 'sos') {
      const p = this.last;
      this._post({ type: 'sos', lat: obj.lat ?? p?.lat ?? null, lng: obj.lng ?? p?.lng ?? null, ts: Date.now() });
    } else if (obj.type === 'stop') { this._post({ type: 'ended', reason: obj.reason || 'stopped' }); }
    return true;
  }

  close() { this.bc.close(); this.emit('status', 'closed'); }
}

class LocalTracker extends Emitter {
  constructor(code) {
    super();
    this.code = code;
    this.id = randomCode();
    this.bc = new BroadcastChannel(LOCAL_CHANNEL);
    this.gotHello = false;
    this.timer = null;
  }

  open() {
    this.emit('status', 'connecting');
    this.bc.onmessage = (ev) => {
      const m = ev.data;
      if (!m || m.code !== this.code || (m.to && m.to !== this.id)) return;
      if (m.type === 'hello') { this.gotHello = true; this.emit('status', 'online'); }
      this.emit(m.type, m);
    };
    this.bc.postMessage({ code: this.code, type: 'join', id: this.id });
    this.timer = setTimeout(() => {
      if (!this.gotHello) {
        this.emit('error', { type: 'error', error: 'not_found' });
        this.emit('fatal', { code: 4404 });
      }
    }, 1500);
    window.addEventListener('pagehide', () => this.bc.postMessage({ code: this.code, type: 'leave', id: this.id }));
    return this;
  }

  send() { return true; }

  close() {
    clearTimeout(this.timer);
    try { this.bc.postMessage({ code: this.code, type: 'leave', id: this.id }); } catch { /* fechado */ }
    this.bc.close();
    this.emit('status', 'closed');
  }
}

export class LocalProvider {
  kind = 'local';
  async health() { return true; }

  async create({ name, ttlMinutes }) {
    const tok = new Uint8Array(12);
    crypto.getRandomValues(tok);
    return {
      code: randomCode(),
      token: Array.from(tok, (b) => b.toString(16).padStart(2, '0')).join(''),
      expiresAt: ttlMinutes > 0 ? Date.now() + ttlMinutes * 60_000 : null,
      name,
    };
  }

  async end() { /* o canal local avisa com 'stop' */ }

  senderChannel(code, token, meta) { return new LocalSender(code, meta || {}); }
  trackerChannel(code) { return new LocalTracker(code); }
}
