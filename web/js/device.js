// Bateria e Wake Lock (manter a tela ligada enquanto compartilha).
let battery = null;
let batteryTried = false;

export async function initBattery() {
  if (batteryTried) return;
  batteryTried = true;
  try {
    if ('getBattery' in navigator) battery = await navigator.getBattery();
  } catch { /* não suportado */ }
}

/** {level: 0–100 | null, charging: bool | null}. Nunca inventa valor. */
export function readBattery() {
  if (!battery) return { level: null, charging: null };
  return { level: Math.round(battery.level * 100), charging: !!battery.charging };
}

let lock = null;
let wanted = false;

async function request() {
  if (!('wakeLock' in navigator)) return false;
  try {
    lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => { lock = null; });
    return true;
  } catch {
    return false;
  }
}

export async function acquireWakeLock() {
  wanted = true;
  return request();
}

export async function releaseWakeLock() {
  wanted = false;
  try { await lock?.release(); } catch { /* ignora */ }
  lock = null;
}

// O navegador solta o lock quando a aba fica oculta; pegamos de novo ao voltar.
document.addEventListener('visibilitychange', () => {
  if (wanted && !document.hidden && !lock) request();
});

export const wakeLockSupported = () => 'wakeLock' in navigator;
