"""RadarLive — backend de localização em tempo real (FastAPI + WebSocket).

Fluxo:
  1. POST /api/sessions                -> cria sessão; devolve {code, token, expires_at}
  2. WS   /ws/share/{code}             -> quem compartilha (1ª mensagem: {"type":"auth","token":...})
  3. WS   /ws/track/{code}             -> quem acompanha (vários por sessão)
  4. POST /api/sessions/{code}/end     -> encerra (Authorization: Bearer <token>)

As sessões ficam em memória (uma única instância). Para escalar horizontalmente,
troque o `Hub` por uma versão com Redis pub/sub.
"""
from __future__ import annotations

import asyncio
import importlib.util
import json
import re
import secrets
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field, ValidationError

# --------------------------------------------------------------------------- config
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # sem I, O, 0, 1
CODE_LEN = 6
CODE_RE = re.compile(r"^[A-HJ-NP-Z2-9]{6}$")

MAX_TTL_MIN = 24 * 60
IDLE_LIMIT_S = 2 * 60 * 60        # remetente offline por tanto tempo -> sessão encerrada
TOMBSTONE_S = 10 * 60             # lembra de sessões encerradas (para avisar "encerrado")
MAX_SESSIONS = 10_000
MAX_VIEWERS = 20
MAX_MSG_BYTES = 2048
MIN_POS_INTERVAL_S = 0.4
AUTH_TIMEOUT_S = 5
REAP_INTERVAL_S = 5

# uvicorn precisa de "websockets" ou "wsproto" (pip install "uvicorn[standard]") para aceitar WebSocket.
WS_SUPPORT = any(importlib.util.find_spec(name) for name in ("websockets", "wsproto"))

WEB_DIR = Path(__file__).resolve().parent.parent / "web"

CLOSE_UNAUTHORIZED = 4401
CLOSE_FULL = 4403
CLOSE_NOT_FOUND = 4404
CLOSE_REPLACED = 4409
CLOSE_RATE = 4429


def now_ms() -> int:
    return int(time.time() * 1000)


# --------------------------------------------------------------------------- rate limit
class RateLimiter:
    """Janela deslizante simples, por chave (IP)."""

    def __init__(self, limit: int, window_s: float) -> None:
        self.limit = limit
        self.window = window_s
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def _trim(self, key: str) -> deque[float]:
        q = self._hits[key]
        cutoff = time.monotonic() - self.window
        while q and q[0] < cutoff:
            q.popleft()
        if not q:
            self._hits.pop(key, None)
            return self._hits[key]
        return q

    def blocked(self, key: str) -> bool:
        return len(self._trim(key)) >= self.limit

    def hit(self, key: str) -> None:
        self._trim(key).append(time.monotonic())

    def allow(self, key: str) -> bool:
        """Registra uma tentativa e diz se ela é permitida."""
        if self.blocked(key):
            return False
        self.hit(key)
        return True

    def reset(self) -> None:
        self._hits.clear()


create_limiter = RateLimiter(limit=10, window_s=60)   # criações de sessão por IP
fail_limiter = RateLimiter(limit=15, window_s=60)     # códigos/tokens errados por IP


# --------------------------------------------------------------------------- modelos
class CreateBody(BaseModel):
    name: str = Field("", max_length=64)
    ttl_minutes: int = Field(60, ge=0, le=MAX_TTL_MIN)  # 0 = contínuo


