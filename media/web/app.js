// Couch Remote web UI. Served by the extension with a Content-Security-Policy that only allows this script.
'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (name, cls = '') => `<svg class="ic${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const empty = (ic, text, hint) =>
  `<div class="empty">${icon(ic)}<div>${esc(text)}${hint ? `<div class="hint">${esc(hint)}</div>` : ''}</div></div>`;
const loading = () => '<div class="loading">Loading</div>';
const ignore = () => {};
/** Keyboard hints only make sense with a keyboard and a mouse. */
const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;
const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl';

let token = '';
let state = null;
let winSel = '';
let es = null;
/** Set when the server was stopped in VS Code: the page then waits for "Reconnect". */
let serverStopped = false;
let conn = '';
let outSel = '';
let repoSel = '';
let msgRepo = '';
const outputs = new Map();
const allFrames = new Set();
const evalHistory = [];
let evalPos = 0;

// ---------- auth & transport ----------
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}
/** Takes a URL with #token=…, or the token itself. */
function tokenFrom(text) {
  const t = safeDecode(String(text).trim());
  const m = t.match(/token=([^&\s]+)/);
  return m ? m[1] : t;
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
}
/** Asks for the URL or token, and connects with it. */
async function askToken() {
  const ok = await openDialog({
    title: 'Connect to VS Code',
    body: `<p>Paste the URL from VS Code, or only its access token.</p>
      <input id="tokenInput" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="http://…/#token=…" aria-label="URL or access token">
      <p class="hint">In VS Code, open the Couch Remote view and use <b>Copy URL</b>, or run <b>Couch Remote: Show Connection URL</b>.</p>`,
    confirm: 'Connect',
    focus: '#tokenInput',
  });
  const value = ok ? tokenFrom($('#tokenInput').value) : '';
  if (!value) return;
  token = value;
  localStorage.setItem('rc-token', token);
  connect();
}
async function rpc(method, params = {}) {
  const r = await fetch('/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ window: winSel, method, params }),
  });
  if (r.status === 401) {
    setConn('auth');
    throw new Error('The access token is not valid. Enter the current one.');
  }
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

const CONNECTION = {
  connecting: { text: 'Connecting…' },
  ok: { text: 'Connected' },
  down: { text: 'Reconnecting…', banner: 'Lost the connection to VS Code. Reconnecting…' },
  stopped: { text: 'Stopped', banner: 'The server was stopped in VS Code.', action: ['reconnect', 'Reconnect'] },
  auth: { text: 'Token needed', banner: 'Enter the access token to control VS Code.', action: ['token', 'Enter token'] },
};
function setConn(name) {
  const before = conn;
  conn = name;
  const c = CONNECTION[name];
  $('#conn').dataset.state = name;
  $('#connText').textContent = c.text;
  const banner = $('#banner');
  banner.classList.toggle('hidden', !c.banner);
  banner.dataset.state = name;
  $('#bannerText').textContent = c.banner || '';
  const action = $('#bannerAction');
  action.classList.toggle('hidden', !c.action);
  if (c.action) {
    action.dataset.a = c.action[0];
    action.textContent = c.action[1];
  }
  if (name === 'auth' && before !== 'auth' && !dialogOpen()) void askToken();
}
function connect() {
  if (es) es.close();
  serverStopped = false;
  if (!token) { setConn('auth'); return; }
  setConn('connecting');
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
    setConn('stopped');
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
    // Wait for a new token instead of trying the old one again and again.
    if (r.status === 401) { setConn('auth'); return; }
  } catch { /* server unreachable; retry below */ }
  connect();
}

// ---------- toast, sheet and dialog ----------
let toastTimer;
function toast(text, err) {
  const t = $('#toast');
  t.innerHTML = `${icon(err ? 'info' : 'check')}<span></span>`;
  t.lastElementChild.textContent = text;
  t.className = err ? 'show err' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), err ? 6000 : 2500);
}

