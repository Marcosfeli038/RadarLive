import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from server import main


@pytest.fixture(autouse=True)
def clean_state(monkeypatch):
    main.hub.sessions.clear()
    main.hub.tombstones.clear()
    main.create_limiter.reset()
    main.fail_limiter.reset()
    monkeypatch.setattr(main, "MIN_POS_INTERVAL_S", 0)
    yield


@pytest.fixture
def client():
    with TestClient(main.app) as c:
        yield c


def create(client, **body):
    r = client.post("/api/sessions", json={"name": "Marcos", "ttl_minutes": 60, **body})
    assert r.status_code == 201
    return r.json()


def sender_connect(client, s):
    ws = client.websocket_connect(f"/ws/share/{s['code']}")
    return ws


def auth(ws, s):
    ws.send_json({"type": "auth", "token": s["token"]})
    hello = ws.receive_json()
    assert hello["type"] == "hello"
    return hello


def test_create_session_shape(client):
    s = create(client)
    assert main.CODE_RE.match(s["code"])
    assert len(s["token"]) >= 24
    assert s["expires_at"] > s["server_time"]


def test_continuous_session_has_no_expiry(client):
    assert create(client, ttl_minutes=0)["expires_at"] is None


def test_invalid_ttl_rejected(client):
    r = client.post("/api/sessions", json={"name": "x", "ttl_minutes": 99999})
    assert r.status_code == 422


def test_name_is_sanitized(client):
    s = create(client, name="<b>Ana</b>\x00")
    with client.websocket_connect(f"/ws/track/{s['code']}") as t:
        hello = t.receive_json()
    assert "<" not in hello["name"] and ">" not in hello["name"]


def test_track_unknown_code(client):
    with client.websocket_connect("/ws/track/ABCDEF") as t:
        assert t.receive_json() == {"type": "error", "error": "not_found"}
        with pytest.raises(WebSocketDisconnect) as e:
            t.receive_json()
    assert e.value.code == main.CLOSE_NOT_FOUND


def test_sender_wrong_token(client):
    s = create(client)
    with sender_connect(client, s) as ws:
        ws.send_json({"type": "auth", "token": "nope"})
        with pytest.raises(WebSocketDisconnect) as e:
            ws.receive_json()
    assert e.value.code == main.CLOSE_UNAUTHORIZED


def test_full_flow_position_pause_sos_stop(client):
    s = create(client)
    with client.websocket_connect(f"/ws/track/{s['code']}") as t:
        h = t.receive_json()
        assert h["type"] == "hello" and h["online"] is False and h["last"] is None

        with sender_connect(client, s) as ws:
            hello = auth(ws, s)
            assert hello["viewers"] == 1
            assert t.receive_json() == {"type": "presence", "online": True}

            ws.send_json({"type": "pos", "lat": -23.5, "lng": -46.6, "speed": 12.4,
                          "accuracy": 8, "heading": 90, "battery": 55, "charging": False})
            p = t.receive_json()
            assert p["type"] == "pos" and p["lat"] == -23.5 and p["battery"] == 55 and p["ts"] > 0

            ws.send_json({"type": "pause"})
            assert t.receive_json()["type"] == "paused"
            ws.send_json({"type": "pos", "lat": 1, "lng": 1})  # ignorado em pausa
            ws.send_json({"type": "resume"})
            assert t.receive_json()["type"] == "resumed"

            ws.send_json({"type": "sos"})
            sos = t.receive_json()
            assert sos["type"] == "sos" and sos["lat"] == -23.5  # usa a última posição

            ws.send_json({"type": "stop"})
            assert t.receive_json() == {"type": "ended", "reason": "stopped"}


def test_invalid_positions_are_dropped(client):
    s = create(client)
    with client.websocket_connect(f"/ws/track/{s['code']}") as t:
        t.receive_json()
        with sender_connect(client, s) as ws:
            auth(ws, s)
            t.receive_json()  # presence
            ws.send_json({"type": "pos", "lat": 999, "lng": 0})
            ws.send_json({"type": "pos", "lat": "x", "lng": 0})
            ws.send_json({"type": "pos", "lat": 10, "lng": 20})
            p = t.receive_json()
            assert p["lat"] == 10 and p["lng"] == 20


def test_late_tracker_gets_last_position(client):
    s = create(client)
    with sender_connect(client, s) as ws:
        auth(ws, s)
        ws.send_json({"type": "pos", "lat": 5, "lng": 6})
        ws.send_json({"type": "ping"})
        assert ws.receive_json()["type"] == "pong"
        with client.websocket_connect(f"/ws/track/{s['code']}") as t:
            h = t.receive_json()
            assert h["online"] is True and h["last"]["lat"] == 5


def test_second_sender_replaces_first(client):
    s = create(client)
    with sender_connect(client, s) as a:
        auth(a, s)
        with sender_connect(client, s) as b:
            auth(b, s)
            with pytest.raises(WebSocketDisconnect) as e:
                a.receive_json()
    assert e.value.code == main.CLOSE_REPLACED


def test_end_via_rest_and_tombstone(client):
    s = create(client)
    assert client.post(f"/api/sessions/{s['code']}/end", headers={"Authorization": "Bearer wrong"}).status_code == 404
    with client.websocket_connect(f"/ws/track/{s['code']}") as t:
        t.receive_json()
        r = client.post(f"/api/sessions/{s['code']}/end", headers={"Authorization": f"Bearer {s['token']}"})
        assert r.status_code == 200
        assert t.receive_json() == {"type": "ended", "reason": "stopped"}
    with client.websocket_connect(f"/ws/track/{s['code']}") as t2:
        assert t2.receive_json() == {"type": "ended", "reason": "stopped"}


def test_expiry_is_enforced_by_server(client):
    s = create(client)
    with client.websocket_connect(f"/ws/track/{s['code']}") as t:
        t.receive_json()
        main.hub.sessions[s["code"]].expires_at = main.now_ms() - 1
        client.portal.call(main.hub.reap)
        assert t.receive_json() == {"type": "ended", "reason": "expired"}
    assert s["code"] not in main.hub.sessions


def test_idle_session_is_reaped(client):
    s = create(client)
    main.hub.sessions[s["code"]].last_activity -= main.IDLE_LIMIT_S + 5
    client.portal.call(main.hub.reap)
    assert s["code"] not in main.hub.sessions


def test_viewer_cap(client, monkeypatch):
    monkeypatch.setattr(main, "MAX_VIEWERS", 1)
    s = create(client)
    with client.websocket_connect(f"/ws/track/{s['code']}") as a:
        a.receive_json()
        with client.websocket_connect(f"/ws/track/{s['code']}") as b:
            assert b.receive_json()["error"] == "full"


def test_create_rate_limit(client):
    codes = [client.post("/api/sessions", json={}).status_code for _ in range(12)]
    assert codes[:10] == [201] * 10 and codes[10:] == [429, 429]


def test_bad_lookups_get_rate_limited(client):
    for _ in range(main.fail_limiter.limit):
        with client.websocket_connect("/ws/track/ABCDEF") as t:
            t.receive_json()
    with client.websocket_connect("/ws/track/ABCDEF") as t:
        assert t.receive_json()["error"] == "rate_limited"


def test_security_headers(client):
    r = client.get("/api/health")
    assert r.json()["ok"] is True and r.json()["websocket"] is True
    assert r.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert "tile.openstreetmap.org" in r.headers["content-security-policy"]
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-content-type-options"] == "nosniff"


def test_static_index_served(client):
    r = client.get("/")
    assert r.status_code == 200 and "RadarLive" in r.text
