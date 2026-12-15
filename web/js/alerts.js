// Alertas ao usuário: bipe, vibração e notificação do sistema.
let audioCtx = null;

function ctx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

/** Chame num gesto do usuário (toque) para o navegador liberar o áudio. */
export function unlockAudio() {
  ctx();
}

export function beep(times = 1, freq = 880, ms = 180) {
  const ac = ctx();
  if (!ac) return;
  for (let i = 0; i < times; i++) {
    const start = ac.currentTime + i * (ms / 1000 + 0.12);
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + ms / 1000);
    osc.connect(gain).connect(ac.destination);
    osc.start(start);
    osc.stop(start + ms / 1000 + 0.02);
  }
}

export function vibrate(pattern) {
  try { navigator.vibrate?.(pattern); } catch { /* ignora */ }
}

export async function askNotificationPermission() {
  if (!('Notification' in window) || Notification.permission !== 'default') return;
  try { await Notification.requestPermission(); } catch { /* ignora */ }
}

export function notify(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification(title, { body, icon: 'icons/icon-192.png', tag: 'radarlive' }); } catch { /* ignora */ }
}

export function alertUser({ title, body, urgent = false }) {
  if (urgent) {
    beep(3, 1000, 220);
    vibrate([400, 200, 400, 200, 400]);
  } else {
    beep(2, 740);
    vibrate([200, 100, 200]);
  }
  if (document.hidden) notify(title, body);
}