/** Increases with every sheet, so a late answer cannot fill a sheet opened since. */
let sheetTicket = 0;
let sheetReturnFocus = null;
function openModal(title, sub, html) {
  if (!$('#modal').classList.contains('open')) sheetReturnFocus = document.activeElement;
  $('#modalTitle').textContent = title;
  $('#modalSub').textContent = sub || '';
  $('#modalBody').innerHTML = html;
  $('#modal').classList.add('open');
  $('#modalClose').focus();
  return ++sheetTicket;
}
function fillModal(ticket, html) {
  if (ticket === sheetTicket && $('#modal').classList.contains('open')) $('#modalBody').innerHTML = html;
}
function closeModal() {
  if (!$('#modal').classList.contains('open')) return;
  sheetTicket++;
  $('#modal').classList.remove('open');
  $('#modalBody').innerHTML = '';
  sheetReturnFocus?.focus?.();
}

let dialogDone = null;
const dialogOpen = () => !!dialogDone;
/** Shows a dialog; resolves with true when it is confirmed. */
function openDialog({ title, body, confirm = 'OK', cancel = 'Cancel', danger = false, focus }) {
  dialogDone?.(false);
  const returnFocus = document.activeElement;
  $('#dialogTitle').textContent = title;
  $('#dialogBody').innerHTML = body;
  const ok = $('#dialogOk');
  ok.textContent = confirm;
  ok.className = 'btn ' + (danger ? 'danger-solid' : 'primary');
  $('#dialogCancel').textContent = cancel;
  $('#dialog').classList.add('open');
  ($(focus || '#dialogOk') || ok).focus();
  return new Promise((resolve) => {
    dialogDone = (result) => {
      dialogDone = null;
      $('#dialog').classList.remove('open');
      returnFocus?.focus?.();
      resolve(result);
    };
  });
}
/** Asks before something that cannot be undone; Cancel has the focus, so Enter does not destroy anything. */
const confirmAction = (title, text, confirm) =>
  openDialog({ title, body: `<p>${esc(text)}</p>`, confirm, danger: true, focus: '#dialogCancel' });

