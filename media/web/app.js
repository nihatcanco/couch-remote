// Couch Remote web UI. Served by the extension with a Content-Security-Policy that only allows this script.
'use strict';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let token = '';
let state = null;
let winSel = '';
let es = null;
/** Set when the server was stopped in VS Code: the page then waits for "Reconnect". */
let serverStopped = false;
let outSel = '';
let repoSel = '';
let msgRepo = '';
const outputs = new Map();
const allFrames = new Set();

// ---------- auth & transport ----------
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}
function initToken() {
  // The hash may arrive percent-encoded (for example when opened through VS Code).
  const m = safeDecode(location.hash).match(/token=([^&]+)/);
  if (m) {
    token = m[1];
    localStorage.setItem('rc-token', token);
    history.replaceState(null, '', location.pathname);
  } else {
    token = localStorage.getItem('rc-token') || '';
  }
  if (!token) askToken();
}
/** Returns true when a token was entered. */
function askToken() {
  const t = prompt('Paste the access token.\nIn VS Code run "Couch Remote: Show Connection URL" and copy a URL; the token follows #token=');
  if (!t || !t.trim()) return false;
  token = t.trim().replace(/^.*#token=/, '');
  localStorage.setItem('rc-token', token);
  return true;
}
async function rpc(method, params = {}) {
  const r = await fetch('/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ window: winSel, method, params }),
  });
  if (r.status === 401) { setConn('auth'); throw new Error('Unauthorized: the token is wrong. Tap "Token".'); }
  let j = {};
  try { j = await r.json(); } catch { /* non-JSON */ }
  if (!r.ok || j.error) throw new Error(j.error || r.statusText);
  return j.result;
}
async function act(btn, method, params, okMsg) {
  if (btn) btn.disabled = true;
  try {
    const res = await rpc(method, params);
    if (okMsg) toast(okMsg);
    return res;
  } catch (e) {
    toast(e.message, true);
    throw e;
  } finally {
    if (btn) btn.disabled = false;
  }
}
function setConn(s) { $('#dot').className = 'dot ' + s; }
function connect() {
  if (es) es.close();
  serverStopped = false;
  $('#reconnect').classList.add('hidden');
  if (!token) { setConn('auth'); return; }
  es = new EventSource('/api/events?token=' + encodeURIComponent(token));
  es.onopen = () => setConn('ok');
  es.addEventListener('state', (e) => { state = JSON.parse(e.data); render(); });
  es.addEventListener('output-backlog', (e) => {
    outputs.clear();
    for (const l of JSON.parse(e.data)) addOutput(l, false);
    renderOutput();
  });
  es.addEventListener('output', (e) => { for (const l of JSON.parse(e.data)) addOutput(l, true); });
  es.addEventListener('stopped', () => {
    // Stop reconnecting, so the token is not sent to whatever program uses the port next.
    serverStopped = true;
    es.close();
    setConn('down');
    $('#reconnect').classList.remove('hidden');
    toast('The server was stopped in VS Code.');
  });
  es.onerror = () => {
    if (serverStopped) return;
    setConn('down');
    if (es.readyState === EventSource.CLOSED) setTimeout(recover, 2500);
  };
}
async function recover() {
  if (serverStopped) return;
  try {
    const r = await fetch('/api/state', { headers: { Authorization: 'Bearer ' + token } });
    // Without a new token, wait until "Token" is tapped instead of asking again and again.
    if (r.status === 401) { setConn('auth'); if (!askToken()) return; }
  } catch { /* server unreachable; retry below */ }
  connect();
}

// ---------- UI helpers ----------
let toastTimer;
function toast(text, err) {
  const t = $('#toast');
  t.textContent = text;
  t.className = err ? 'err' : '';
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.style.display = 'none'), err ? 6000 : 2500);
}
function openModal(title, html) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  $('#modal').classList.add('open');
}
function closeModal() { $('#modal').classList.remove('open'); $('#modalBody').innerHTML = ''; }
function switchTab(name) {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $('#tab-debug').classList.toggle('hidden', name !== 'debug');
  $('#tab-scm').classList.toggle('hidden', name !== 'scm');
  localStorage.setItem('rc-tab', name);
}
function setCount(el, n) { el.textContent = n; el.classList.toggle('hidden', !n); }