class PosMsg(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lng: float = Field(ge=-180, le=180)
    speed: Optional[float] = Field(None, ge=0, le=1000)      # km/h
    accuracy: Optional[float] = Field(None, ge=0, le=100_000)  # metros
    heading: Optional[float] = Field(None, ge=0, le=360)
    battery: Optional[int] = Field(None, ge=0, le=100)
    charging: Optional[bool] = None
    sim: bool = False


_CTRL = re.compile(r"[\x00-\x1f\x7f<>]")


def clean_name(raw: str) -> str:
    name = _CTRL.sub("", raw).strip()[:24]
    return name or "Usuário"


@dataclass
class Session:
    code: str
    token: str
    name: str
    created_at: float
    expires_at: Optional[int]  # epoch ms; None = contínuo
    last: Optional[dict[str, Any]] = None
    paused: bool = False
    sender: Optional[WebSocket] = None
    viewers: set[WebSocket] = field(default_factory=set)
    last_activity: float = field(default_factory=time.monotonic)
    last_pos_at: float = 0.0


async def _send(ws: WebSocket, msg: dict[str, Any]) -> bool:
    try:
        await asyncio.wait_for(ws.send_json(msg), timeout=3)
        return True
    except Exception:
        return False


async def _close(ws: WebSocket, code: int = 1000) -> None:
    try:
        await ws.close(code=code)
    except Exception:
        pass


class Hub:
    def __init__(self) -> None:
        self.sessions: dict[str, Session] = {}
        self.tombstones: dict[str, tuple[str, float]] = {}

    # -- ciclo de vida
    def _new_code(self) -> str:
        while True:
            code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LEN))
            if code not in self.sessions and code not in self.tombstones:
                return code

    def create(self, name: str, ttl_minutes: int) -> Session:
        if len(self.sessions) >= MAX_SESSIONS:
            raise HTTPException(503, "Servidor lotado. Tente novamente em instantes.")
        expires = now_ms() + ttl_minutes * 60_000 if ttl_minutes > 0 else None
        s = Session(
            code=self._new_code(),
            token=secrets.token_urlsafe(24),
            name=clean_name(name),
            created_at=time.time(),
            expires_at=expires,
        )
        self.sessions[s.code] = s
        return s

    async def broadcast(self, s: Session, msg: dict[str, Any]) -> None:
        for ws in list(s.viewers):
            if not await _send(ws, msg):
                s.viewers.discard(ws)

    async def push_viewer_count(self, s: Session) -> None:
        if s.sender is not None:
            await _send(s.sender, {"type": "viewers", "count": len(s.viewers)})

    async def end(self, code: str, reason: str) -> None:
        s = self.sessions.pop(code, None)
        if s is None:
            return
        self.tombstones[code] = (reason, time.monotonic())
        msg = {"type": "ended", "reason": reason}
        sockets = list(s.viewers) + ([s.sender] if s.sender else [])
        s.viewers.clear()
        s.sender = None
        for ws in sockets:
            await _send(ws, msg)
            await _close(ws, 1000)

    async def reap(self) -> None:
        now_wall = now_ms()
        now_mono = time.monotonic()
        for code, s in list(self.sessions.items()):
            if s.expires_at is not None and now_wall >= s.expires_at:
                await self.end(code, "expired")
            elif s.sender is None and now_mono - s.last_activity > IDLE_LIMIT_S:
                await self.end(code, "idle")
        for code, (_, ts) in list(self.tombstones.items()):
            if now_mono - ts > TOMBSTONE_S:
                del self.tombstones[code]


hub = Hub()


async def _reaper() -> None:
    while True:
        await asyncio.sleep(REAP_INTERVAL_S)
        try:
            await hub.reap()
        except Exception:  # nunca derrubar o loop
            pass


@asynccontextmanager
async def lifespan(_: FastAPI):
    if not WS_SUPPORT:
        print("AVISO: nenhuma biblioteca WebSocket instalada. Rode: pip install 'uvicorn[standard]'")
    task = asyncio.create_task(_reaper())
    try:
        yield
    finally:
        task.cancel()


