export const $ = (id) => document.getElementById(id);

export function show(el, on = true) {
  el.classList.toggle('hidden', !on);
}

// localStorage pode lançar exceção (aba anônima, bloqueio de cookies...).
export function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
export function storageSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignora */ }
}
export function storageRemove(key) {
  try { localStorage.removeItem(key); } catch { /* ignora */ }
}
export function storageGetJson(key) {
  try { return JSON.parse(storageGet(key)); } catch { return null; }
}

let toastTimer = null;
export function toast(msg, ms = 2800) {
  const el = $('toast');
  el.textContent = msg;
  show(el, true);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => show(el, false), ms);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback para contextos sem Clipboard API (HTTP, navegadores antigos).
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignora */ }
    ta.remove();
    return ok;
  }
}

/** Botão que pede um segundo toque para confirmar (evita acionar SOS/novo código sem querer). */
export function confirmTap(btn, armedLabel, action, ms = 4000) {
  const original = btn.textContent;
  let timer = null;
  const disarm = () => {
    clearTimeout(timer);
    timer = null;
    btn.textContent = original;
    btn.classList.remove('armed');
  };
  btn.addEventListener('click', () => {
    if (timer) {
      disarm();
      action();
    } else {
      btn.textContent = armedLabel;
      btn.classList.add('armed');
      timer = setTimeout(disarm, ms);
    }
  });
}

export function download(filename, text, type = 'application/gpx+xml') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