// ---------- tabs ----------
function switchTab(name) {
  $('#panes').dataset.current = name;
  $$('.tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  localStorage.setItem('rc-tab', name);
}
function setCount(kind, n) {
  $$(`[data-count="${kind}"]`).forEach((el) => {
    el.textContent = n;
    el.classList.toggle('hidden', !n);
  });
}

// ---------- rendering ----------
function curWin() { return state?.windows.find((w) => w.id === winSel); }
function changeCount(w) { return w.scm.repos.reduce((n, r) => n + r.staged.length + r.changes.length + r.merge.length, 0); }

function windowLabel(w) {
  const live = w.debug.sessions.filter((s) => s.state !== 'terminated');
  const status = live.some((s) => s.state === 'stopped') ? 'paused' : live.length ? 'running' : '';
  const changes = changeCount(w);
  return [w.name, status, changes ? plural(changes, 'change') : ''].filter(Boolean).join(' · ');
}

function renderWindows() {
  const wins = state.windows;
  if (!wins.some((w) => w.id === winSel)) {
    // Window ids change when a window reloads; fall back to the last chosen name.
    const name = localStorage.getItem('rc-window');
    winSel = (wins.find((w) => w.name === name) || wins[0])?.id || '';
  }
  $('#winPicker').classList.toggle('hidden', wins.length < 2);
  $('#winSel').innerHTML = wins
    .map((w) => `<option value="${esc(w.id)}" ${w.id === winSel ? 'selected' : ''}>${esc(windowLabel(w))}</option>`)
    .join('');
  const w = curWin();
  document.title = w ? `${w.name} · Couch Remote` : 'Couch Remote';
}

function render() {
  if (!state) return;
  renderWindows();
  const w = curWin();
  if (!w) return;
  renderDebug(w);
  renderScm(w);
}

function sessionCard(s, depth, hasChild) {
  const paused = s.state === 'stopped';
  const ended = s.state === 'terminated';
  const reason = s.reason && s.reason !== 'pause' ? ' · ' + esc(s.reason) : '';
  const badge = ended
    ? '<span class="badge">Ended</span>'
    : paused
      ? `<span class="badge paused">${icon('pause', 'sm')}Paused${reason}</span>`
      : '<span class="badge running"><span class="pulse"></span>Running</span>';
  const meta = [s.type, s.folder, s.description].filter(Boolean).map(esc).join(' · ');
  const cls = ['card', 'session', paused && 'paused', ended && 'ended', depth && 'child', hasChild && 'has-child'].filter(Boolean).join(' ');
  let html = `<article class="${cls}"><div class="card-head"><div class="title">${esc(s.name)}</div>${badge}</div>${meta ? `<div class="meta">${meta}</div>` : ''}`;
  if (!ended) {
    const tool = (action, ic, label, key, { cls = '', off = false } = {}) =>
      `<button type="button" class="tool${cls ? ' ' + cls : ''}" data-a="dbg" data-s="${esc(s.id)}" data-x="${action}" title="${label}${key && finePointer ? ` (${key})` : ''}" aria-label="${label}"${off ? ' disabled' : ''}>${icon(ic)}</button>`;
    html += `<div class="toolbar" role="toolbar" aria-label="Debug actions">
      ${paused ? tool('continue', 'play', 'Continue', 'F5', { cls: 'primary' }) : tool('pause', 'pause', 'Pause', 'F6')}
      ${tool('stepOver', 'step-over', 'Step Over', 'F10', { off: !paused })}
      ${tool('stepInto', 'step-into', 'Step Into', 'F11', { off: !paused })}
      ${tool('stepOut', 'step-out', 'Step Out', 'Shift+F11', { off: !paused })}
      ${tool('restart', 'restart', 'Restart')}
      ${tool('stop', 'stop', 'Stop', '', { cls: 'danger' })}
    </div>`;
    if (paused && s.frames.length) {
      const shown = allFrames.has(s.id) ? s.frames : s.frames.slice(0, 6);
      html += `<div class="stack"><div class="stack-title">Call stack</div><ol class="frames">${shown
        .map((f, i) => `<li><button type="button" class="frame${i === 0 ? ' top' : ''}" data-a="frame" data-s="${esc(s.id)}" data-i="${i}" title="Show variables">
          <span class="txt"><span class="fn">${esc(f.name)}</span><span class="loc">${esc(f.source || '')}${f.line ? ':' + esc(f.line) : ''}</span></span>${icon('chevron', 'chev')}</button></li>`)
        .join('')}</ol>`;
      if (shown.length < s.frames.length) {
        html += `<button type="button" class="btn ghost small" data-a="moreFrames" data-s="${esc(s.id)}">Show all ${s.frames.length} frames</button>`;
      }
      html += '</div>';
    }
  }
  return html + '</article>';
}

function renderDebug(w) {
  const d = w.debug;
  const live = d.sessions.filter((s) => s.state !== 'terminated');
  const ended = d.sessions.filter((s) => s.state === 'terminated');
  setCount('debug', live.filter((s) => !s.parentId).length);
  $('#clearEnded').classList.toggle('hidden', !ended.length);

  // Children right after their parent.
  const ordered = [];
  const add = (s, depth) => { ordered.push([s, depth]); live.filter((c) => c.parentId === s.id).forEach((c) => add(c, depth + 1)); };
  live.filter((s) => !s.parentId || !live.some((p) => p.id === s.parentId)).forEach((s) => add(s, 0));
  ended.forEach((s) => ordered.push([s, 0]));
  $('#sessions').innerHTML = ordered.length
    ? ordered.map(([s, depth], i) => sessionCard(s, depth, ordered[i + 1]?.[1] > 0)).join('')
    : empty('debug', 'No debug sessions.', 'Start one from the launch configurations.');

  const groups = new Map();
  d.configs.forEach((c, i) => {
    if (!groups.has(c.folderName)) groups.set(c.folderName, []);
    groups.get(c.folderName).push([c, i]);
  });
  $('#configs').innerHTML = groups.size
    ? [...groups].map(([name, items]) =>
      (groups.size > 1 ? `<div class="sub-label">${esc(name)}</div>` : '') +
      `<div class="list">${items.map(([c, i]) => `<div class="item">
        <div class="main"><div class="title">${esc(c.name)}</div><div class="meta">${c.compound ? 'Compound' : [c.type, c.request].filter(Boolean).map(esc).join(' · ')}</div></div>
        <div class="actions">
          <button type="button" class="btn small" data-a="start" data-i="${i}" data-nd="1" title="Run without debugging">${icon('run')}<span>Run</span></button>
          <button type="button" class="btn small primary" data-a="start" data-i="${i}" title="Start debugging">${icon('play')}<span>Debug</span></button>
        </div></div>`).join('')}</div>`).join('')
    : empty('info', 'No launch configurations.', 'Add them to .vscode/launch.json in VS Code.');

  // Console session picker: keep the selection, default to the newest live session.
  const sel = $('#outSession');
  const all = d.sessions;
  if (!all.some((s) => s.id === outSel)) {
    const pick = [...live].reverse().find((s) => outputs.has(s.id)) || live[live.length - 1] || all[all.length - 1];
    outSel = pick ? pick.id : '';
    renderOutput();
  }
  sel.innerHTML = all.map((s) => `<option value="${esc(s.id)}" ${s.id === outSel ? 'selected' : ''}>${esc(s.name)}${s.state === 'terminated' ? ' (ended)' : ''}</option>`).join('') ||
    '<option value="">No session</option>';
  sel.disabled = !all.length;
  const target = all.find((s) => s.id === outSel);
  const canEval = !!target && target.state !== 'terminated';
  $('#evalInput').disabled = !canEval;
  $('#evalForm button').disabled = !canEval;
  $('#evalInput').placeholder = !canEval ? 'Start a session to evaluate expressions' : target.state === 'stopped' ? 'Evaluate in the paused frame' : 'Evaluate an expression';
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

function renderScm(w) {
  const s = w.scm;
  const problem = s.error || (s.repos.length ? '' : 'No Git repositories are open in this window.');
  const err = $('#scmError');
  err.innerHTML = problem ? empty('branch', problem) : '';
  err.classList.toggle('hidden', !problem);
  if (!s.repos.some((r) => r.root === repoSel)) repoSel = s.repos[0]?.root || '';
  $('#repoPicker').classList.toggle('hidden', s.repos.length < 2);
  $('#repoSel').innerHTML = s.repos
    .map((r) => `<option value="${esc(r.root)}" ${r.root === repoSel ? 'selected' : ''}>${esc(r.name)} · ${esc(r.branch)}</option>`)
    .join('');
  setCount('scm', changeCount(w));

  const r = currentRepo();
  $('#repoBody').classList.toggle('hidden', !r);
  if (!r) return;
  const msg = $('#msg');
  if (msgRepo !== r.root) { msgRepo = r.root; msg.value = r.message || ''; }
  else if (!msg.value && document.activeElement !== msg && r.message) msg.value = r.message;

  const upstream = r.upstream
    ? `<span class="upstream" title="Upstream branch">${esc(r.upstream)}<span class="chip" title="Commits to pull">${icon('pull', 'sm')}${r.behind}</span><span class="chip" title="Commits to push">${icon('push', 'sm')}${r.ahead}</span></span>`
    : `<span class="upstream">${r.hasRemote ? 'Not published yet' : 'No remote'}</span>`;
  $('#repoHead').innerHTML = `<div class="branch-row">
      <button type="button" class="btn branch-btn" data-a="branches" title="Switch or create a branch">${icon('branch')}<span class="bname">${esc(r.branch)}</span>${icon('chevron-down', 'chev')}</button>
      ${upstream}
    </div>
    <div class="seg">
      <button type="button" class="btn" data-a="git" data-x="fetch" ${r.hasRemote ? '' : 'disabled'}>${icon('fetch')}<span>Fetch</span></button>
      <button type="button" class="btn" data-a="git" data-x="pull" ${r.upstream ? '' : 'disabled'}>${icon('pull')}<span>Pull${r.behind ? ' ' + r.behind : ''}</span></button>
      <button type="button" class="btn" data-a="git" data-x="push" ${r.hasRemote && !r.detached ? '' : 'disabled'}>${icon('push')}<span>${r.upstream || !r.hasRemote ? 'Push' : 'Publish'}${r.ahead ? ' ' + r.ahead : ''}</span></button>
    </div>`;

  // Without staged files, Commit stages everything first, as in VS Code.
  $('#commitLabel').textContent = r.staged.length || !r.changes.length ? 'Commit' : 'Commit all';
  $('#commitBtn').disabled = !r.staged.length && !r.changes.length;

  const fileRow = (f, group, i) => {
    const [name, dir] = splitPath(f.rel);
    const btn = (a, ic, label, cls = '') =>
      `<button type="button" class="icon-btn${cls ? ' ' + cls : ''}" data-a="${a}" data-g="${group}" data-i="${i}" title="${label}" aria-label="${label}: ${esc(f.rel)}">${icon(ic)}</button>`;
    const actions = group === 'staged'
      ? btn('unstage', 'minus', 'Unstage')
      : (group === 'changes' ? btn('discard', 'discard', 'Discard changes', 'danger') : '') +
        btn('stage', group === 'merge' ? 'check' : 'plus', group === 'merge' ? 'Mark as resolved' : 'Stage');
    return `<div class="item file"><span class="st st-${esc(f.status)}" title="${esc(f.label)}">${esc(f.status)}</span>
      <button type="button" class="fname" data-a="diff" data-g="${group}" data-i="${i}" title="Show the changes"><span class="n">${esc(name)}</span><span class="d">${esc(dir)}</span></button>
      <div class="actions">${actions}</div></div>`;
  };
  const list = (title, files, group, actions) => !files.length && group !== 'changes' ? '' :
    `<section class="group"><h3 class="group-head"><span>${title}</span><span class="pill">${files.length}</span><span class="sp"></span>${files.length ? actions : ''}</h3>
     ${files.length ? `<div class="list">${files.map((f, i) => fileRow(f, group, i)).join('')}</div>` : empty('check', 'No changes.')}</section>`;
  $('#lists').innerHTML =
    list('Merge changes', r.merge, 'merge', '') +
    list('Staged changes', r.staged, 'staged', `<button type="button" class="btn ghost small" data-a="unstageAll">${icon('minus')}<span>Unstage all</span></button>`) +
    list('Changes', r.changes, 'changes', `<button type="button" class="btn ghost small danger" data-a="discardAll">${icon('discard')}<span>Discard all</span></button><button type="button" class="btn ghost small" data-a="stageAll">${icon('plus')}<span>Stage all</span></button>`);
}

// ---------- sheets ----------
function renderDiff(text) {
  const rows = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const line = (cls, o, n, sign, t) =>
    `<div class="dl ${cls}"><span class="ln o">${o}</span><span class="ln n">${n}</span><span class="tx"><span class="sg">${sign}</span>${esc(t)}</span></div>`;
  const note = (t) => `<div class="dl note"><span class="tx">${esc(t)}</span></div>`;
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) { inHunk = false; continue; }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      inHunk = true;
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      rows.push(`<div class="dl hunk"><span class="tx">${esc(l)}</span></div>`);
    } else if (!inHunk) {
      // File headers: only show what a reader cares about.
      if (l.startsWith('new file mode')) rows.push(note('New file'));
      else if (l.startsWith('deleted file mode')) rows.push(note('Deleted file'));
      else if (l && !/^(index |--- |\+\+\+ |old mode |new mode |similarity index )/.test(l)) rows.push(note(l));
    } else if (l.startsWith('+')) rows.push(line('add', '', newNo++, '+', l.slice(1)));
    else if (l.startsWith('-')) rows.push(line('del', oldNo++, '', '−', l.slice(1)));
    else if (l.startsWith(' ')) rows.push(line('ctx', oldNo++, newNo++, '', l.slice(1)));
    else if (l.startsWith('\\')) rows.push(note(l.slice(2)));
    else if (l) rows.push(note(l));
  }
  return rows.length ? `<div class="diff">${rows.join('')}</div>` : empty('check', 'No changes to show.');
}

