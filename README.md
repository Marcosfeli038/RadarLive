# RadarLive 2.0 — Localização em Tempo Real

Compartilhe sua localização com um código de convite e acompanhe outra pessoa no mapa, **entre aparelhos diferentes pela internet**. Backend em Python (FastAPI + WebSocket) e front-end em JavaScript puro (Leaflet), instalável como app (PWA).

## Rodar localmente

```bash
pip install -r server/requirements.txt
python -m uvicorn server.main:app --host 0.0.0.0 --port 8000
```

Abra `http://localhost:8000`. O próprio servidor entrega o front-end.

- **Testar no PC:** abra duas abas, gere o código em uma (marque "Simular deslocamento") e rastreie na outra.
- **Testar no celular:** o GPS do navegador **exige HTTPS** (só `localhost` é exceção). Use um deploy (abaixo) ou um túnel HTTPS, como `cloudflared tunnel --url http://localhost:8000`.
- Sem servidor (por exemplo, só hospedando os arquivos estáticos), o app cai sozinho no **modo local** (selo `LOCAL`), que sincroniza apenas entre abas do mesmo navegador. Dá para forçar com `?sync=local`.

## Publicar (HTTPS)

Qualquer host que rode Docker ou Python com WebSocket serve (Render, Railway, Fly.io...):

```bash
docker build -t radarlive .
docker run -p 8000:8000 radarlive
```

O `Dockerfile` já usa `--proxy-headers`, para o limite por IP enxergar o IP real atrás do proxy.

**Render (sem Docker):** Build Command `pip install -r server/requirements.txt` · Start Command
`uvicorn server.main:app --host 0.0.0.0 --port $PORT --proxy-headers --forwarded-allow-ips='*'`.
Use `uvicorn[standard]` (já está no `requirements.txt`): sem ele o servidor **não aceita WebSocket**.
`/api/health` mostra `"websocket": true` quando está tudo certo.

## Problemas comuns

| Sintoma | Causa e solução |
|---|---|
| Mapa com a marca d'água **"API KEY REQUIRED"** | O CARTO passou a exigir chave. A versão atual usa OpenStreetMap e Satélite (Esri), sem chave. O botão **Mapa** alterna escuro/claro/satélite. |
| "Acordando o servidor…" | No plano gratuito do Render o servidor dorme após alguns minutos parado e leva cerca de 1 minuto para acordar. O app espera e continua sozinho. |
| "Código não encontrado" para um código que acabou de ser gerado | As sessões ficam em memória: se o servidor reiniciou/dormiu, o código some. Peça para a pessoa gerar um código novo. Um pinger externo (ex.: UptimeRobot em `/api/health`) ou um plano pago evita o sono. |
| Selo **LOCAL** no topo | O app não achou um servidor (hospedagem só de arquivos) ou foi aberto com `?sync=local`. O código só vale entre abas do mesmo navegador. |
| RECONECTANDO por muito tempo | A tela mostra o número da tentativa. Verifique `/api/health` (`websocket: true`) e se a rede/proxy permite WebSocket (wss). |