app = FastAPI(title="RadarLive", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

CSP = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob: https://tile.openstreetmap.org https://server.arcgisonline.com; "
    "connect-src 'self' ws: wss: https://router.project-osrm.org; "
    "manifest-src 'self'; worker-src 'self'; "
    "object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    h = response.headers
    h["Content-Security-Policy"] = CSP
    h["X-Content-Type-Options"] = "nosniff"
    h["Referrer-Policy"] = "strict-origin-when-cross-origin"
    h["Permissions-Policy"] = "geolocation=(self), camera=(), microphone=()"
    if request.url.path in ("/", "/index.html", "/sw.js", "/manifest.webmanifest"):
        h["Cache-Control"] = "no-cache"
    return response


def client_ip(conn: Request | WebSocket) -> str:
    # Atrás de proxy, rode o uvicorn com --proxy-headers para o IP real aparecer aqui.
    return conn.client.host if conn.client else "unknown"


# --------------------------------------------------------------------------- REST
@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {"ok": True, "websocket": WS_SUPPORT, "sessions": len(hub.sessions)}


@app.post("/api/sessions", status_code=201)
async def create_session(body: CreateBody, request: Request) -> dict[str, Any]:
    if not create_limiter.allow(client_ip(request)):
        raise HTTPException(429, "Muitas tentativas. Aguarde um minuto.")
    s = hub.create(body.name, body.ttl_minutes)
    return {"code": s.code, "token": s.token, "expires_at": s.expires_at, "server_time": now_ms()}


@app.post("/api/sessions/{code}/end")
async def end_session(code: str, request: Request, authorization: str = Header("")) -> dict[str, bool]:
    ip = client_ip(request)
    if fail_limiter.blocked(ip):
        raise HTTPException(429, "Muitas tentativas.")
    s = hub.sessions.get(code.upper())
    token = authorization.removeprefix("Bearer ").strip()
    if s is None or not secrets.compare_digest(token, s.token):
        fail_limiter.hit(ip)
        raise HTTPException(404, "Sessão não encontrada.")
    await hub.end(s.code, "stopped")
    return {"ok": True}


# --------------------------------------------------------------------------- WebSocket: remetente
@app.websocket("/ws/share/{code}")
async def ws_share(ws: WebSocket, code: str) -> None:
    await ws.accept()
    ip = client_ip(ws)
    code = code.upper()
    if fail_limiter.blocked(ip):
        await _close(ws, CLOSE_RATE)
        return
    try:
        auth = await asyncio.wait_for(ws.receive_json(), timeout=AUTH_TIMEOUT_S)
    except Exception:
        await _close(ws, CLOSE_UNAUTHORIZED)
        return

    s = hub.sessions.get(code)
    token = str(auth.get("token", "")) if isinstance(auth, dict) else ""
    if s is None:
        fail_limiter.hit(ip)
        await _send(ws, {"type": "error", "error": "not_found"})
        await _close(ws, CLOSE_NOT_FOUND)
        return
    if not (isinstance(auth, dict) and auth.get("type") == "auth" and secrets.compare_digest(token, s.token)):
        fail_limiter.hit(ip)
        await _close(ws, CLOSE_UNAUTHORIZED)
        return

    if s.sender is not None:  # outro dispositivo/aba assumiu
        await _close(s.sender, CLOSE_REPLACED)
    s.sender = ws
    s.last_activity = time.monotonic()
    await _send(ws, {
        "type": "hello", "viewers": len(s.viewers), "expires_at": s.expires_at,
        "paused": s.paused, "server_time": now_ms(),
    })
    await hub.broadcast(s, {"type": "presence", "online": True})

    try:
        while True:
            raw = await ws.receive_text()
            if len(raw) > MAX_MSG_BYTES:
                continue
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            s.last_activity = time.monotonic()
            kind = msg.get("type")

            if kind == "pos":
                if s.paused or time.monotonic() - s.last_pos_at < MIN_POS_INTERVAL_S:
                    continue
                try:
                    pos = PosMsg.model_validate(msg)
                except ValidationError:
                    continue
                s.last_pos_at = time.monotonic()
                s.last = {**pos.model_dump(), "ts": now_ms()}
                await hub.broadcast(s, {"type": "pos", **s.last})
            elif kind == "pause":
                s.paused = True
                await hub.broadcast(s, {"type": "paused"})
            elif kind == "resume":
                s.paused = False
                await hub.broadcast(s, {"type": "resumed"})
            elif kind == "sos":
                lat, lng = msg.get("lat"), msg.get("lng")
                if not (isinstance(lat, (int, float)) and isinstance(lng, (int, float))
                        and -90 <= lat <= 90 and -180 <= lng <= 180):
                    lat = s.last["lat"] if s.last else None
                    lng = s.last["lng"] if s.last else None
                await hub.broadcast(s, {"type": "sos", "lat": lat, "lng": lng, "ts": now_ms()})
            elif kind == "stop":
                await hub.end(s.code, "stopped")
                return
            elif kind == "ping":
                await _send(ws, {"type": "pong"})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        if s.sender is ws:
            s.sender = None
            s.last_activity = time.monotonic()
            await hub.broadcast(s, {"type": "presence", "online": False})


# --------------------------------------------------------------------------- WebSocket: quem acompanha
@app.websocket("/ws/track/{code}")
async def ws_track(ws: WebSocket, code: str) -> None:
    await ws.accept()
    ip = client_ip(ws)
    code = code.upper()
    if fail_limiter.blocked(ip):
        await _send(ws, {"type": "error", "error": "rate_limited"})
        await _close(ws, CLOSE_RATE)
        return

    s = hub.sessions.get(code) if CODE_RE.match(code) else None
    if s is None:
        tomb = hub.tombstones.get(code)
        if tomb:
            await _send(ws, {"type": "ended", "reason": tomb[0]})
            await _close(ws, 1000)
        else:
            fail_limiter.hit(ip)
            await _send(ws, {"type": "error", "error": "not_found"})
            await _close(ws, CLOSE_NOT_FOUND)
        return
    if len(s.viewers) >= MAX_VIEWERS:
        await _send(ws, {"type": "error", "error": "full"})
        await _close(ws, CLOSE_FULL)
        return

    s.viewers.add(ws)
    await _send(ws, {
        "type": "hello", "name": s.name, "expires_at": s.expires_at, "paused": s.paused,
        "online": s.sender is not None, "last": s.last, "server_time": now_ms(),
    })
    await hub.push_viewer_count(s)
    try:
        while True:
            raw = await ws.receive_text()
            if len(raw) <= MAX_MSG_BYTES and '"ping"' in raw:
                await _send(ws, {"type": "pong"})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        s.viewers.discard(ws)
        if code in hub.sessions:
            await hub.push_viewer_count(s)


# --------------------------------------------------------------------------- front-end estático
if WEB_DIR.is_dir():
    from fastapi.staticfiles import StaticFiles

    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