async function showVariables(sessionId, frame) {
  const ticket = openModal(frame.name, `${frame.source || ''}${frame.line ? ':' + frame.line : ''}`, loading());
  try {
    const scopes = await rpc('debug.scopes', { sessionId, frameId: frame.id });
    fillModal(ticket, scopes.length
      ? `<div class="vars">${scopes.map((s, i) =>
        `<details class="scope" data-s="${esc(sessionId)}" data-ref="${Number(s.ref) || 0}" ${!s.expensive && i === 0 ? 'open' : ''}><summary>${esc(s.name)}</summary><div class="kids"></div></details>`).join('')}</div>`
      : empty('info', 'This frame has no variables.'));
    if (ticket === sheetTicket) $('#modalBody').querySelectorAll('details[open]').forEach(loadVars);
  } catch (e) {
    fillModal(ticket, empty('info', e.message));
  }
}
async function loadVars(det) {
  if (det.dataset.loaded) return;
  det.dataset.loaded = '1';
  const kids = det.querySelector(':scope > .kids');
  kids.innerHTML = '<div class="leaf loading"></div>';
  try {
    const vars = await rpc('debug.variables', { sessionId: det.dataset.s, ref: Number(det.dataset.ref) });
    kids.innerHTML = vars.map((v) => {
      const label = `<span class="k">${esc(v.name)}</span>: <span class="v">${esc(v.value)}</span>`;
      return v.ref > 0
        ? `<details data-s="${esc(det.dataset.s)}" data-ref="${Number(v.ref) || 0}"><summary><span>${label}</span></summary><div class="kids"></div></details>`
        : `<div class="leaf">${label}</div>`;
    }).join('') || '<div class="leaf hint">(empty)</div>';
  } catch (e) {
    kids.innerHTML = `<div class="leaf hint">${esc(e.message)}</div>`;
  }
}