// ---------- rendering ----------
function curWin() { return state?.windows.find((w) => w.id === winSel); }

function windowLabel(w) {
  const live = w.debug.sessions.filter((s) => s.state !== 'terminated');
  const mark = live.some((s) => s.state === 'stopped') ? ' ⏸' : live.length ? ' ▶' : '';
  const changes = w.scm.repos.reduce((n, r) => n + r.staged.length + r.changes.length + r.merge.length, 0);
  return w.name + mark + (changes ? ` · ${changes} changes` : '');
}

function renderWindows() {
  const wins = state.windows;
  if (!wins.some((w) => w.id === winSel)) {
    // Window ids change when a window reloads; fall back to the last chosen name.
    const name = localStorage.getItem('rc-window');
    winSel = (wins.find((w) => w.name === name) || wins[0])?.id || '';
  }
  const sel = $('#winSel');
  sel.classList.toggle('hidden', wins.length < 2);
  sel.innerHTML = wins.map((w) => `<option value="${esc(w.id)}" ${w.id === winSel ? 'selected' : ''} title="${esc(w.folders.join('\n'))}">${esc(windowLabel(w))}</option>`).join('');
}

function render() {
  if (!state) return;
  renderWindows();
  if (!curWin()) return;
  renderDebug();
  renderScm();
}

function sessionLabel(s) {
  if (s.state === 'terminated') return '<span class="badge">Ended</span>';
  if (s.state === 'stopped') return `<span class="badge stopped">Paused${s.reason ? ' · ' + esc(s.reason) : ''}</span>`;
  return '<span class="badge running">Running</span>';
}

