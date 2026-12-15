import { CONFIG } from './config.js';

/** Rota de carro entre dois pontos via OSRM (servidor demo público). */
export async function fetchRoute(from, to, signal) {
  const url = `${CONFIG.OSRM_URL}/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`OSRM ${res.status}`);
  const data = await res.json();
  if (data.code !== 'Ok' || !data.routes?.length) throw new Error('Sem rota');
  const r = data.routes[0];
  return {
    distance: r.distance,
    duration: r.duration,
    coords: r.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
  };
}