async function showBranches() {
  const r = currentRepo();
  if (!r) return;
  const ticket = openModal('Branches', r.name, loading());
  try {
    const res = await rpc('scm.branches', { root: r.root });
    fillModal(ticket, `<form class="new-branch" id="newBranch">
        <input id="newBranchName" placeholder="New branch from ${esc(res.current || 'HEAD')}" aria-label="New branch name" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go">
        <button class="btn primary">${icon('plus')}<span>Create</span></button>
      </form>
      <div class="sub-label">Switch to</div>
      <div class="list">${res.local.map((b) => `<button type="button" class="item branch-item${b === res.current ? ' cur' : ''}" data-a="checkout" data-ref="${esc(b)}"${b === res.current ? ' aria-current="true"' : ''}>${icon(b === res.current ? 'check' : 'branch')}<span class="main title">${esc(b)}</span></button>`).join('')}</div>`);
    const form = $('#newBranch');
    if (!form) return;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const name = $('#newBranchName').value.trim();
      if (!name) return;
      await act(e.submitter, 'scm.createBranch', { root: r.root, name }, `Created and switched to ${name}`).then(closeModal, ignore);
    };
  } catch (e) {
    fillModal(ticket, empty('info', e.message));
  }
}

// ---------- actions ----------
const fileOf = (b) => currentRepo()?.[b.dataset.g]?.[Number(b.dataset.i)];