function renderDebug() {
  const d = curWin().debug;
  const live = d.sessions.filter((s) => s.state !== 'terminated');
  const ended = d.sessions.filter((s) => s.state === 'terminated');
  setCount($('#dbgCount'), live.filter((s) => !s.parentId).length);
  $('#clearEnded').classList.toggle('hidden', !ended.length);

  // Children right after their parent.
  const ordered = [];
  const add = (s, depth) => { ordered.push([s, depth]); live.filter((c) => c.parentId === s.id).forEach((c) => add(c, depth + 1)); };
  live.filter((s) => !s.parentId || !live.some((p) => p.id === s.parentId)).forEach((s) => add(s, 0));
  ended.forEach((s) => ordered.push([s, 0]));

  $('#sessions').innerHTML = ordered.length ? ordered.map(([s, depth]) => {
    const cls = ['card', s.state === 'stopped' ? 'stopped' : '', s.state === 'terminated' ? 'ended' : '', depth ? `depth-${Math.min(depth, 4)}` : ''].join(' ');
    let html = `<div class="${cls}">
      <div class="row"><b class="grow">${esc(s.name)}</b>${sessionLabel(s)}</div>
      <div class="muted">${esc(s.type)}${s.folder ? ' · ' + esc(s.folder) : ''}${s.description ? ' · ' + esc(s.description) : ''}</div>`;
    if (s.state !== 'terminated') {
      const paused = s.state === 'stopped';
      const b = (action, label, title, extra = '') => `<button data-a="dbg" data-s="${esc(s.id)}" data-x="${action}" title="${title}" ${extra}>${label}</button>`;
      html += `<div class="controls">
        ${paused ? b('continue', '▶', 'Continue') : b('pause', '⏸', 'Pause')}
        ${b('stepOver', '↷', 'Step over', paused ? '' : 'disabled')}
        ${b('stepInto', '↓', 'Step into', paused ? '' : 'disabled')}
        ${b('stepOut', '↑', 'Step out', paused ? '' : 'disabled')}
        ${b('restart', '↻', 'Restart')}
        <button class="danger" data-a="dbg" data-s="${esc(s.id)}" data-x="stop" title="Stop">■</button>
      </div>`;
      if (paused && s.frames.length) {
        const shown = allFrames.has(s.id) ? s.frames : s.frames.slice(0, 6);
        html += '<ol class="frames">' + shown.map((f, i) =>
          `<li data-a="frame" data-s="${esc(s.id)}" data-i="${i}">${esc(f.name)} <span class="muted">${esc(f.source || '')}${f.line ? ':' + esc(f.line) : ''}</span></li>`).join('') + '</ol>';
        if (shown.length < s.frames.length) {
          html += `<button class="link" data-a="moreFrames" data-s="${esc(s.id)}">Show all ${s.frames.length} frames</button>`;
        }
      }
    }
    return html + '</div>';
  }).join('') : '<div class="empty">No debug sessions.</div>';

  const groups = {};
  d.configs.forEach((c, i) => (groups[c.folderName] = groups[c.folderName] || []).push([c, i]));
  const names = Object.keys(groups);
  $('#configs').innerHTML = names.length ? names.map((g) =>
    (names.length > 1 ? `<div class="muted group">${esc(g)}</div>` : '') +
    groups[g].map(([c, i]) => `<div class="cfg">
      <div class="grow"><div>${esc(c.name)}</div><div class="muted">${c.compound ? 'compound' : esc(c.type || '') + (c.request ? ' · ' + esc(c.request) : '')}</div></div>
      <button class="small" data-a="start" data-i="${i}" data-nd="1" title="Run without debugging">Run</button>
      <button class="small primary" data-a="start" data-i="${i}">Debug</button>
    </div>`).join('')).join('') : '<div class="empty">No launch configurations found in .vscode/launch.json.</div>';

  // Console session picker: keep selection, default to the newest live session.
  const sel = $('#outSession');
  const all = d.sessions;
  if (!all.some((s) => s.id === outSel)) {
    const pick = [...live].reverse().find((s) => outputs.has(s.id)) || live[live.length - 1] || all[all.length - 1];
    outSel = pick ? pick.id : '';
    renderOutput();
  }
  sel.innerHTML = all.map((s) => `<option value="${esc(s.id)}" ${s.id === outSel ? 'selected' : ''}>${esc(s.name)}${s.state === 'terminated' ? ' (ended)' : ''}</option>`).join('') || '<option value="">No session</option>';
}

function addOutput(l, live) {
  let arr = outputs.get(l.sessionId);
  if (!arr) outputs.set(l.sessionId, (arr = []));
  arr.push(l);
  if (arr.length > 3000) arr.splice(0, arr.length - 3000);
  if (live && l.sessionId === outSel) appendOutput([l]);
}
function appendOutput(lines) {
  const pre = $('#output');
  const stick = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  pre.insertAdjacentHTML('beforeend', lines.map((l) => `<span class="o-${esc(l.category)}">${esc(l.text)}</span>`).join(''));
  if (stick) pre.scrollTop = pre.scrollHeight;
}
function renderOutput() {
  $('#output').innerHTML = '';
  appendOutput(outputs.get(outSel) || []);
}

function splitPath(rel) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? [rel, ''] : [rel.slice(i + 1), rel.slice(0, i)];
}
function currentRepo() { return curWin()?.scm.repos.find((r) => r.root === repoSel); }

