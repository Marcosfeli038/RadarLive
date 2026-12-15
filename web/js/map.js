import { CONFIG } from './config.js';
import { storageGet, storageSet, toast } from './ui.js';

const L = window.L;
const OSM_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

// Sem chave de API. "dark" usa o mesmo mapa do OpenStreetMap, escurecido por CSS (style.css).
const LAYERS = {
  dark:  { url: OSM_URL, attr: OSM_ATTR, label: 'Escuro' },
  light: { url: OSM_URL, attr: OSM_ATTR, label: 'Claro' },
  sat:   {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attr: 'Imagens &copy; Esri, Maxar, Earthstar Geographics', label: 'Satélite',
  },
};
const ORDER = ['dark', 'light', 'sat'];

export function createMap(elId) {
  const map = L.map(elId, { zoomControl: false }).setView(CONFIG.DEFAULT_VIEW.center, CONFIG.DEFAULT_VIEW.zoom);
  const saved = storageGet('radarlive.tiles');
  let current = ORDER.includes(saved) ? saved : 'dark';
  let layer = null;

  const apply = () => {
    if (layer) map.removeLayer(layer);
    const def = LAYERS[current];
    layer = L.tileLayer(def.url, { attribution: def.attr, maxZoom: 19 }).addTo(map);
    document.documentElement.dataset.map = current;
    // Se NENHUM pedaço do mapa carregar, avisa (internet caiu ou o serviço de mapas bloqueou).
    let loaded = false;
    let failed = 0;
    let warned = false;
    layer.on('tileload', () => { loaded = true; });
    layer.on('tileerror', () => {
      failed += 1;
      if (!loaded && failed >= 6 && !warned) {
        warned = true;
        toast('Não consegui carregar o mapa. Verifique sua internet ou troque o estilo do mapa.', 6000);
      }
    });
  };
  apply();

  return {
    map,
    /** Alterna escuro → claro → satélite; devolve o nome do estilo novo. */
    toggleTiles() {
      current = ORDER[(ORDER.indexOf(current) + 1) % ORDER.length];
      storageSet('radarlive.tiles', current);
      apply();
      return LAYERS[current].label;
    },
  };
}

const COLORS = { me: '#22c55e', target: '#3b82f6' };

/** Marcador de pessoa: bolinha com pulso, seta de direção e círculo de precisão. */
export class PersonMarker {
  constructor(map, kind = 'target', label = '') {
    this.map = map;
    this.kind = kind;
    this.label = label;
    this.marker = null;
    this.circle = null;
    this.state = 'live';
  }

  update({ lat, lng, accuracy, heading }) {
    const ll = [lat, lng];
    if (!this.marker) {
      const icon = L.divIcon({
        className: '',
        html: `<div class="radar-marker ${this.kind}" data-heading="0"><i class="arrow"></i></div>`,
        iconSize: [20, 20],
        iconAnchor: [10, 10],
      });
      this.marker = L.marker(ll, { icon, keyboard: false }).addTo(this.map);
      this.circle = L.circle(ll, {
        radius: accuracy || 0,
        color: COLORS[this.kind], weight: 1, opacity: 0.5, fillOpacity: 0.08, interactive: false,
      }).addTo(this.map);
      this.setState(this.state);
      this.setLabel(this.label);
    } else {
      this.marker.setLatLng(ll);
      this.circle.setLatLng(ll);
      this.circle.setRadius(accuracy || 0);
    }
    const root = this.marker.getElement()?.firstElementChild;
    if (root) {
      const has = Number.isFinite(heading);
      root.dataset.heading = has ? '1' : '0';
      if (has) root.querySelector('.arrow').style.transform = `rotate(${heading}deg)`;
    }
  }

  /** 'live' | 'stale' | 'sos' */
  setState(state) {
    this.state = state;
    const root = this.marker?.getElement()?.firstElementChild;
    if (!root) return;
    root.classList.toggle('stale', state === 'stale');
    root.classList.toggle('sos', state === 'sos');
  }

  /** Etiqueta fixa acima do marcador ("Você", nome da pessoa). */
  setLabel(text) {
    this.label = text || '';
    if (!this.marker) return;
    if (!this.label) { this.marker.unbindTooltip(); return; }
    if (this.marker.getTooltip()) this.marker.setTooltipContent(this.label);
    else this.marker.bindTooltip(this.label, { permanent: true, direction: 'top', offset: [0, -12], className: 'rl-tip' });
  }

  getLatLng() {
    return this.marker ? this.marker.getLatLng() : null;
  }

  remove() {
    if (this.marker) this.map.removeLayer(this.marker);
    if (this.circle) this.map.removeLayer(this.circle);
    this.marker = this.circle = null;
  }
}