const actions = {
  token: () => askToken(),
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
  moreFrames: (b) => { allFrames.add(b.dataset.s); render(); },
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
  discard: async (b) => {
    const f = fileOf(b);
    if (!f) return;
    const untracked = f.status === 'U';
    const ok = await confirmAction(
      untracked ? 'Delete this file?' : 'Discard changes?',
      `${untracked ? `${f.rel} is not tracked by Git and will be deleted.` : `The changes in ${f.rel} will be lost.`} This cannot be undone.`,
      untracked ? 'Delete file' : 'Discard',
    );
    if (ok) act(b, 'scm.discard', { root: repoSel, paths: [f.path] }).catch(ignore);
  },
  stageAll: (b) => act(b, 'scm.stage', { root: repoSel, paths: currentRepo().changes.map((f) => f.path) }).catch(ignore),
  unstageAll: (b) => act(b, 'scm.unstage', { root: repoSel, paths: currentRepo().staged.map((f) => f.path) }).catch(ignore),
  discardAll: async (b) => {
    const files = currentRepo().changes;
    const untracked = files.filter((f) => f.status === 'U').length;
    const ok = await confirmAction(
      `Discard all ${plural(files.length, 'change')}?`,
      `${untracked ? `${plural(untracked, 'untracked file')} will be deleted. ` : ''}This cannot be undone.`,
      'Discard all',
    );
    if (ok) act(b, 'scm.discard', { root: repoSel, paths: files.map((f) => f.path) }).catch(ignore);
  },
  diff: async (b) => {
    const f = fileOf(b);
    if (!f) return;
    const [name, dir] = splitPath(f.rel);
    const group = b.dataset.g;
    const ticket = openModal(name, [dir, { staged: 'Staged', changes: 'Changes', merge: 'Merge' }[group]].filter(Boolean).join(' · '), loading());
    try {
      fillModal(ticket, renderDiff(await rpc('scm.diff', { root: repoSel, path: f.path, group })));
    } catch (e) {
      fillModal(ticket, empty('info', e.message));
    }
  },
  commit: async (b) => {
    const r = currentRepo();
    if (!r) return;
    const message = $('#msg').value;
    if (!message.trim()) {
      toast('Enter a commit message', true);
      $('#msg').focus();
      return;
    }
    const stageAll = !r.staged.length;
    if (stageAll && !r.changes.length) { toast('Nothing to commit', true); return; }
    try {
      await act(b, 'scm.commit', { root: r.root, message, stageAll }, stageAll ? `Committed ${plural(r.changes.length, 'change')}` : 'Committed');
      $('#msg').value = '';
    } catch { /* toast shown */ }
  },
  branches: showBranches,
  checkout: (b) => act(b, 'scm.checkout', { root: repoSel, ref: b.dataset.ref }, `Switched to ${b.dataset.ref}`).then(closeModal, ignore),
};

