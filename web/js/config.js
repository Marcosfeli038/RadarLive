export const CONFIG = {
  CODE_RE: /^[A-HJ-NP-Z2-9]{6}$/,
  STALE_AFTER_MS: 30_000,          // sem posição nova por isso -> "SEM SINAL"
  KEEPALIVE_MS: 10_000,            // reenvia a última posição se o GPS ficar parado
  PUBLISH_MIN_INTERVAL_MS: 1_000,  // no máximo 1 envio por segundo
  MAX_ACCURACY_M: 100,             // depois do 1º fix bom, descarta leituras piores
  MAX_TRAIL_POINTS: 2_000,
  TRAIL_MIN_MOVE_M: 2,
  LOW_BATTERY: 20,
  ROUTE_REFRESH_MS: 20_000,
  ROUTE_MIN_MOVE_M: 100,
  DEFAULT_VIEW: { center: [-14.235, -51.925], zoom: 4 }, // Brasil
  SIM_START: [-23.5505, -46.6333],
  OSRM_URL: 'https://router.project-osrm.org/route/v1/driving',
};