function renderScm() {
  const s = curWin().scm;
  const err = $('#scmError');
  err.textContent = s.error || (s.repos.length ? '' : 'No Git repositories open in this window.');
  err.classList.toggle('hidden', !err.textContent);
  if (!s.repos.some((r) => r.root === repoSel)) repoSel = s.repos[0]?.root || '';
  const sel = $('#repoSel');
  sel.classList.toggle('hidden', s.repos.length < 2);
  sel.innerHTML = s.repos.map((r) => `<option value="${esc(r.root)}" ${r.root === repoSel ? 'selected' : ''}>${esc(r.name)} (${esc(r.branch)})</option>`).join('');
  setCount($('#scmCount'), s.repos.reduce((n, r) => n + r.staged.length + r.changes.length + r.merge.length, 0));

  const r = currentRepo();
  if (!r) { $('#repoHead').innerHTML = ''; $('#lists').innerHTML = ''; return; }
  const msg = $('#msg');
  if (msgRepo !== r.root) { msgRepo = r.root; msg.value = r.message || ''; }
  else if (!msg.value && document.activeElement !== msg && r.message) msg.value = r.message;

  const sync = r.upstream ? ` <span class="muted">${esc(r.upstream)} ↓${r.behind} ↑${r.ahead}</span>` : (r.hasRemote ? ' <span class="muted">no upstream</span>' : '');
  $('#repoHead').innerHTML = `<div class="row"><button data-a="branches" title="Switch branch">⎇ ${esc(r.branch)}</button>${sync}</div>
    <div class="controls">
      <button class="small" data-a="git" data-x="fetch" ${r.hasRemote ? '' : 'disabled'}>Fetch</button>
      <button class="small" data-a="git" data-x="pull" ${r.upstream ? '' : 'disabled'}>Pull${r.behind ? ' ' + r.behind : ''}</button>
      <button class="small" data-a="git" data-x="push" ${r.hasRemote && !r.detached ? '' : 'disabled'}>Push${r.ahead ? ' ' + r.ahead : ''}</button>
    </div>`;

  const fileRow = (f, group, i) => {
    const [name, dir] = splitPath(f.rel);
    const btns = group === 'staged'
      ? `<button class="small" data-a="unstage" data-g="${group}" data-i="${i}" title="Unstage">−</button>`
      : `${group === 'changes' ? `<button class="small danger" data-a="discard" data-g="${group}" data-i="${i}" title="Discard changes">↺</button>` : ''}
         <button class="small" data-a="stage" data-g="${group}" data-i="${i}" title="${group === 'merge' ? 'Mark resolved' : 'Stage'}">+</button>`;
    return `<div class="file"><span class="st st-${esc(f.status)}" title="${esc(f.label)}">${esc(f.status)}</span>
      <span class="name" data-a="diff" data-g="${group}" data-i="${i}">${esc(name)}<span class="dir">${esc(dir)}</span></span>${btns}</div>`;
  };
  const list = (title, files, group, actions) => !files.length && group !== 'changes' ? '' :
    `<section><h2>${title} <span class="muted">${files.length}</span><span class="sp"></span>${files.length ? actions : ''}</h2>
     ${files.map((f, i) => fileRow(f, group, i)).join('') || '<div class="empty">No changes.</div>'}</section>`;
  $('#lists').innerHTML =
    list('Merge changes', r.merge, 'merge', '') +
    list('Staged changes', r.staged, 'staged', '<button class="link" data-a="unstageAll">Unstage all</button>') +
    list('Changes', r.changes, 'changes', '<button class="link danger" data-a="discardAll">Discard all</button><button class="link" data-a="stageAll">Stage all</button>');
}

// ---------- modals ----------
function renderDiff(text) {
  return '<pre>' + text.split('\n').map((line) => {
    let c = '';
    if (/^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) c = 'd-meta';
    else if (line.startsWith('@@')) c = 'd-hunk';
    else if (line.startsWith('+')) c = 'd-add';
    else if (line.startsWith('-')) c = 'd-del';
    return `<span class="${c}">${esc(line)}</span>`;
  }).join('\n') + '</pre>';
}

