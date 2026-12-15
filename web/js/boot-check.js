// Script clássico (não-módulo): roda mesmo quando o app em módulos não consegue iniciar,
// e explica o motivo em vez de deixar o mapa em branco.
(function () {
  var box = document.getElementById('boot-error');
  function fail(msg) {
    if (!box) return;
    box.textContent = msg;
    box.classList.remove('hidden');
  }
  if (location.protocol === 'file:') {
    fail('Você abriu o arquivo direto no navegador, e assim o mapa e o app não funcionam. ' +
      'Rode o servidor (python -m uvicorn server.main:app --port 8000) e acesse http://localhost:8000');
    return;
  }
  if (typeof window.L === 'undefined') {
    fail('Não foi possível carregar a biblioteca do mapa (Leaflet). Atualize a página.');
    return;
  }
  setTimeout(function () {
    if (!window.__radarliveReady) fail('O app não conseguiu iniciar. Atualize a página (Ctrl+F5) e tente de novo.');
  }, 6000);
})();