/** The session that a debug key acts on: the console's session when it fits, else the first that does. */
function sessionFor(action) {
  const wanted = action === 'pause' ? 'running' : 'stopped';
  const fits = (curWin()?.debug.sessions ?? []).filter((s) => s.state === wanted);
  return fits.find((s) => s.id === outSel) ?? fits[0];
}

// ---------- events ----------
document.addEventListener('click', (e) => {
  const tab = e.target.closest('.tabs [data-tab]');
  if (tab) { switchTab(tab.dataset.tab); return; }
  const b = e.target.closest('[data-a]');
  if (b && actions[b.dataset.a] && !b.disabled) { e.preventDefault(); actions[b.dataset.a](b); }
});
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
$('#dialog').addEventListener('click', (e) => { if (e.target.id === 'dialog') dialogDone?.(false); });
$('#dialogForm').addEventListener('submit', (e) => { e.preventDefault(); dialogDone?.(true); });
$('#dialogCancel').addEventListener('click', () => dialogDone?.(false));
$('#modalBody').addEventListener('toggle', (e) => { if (e.target.matches('details[data-ref]') && e.target.open) loadVars(e.target); }, true);
$('#winSel').onchange = (e) => {
  winSel = e.target.value;
  localStorage.setItem('rc-window', curWin()?.name || '');
  closeModal();
  render();
};
$('#outSession').onchange = (e) => { outSel = e.target.value; renderOutput(); render(); };
$('#repoSel').onchange = (e) => { repoSel = e.target.value; render(); };
$('#msg').addEventListener('change', () => { if (repoSel) rpc('scm.setMessage', { root: repoSel, message: $('#msg').value }).catch(ignore); });
$('#msg').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    actions.commit($('#commitBtn'));
  }
});
$('#evalForm').onsubmit = async (e) => {
  e.preventDefault();
  const input = $('#evalInput');
  const expression = input.value.trim();
  if (!expression || !outSel) return;
  if (evalHistory[evalHistory.length - 1] !== expression) evalHistory.push(expression);
  evalPos = evalHistory.length;
  const sessionId = outSel;
  const echo = (text, category) => addOutput({ sessionId, category, text }, true);
  echo('> ' + expression + '\n', 'eval');
  input.value = '';
  try {
    const r = await rpc('debug.evaluate', { sessionId, expression });
    echo(r.result + '\n', 'stdout');
  } catch (err) {
    echo(err.message + '\n', 'stderr');
  }
};
$('#evalInput').addEventListener('keydown', (e) => {
  if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !evalHistory.length) return;
  e.preventDefault();
  evalPos = Math.max(0, Math.min(evalHistory.length, evalPos + (e.key === 'ArrowUp' ? -1 : 1)));
  e.target.value = evalHistory[evalPos] ?? '';
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (dialogOpen()) dialogDone(false);
    else closeModal();
    return;
  }
  // The debug keys of VS Code, for the paused (or, for F6, running) session.
  if (dialogOpen() || $('#modal').classList.contains('open') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select')) return;
  const action = { F5: !e.shiftKey && 'continue', F6: 'pause', F10: 'stepOver', F11: e.shiftKey ? 'stepOut' : 'stepInto' }[e.key];
  const s = action && sessionFor(action);
  if (!s) return;
  e.preventDefault();
  act(null, 'debug.action', { sessionId: s.id, action }).catch(ignore);
});
// Phones close the connection while the page is in the background: reconnect as soon as it is back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && token && !serverStopped && (!es || es.readyState === EventSource.CLOSED)) connect();
});

const hashTab = safeDecode(location.hash).match(/tab=(debug|scm)/);
initToken();
switchTab(hashTab ? hashTab[1] : localStorage.getItem('rc-tab') || 'debug');
$('#commitHint').textContent = finePointer ? `${MOD}+Enter` : '';
connect();
