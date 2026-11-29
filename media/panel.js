// @ts-check
/* global acquireVsCodeApi, qrcode */
'use strict';

const vscode = acquireVsCodeApi();
const saved = vscode.getState() || {};
let state = null;
let urlIndex = saved.urlIndex || 0;
// The QR code contains the token: show it only on request (for example not while screen sharing).
let qrShown = false;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function qrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
}

function render() {
  const app = document.getElementById('app');
  if (!state) {
    app.innerHTML = '';
    return;
  }
  const running = state.role !== 'off';
  let html = '';

  let title = 'Stopped';
  let detail = 'Start the server to control VS Code from your phone or another computer.';
  if (state.role === 'hub') {
    title = `Running on port ${state.port}`;
    detail = 'This window hosts the server.';
  } else if (state.role === 'peer') {
    title = `Running on port ${state.port}`;
    detail = 'Another VS Code window hosts the server. This window is available through it.';
  }
  html += `<div class="status"><span class="dot ${running ? 'on' : ''}"></span><div class="text"><b>${esc(title)}</b>
    <span class="muted">${esc(detail)}</span>
    ${running && typeof state.clients === 'number' ? `<div class="muted">${plural(state.clients, 'device')} connected</div>` : ''}
    ${state.error ? `<div class="error">${esc(state.error)}</div>` : ''}</div></div>`;
  html += running
    ? '<button class="wide secondary" data-a="stop">Stop Server</button>'
    : '<button class="wide" data-a="start">Start Server</button>';

  if (running && state.urls.length) {
    if (urlIndex >= state.urls.length) urlIndex = 0;
    const url = state.urls[urlIndex].url;
    html += '<h3>Connect a device</h3>';
    if (state.urls.length > 1) {
      html += `<select id="url" aria-label="Address">${state.urls
        .map((u, i) => `<option value="${i}" ${i === urlIndex ? 'selected' : ''}>${esc(u.label)}</option>`)
        .join('')}</select>`;
    }
    html += qrShown
      ? `<div class="qr" title="Scan with your phone camera">${qrSvg(url)}</div><div class="links center"><a data-a="hideQr">Hide QR code</a></div>`
      : '<button class="qr-placeholder" data-a="showQr">Show QR code</button>';
    html += `<div class="row"><button class="secondary" data-a="copy">Copy URL</button><button class="secondary" data-a="open">Open in Browser</button></div>`;
    html += '<div class="warn">The URL and QR code contain the access token. Anyone who has them can control VS Code.</div>';
  }

  if (running && state.windows.length) {
    html += `<h3>Windows (${state.windows.length})</h3><ul>`;
    html += state.windows
      .map((w) => `<li><span class="bullet"></span><span>${esc(w.name)}</span>${w.self ? '<span class="self">this window</span>' : ''}</li>`)
      .join('');
    html += '</ul>';
  }

  html += '<h3>Options</h3>';
  html += `<label class="check"><input type="checkbox" id="autoStart" ${state.autoStart ? 'checked' : ''}> Start with VS Code</label>`;
  html += `<div class="links"><a data-a="regenerate">Regenerate token</a><a data-a="settings">Settings</a><a data-a="log">Show log</a></div>`;

  app.innerHTML = html;
}

document.addEventListener('click', (e) => {
  const el = e.target instanceof Element ? e.target.closest('[data-a]') : null;
  if (!el || !state) return;
  const action = el.getAttribute('data-a');
  const url = state.urls[urlIndex]?.url;
  if (action === 'showQr' || action === 'hideQr') {
    qrShown = action === 'showQr';
    render();
  } else if (action === 'copy' || action === 'open') {
    if (url) vscode.postMessage({ type: action, url });
  } else {
    vscode.postMessage({ type: action });
  }
});

document.addEventListener('change', (e) => {
  const target = e.target;
  if (target instanceof HTMLSelectElement && target.id === 'url') {
    urlIndex = Number(target.value);
    vscode.setState({ urlIndex });
    render();
  } else if (target instanceof HTMLInputElement && target.id === 'autoStart') {
    vscode.postMessage({ type: 'autoStart', value: target.checked });
  }
});

window.addEventListener('message', (e) => {
  if (e.data?.type === 'state') {
    if (e.data.state.role === 'off') qrShown = false;
    state = e.data.state;
    render();
  }
});

vscode.postMessage({ type: 'ready' });