Mapas: OpenStreetMap (https://operations.osmfoundation.org/policies/tiles/) é para uso leve; se o app crescer, contrate um provedor de tiles.

## O que mudou em relação à versão anterior

**Bugs corrigidos**

| Problema | Correção |
|---|---|
| Só sincronizava entre abas do mesmo navegador | Backend FastAPI + WebSocket |
| Se o GPS falhasse, publicava coordenadas falsas (Pará) | Nunca publica posição inventada; mostra aviso claro |
| Trajeto ganhava pontos duplicados a cada 1,5 s | Descarta posições repetidas e limita o trajeto a 2.000 pontos |
| "AO VIVO" sempre aceso, mesmo com o outro lado offline | Status real: AO VIVO, SEM SINAL, PAUSADO, OFFLINE, RECONECTANDO, ENCERRADO + "último sinal há X s" |
| Bateria mostrava "100%" inventado | Mostra `--%` quando o navegador não informa |
| Distância calculada uma vez só | O GPS do rastreador é acompanhado continuamente |
| Expiração só num `setInterval` (pausa com a tela apagada) | O servidor aplica a expiração; o cliente usa o horário de fim |
| A câmera seguia o marcador e impedia mexer no mapa | Botão **Seguir** (desliga sozinho ao arrastar o mapa) |
| Código gerado com `Math.random` | `secrets` no servidor; token secreto separado para quem envia |
| Leaflet via CDN sem SRI | Leaflet incluído no projeto (`web/vendor`); funciona offline como PWA |
| `user-scalable=no` | Removido (acessibilidade) |
| Recarregar a página perdia o compartilhamento | Sessão retomada automaticamente |
| Recarregar depois de "encerrado" reabria o código morto | O código salvo é limpo ao encerrar |

**Funcionalidades novas**

- Faixa fixa **"Você está compartilhando…"** com número de pessoas acompanhando, **Pausar** e **Parar**; **Novo código** (revoga o anterior).
- **Wake Lock** (a tela não apaga) e **PWA** instalável; reconexão automática com backoff.
- No mapa: círculo de precisão, seta de direção, alternância de mapa claro/escuro e centralização na área visível acima do painel.
- **Rota até a pessoa:** assim que você rastreia, o mapa mostra **onde você está** (marcador verde "Você") e onde a pessoa está, desenha a **rota pelas ruas** com distância e tempo (OSRM) e enquadra os dois. Se o serviço de rotas estiver fora do ar, desenha uma **linha reta** com a distância. Botões **Ver os dois** e **Navegar** (abre o Google Maps com destino na pessoa). Precisa da permissão de localização do seu aparelho; sem ela, o app explica como liberar.
- **Alerta de área** (entrou/saiu), alerta de **bateria baixa**, **exportar trajeto em GPX**.
- **Mapa sempre explicado:** avisa se os mapas não carregarem e, se você abrir o `index.html` direto no navegador (`file://`), mostra como rodar o servidor.
- **SOS** com dois toques para confirmar: alerta sonoro, vibração e notificação para quem acompanha.
- **WhatsApp** e compartilhamento nativo (`navigator.share`); cópia de link com fallback.
- Posições simuladas são marcadas como **"simulado"** para quem acompanha.
- Vários rastreadores por código (até 20).
- Código modular em `web/js/` e interface `SyncProvider` (`WsProvider` / `LocalProvider`) em `sync.js`.

## Estrutura

```
server/main.py        API REST + WebSockets + serve o front (sessões em memória)
web/index.html        interface
web/style.css
web/js/main.js        inicialização, abas, botões flutuantes
web/js/share.js       lado de quem compartilha
web/js/track.js       lado de quem acompanha (status, rota, área, SOS, GPX)
web/js/sync.js        provedores de sincronização (WebSocket / local)
web/js/geo.js         funções puras (Haversine, formatação, GPX), testadas
web/js/map.js  alerts.js  device.js  route.js  ui.js  config.js
web/sw.js, manifest.webmanifest, icons/, vendor/leaflet/
tests/                pytest (servidor), node:test (geo.js), e2e.mjs (2 navegadores)
```

## Protocolo

- `POST /api/sessions` `{name, ttl_minutes}` → `{code, token, expires_at}` (`ttl_minutes: 0` = contínuo)
- `POST /api/sessions/{code}/end` com `Authorization: Bearer <token>`
- `WS /ws/share/{code}`: 1ª mensagem `{"type":"auth","token":"…"}`; depois `pos`, `pause`, `resume`, `sos`, `stop`, `ping`
- `WS /ws/track/{code}`: recebe `hello`, `pos`, `paused`, `resumed`, `presence`, `sos`, `ended`, `viewers`
- Códigos de fechamento: `4401` não autorizado · `4403` lotado · `4404` não encontrado · `4409` assumido por outro aparelho · `4429` limite de tentativas

## Segurança e privacidade

- Código de 6 caracteres (~1 bilhão de combinações) com limite de tentativas erradas por IP; só quem tem o **token** publica no código.
- O servidor valida cada posição, limita a taxa de envio e o tamanho das mensagens, e **não guarda histórico**: só a última posição, em memória, até a sessão acabar.
- Cabeçalhos de segurança (CSP, `nosniff`, `Referrer-Policy`). O código é removido da barra de endereço após abrir um link `?code=`.
- Sessões expiram no horário definido; sessões sem remetente por 2 h são encerradas.

## Testes

```bash
pip install -r server/requirements-dev.txt
python -m pytest                 # 18 testes do servidor
node --test tests/geo.test.js    # 9 testes de geo.js

# ponta a ponta com 2 "aparelhos" (precisa de `npm i -D playwright`)
python -m uvicorn server.main:app --port 8765 &
node tests/e2e.mjs               # 59 verificações
```

## Limites conhecidos

- As sessões ficam **em memória**, então rode **uma única instância**. Para escalar, troque o `Hub` por uma versão com Redis pub/sub.
- O servidor OSRM público (rota/ETA) é de demonstração, para uso leve. Em produção, use o seu próprio ou um provedor pago. Os tiles do OpenStreetMap e da Esri também têm termos de uso.
- Navegadores móveis podem suspender o GPS com a tela apagada ou em segundo plano. O Wake Lock ajuda, mas só um app nativo garante rastreio em segundo plano.