async function showVariables(sessionId, frame) {
  openModal(`${frame.name} · ${frame.source || ''}${frame.line ? ':' + frame.line : ''}`, '<div class="empty">Loading…</div>');
  try {
    const scopes = await rpc('debug.scopes', { sessionId, frameId: frame.id });
    const body = $('#modalBody');
    body.innerHTML = '<div class="var">' + scopes.map((s, i) =>
      `<details data-s="${esc(sessionId)}" data-ref="${Number(s.ref) || 0}" ${!s.expensive && i === 0 ? 'open' : ''}><summary><b>${esc(s.name)}</b></summary><div class="kids"></div></details>`).join('') + '</div>';
    body.querySelectorAll('details[open]').forEach(loadVars);
  } catch (e) {
    $('#modalBody').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}
async function loadVars(det) {
  if (det.dataset.loaded) return;
  det.dataset.loaded = '1';
  const kids = det.querySelector(':scope > .kids');
  kids.innerHTML = '<div class="leaf muted">…</div>';
  try {
    const vars = await rpc('debug.variables', { sessionId: det.dataset.s, ref: Number(det.dataset.ref) });
    kids.innerHTML = vars.map((v) => {
      const label = `<span class="k">${esc(v.name)}</span>: <span class="v">${esc(v.value)}</span>`;
      return v.ref > 0
        ? `<details data-s="${esc(det.dataset.s)}" data-ref="${Number(v.ref) || 0}"><summary>${label}</summary><div class="kids"></div></details>`
        : `<div class="leaf">${label}</div>`;
    }).join('') || '<div class="leaf muted">(empty)</div>';
  } catch (e) {
    kids.innerHTML = `<div class="leaf muted">${esc(e.message)}</div>`;
  }
}

async function showBranches() {
  const r = currentRepo();
  if (!r) return;
  openModal('Branches · ' + r.name, '<div class="empty">Loading…</div>');
  try {
    const res = await rpc('scm.branches', { root: r.root });
    $('#modalBody').innerHTML = `<form class="inline spaced" id="newBranch"><input id="newBranchName" placeholder="New branch from current HEAD" autocapitalize="off" spellcheck="false"><button class="primary">Create</button></form>` +
      res.local.map((b) => `<button class="branch ${b === res.current ? 'cur' : ''}" data-a="checkout" data-ref="${esc(b)}">${b === res.current ? '● ' : ''}${esc(b)}</button>`).join('');
    $('#newBranch').onsubmit = async (e) => {
      e.preventDefault();
      const name = $('#newBranchName').value.trim();
      if (!name) return;
      await act(e.submitter, 'scm.createBranch', { root: r.root, name }, `Created and switched to ${name}`).then(closeModal, () => {});
    };
  } catch (e) {
    $('#modalBody').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

// ---------- events ----------
const fileOf = (b) => currentRepo()?.[b.dataset.g]?.[Number(b.dataset.i)];
const ignore = () => {};

const actions = {
  token: () => { askToken(); connect(); },
  reconnect: () => connect(),
  closeModal,
  clearEnded: (b) => act(b, 'debug.clearEnded').catch(ignore),
  clearOut: () => { outputs.delete(outSel); renderOutput(); },
  dbg: (b) => act(b, 'debug.action', { sessionId: b.dataset.s, action: b.dataset.x }).catch(ignore),
  start: (b) => {
    const c = curWin().debug.configs[Number(b.dataset.i)];
    const noDebug = !!b.dataset.nd;
    act(b, 'debug.start', { folder: c.folder, name: c.name, noDebug }, `${noDebug ? 'Running' : 'Debugging'} ${c.name}`).catch(ignore);
  },
  moreFrames: (b) => { allFrames.add(b.dataset.s); renderDebug(); },
  frame: (b) => {
    const s = curWin().debug.sessions.find((x) => x.id === b.dataset.s);
    const f = s?.frames[Number(b.dataset.i)];
    if (f) showVariables(s.id, f);
  },
  git: (b) => {
    const r = currentRepo();
    const op = b.dataset.x;
    act(b, 'scm.' + op, { root: r.root }, { fetch: 'Fetched', pull: 'Pulled', push: 'Pushed' }[op]).catch(ignore);
  },
  stage: (b) => { const f = fileOf(b); if (f) act(b, 'scm.stage', { root: repoSel, paths: [f.path] }).catch(ignore); },
  unstage: (b) => { const f = fileOf(b); if (f) act(b, 'scm.unstage', { root: repoSel, paths: [f.path] }).catch(ignore); },
  discard: (b) => {
    const f = fileOf(b);
    if (!f) return;
    const what = f.status === 'U' ? `Delete untracked file ${f.rel}?` : `Discard changes in ${f.rel}?`;
    if (confirm(what + ' This cannot be undone.')) act(b, 'scm.discard', { root: repoSel, paths: [f.path] }).catch(ignore);
  },
  stageAll: (b) => act(b, 'scm.stage', { root: repoSel, paths: currentRepo().changes.map((f) => f.path) }).catch(ignore),
  unstageAll: (b) => act(b, 'scm.unstage', { root: repoSel, paths: currentRepo().staged.map((f) => f.path) }).catch(ignore),
  discardAll: (b) => {
    const files = currentRepo().changes;
    if (confirm(`Discard ALL ${files.length} unstaged changes? Untracked files will be deleted. This cannot be undone.`)) {
      act(b, 'scm.discard', { root: repoSel, paths: files.map((f) => f.path) }).catch(ignore);
    }
  },
  diff: async (b) => {
    const f = fileOf(b);
    if (!f) return;
    openModal(f.rel, '<div class="empty">Loading…</div>');
    try {
      const text = await rpc('scm.diff', { root: repoSel, path: f.path, group: b.dataset.g });
      $('#modalBody').innerHTML = renderDiff(text);
    } catch (e) {
      $('#modalBody').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  },
  commit: async (b) => {
    const r = currentRepo();
    if (!r) return;
    const message = $('#msg').value;
    if (!message.trim()) { toast('Enter a commit message', true); return; }
    let stageAll = false;
    if (!r.staged.length) {
      if (!r.changes.length) { toast('Nothing to commit', true); return; }
      if (!confirm('Nothing is staged. Stage all changes and commit?')) return;
      stageAll = true;
    }
    try {
      await act(b, 'scm.commit', { root: r.root, message, stageAll }, 'Committed');
      $('#msg').value = '';
    } catch { /* toast shown */ }
  },
  branches: showBranches,
  checkout: (b) => act(b, 'scm.checkout', { root: repoSel, ref: b.dataset.ref }, `Switched to ${b.dataset.ref}`).then(closeModal, ignore),
};

document.addEventListener('click', (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) { switchTab(tab.dataset.tab); return; }
  const b = e.target.closest('[data-a]');
  if (b && actions[b.dataset.a]) { e.preventDefault(); actions[b.dataset.a](b); }
});
$('#modalBody').addEventListener('toggle', (e) => { if (e.target.matches('details[data-ref]') && e.target.open) loadVars(e.target); }, true);
$('#winSel').onchange = (e) => {
  winSel = e.target.value;
  localStorage.setItem('rc-window', curWin()?.name || '');
  closeModal();
  render();
};
$('#outSession').onchange = (e) => { outSel = e.target.value; renderOutput(); };
$('#repoSel').onchange = (e) => { repoSel = e.target.value; render(); };
$('#msg').addEventListener('change', () => { if (repoSel) rpc('scm.setMessage', { root: repoSel, message: $('#msg').value }).catch(ignore); });
$('#evalForm').onsubmit = async (e) => {
  e.preventDefault();
  const input = $('#evalInput');
  const expression = input.value.trim();
  if (!expression || !outSel) return;
  const sessionId = outSel;
  const echo = (text, category) => addOutput({ sessionId, category, text }, true);
  echo('> ' + expression + '\n', 'eval');
  try {
    const r = await rpc('debug.evaluate', { sessionId, expression });
    echo(r.result + '\n', 'stdout');
    input.value = '';
  } catch (err) {
    echo(err.message + '\n', 'stderr');
  }
};
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

const hashTab = safeDecode(location.hash).match(/tab=(debug|scm)/);
initToken();
switchTab(hashTab ? hashTab[1] : localStorage.getItem('rc-tab') || 'debug');
connect();
