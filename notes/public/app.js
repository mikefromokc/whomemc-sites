// Notes — notes and reminders together. Talks to /api/* on the same Worker.
'use strict';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ico = (id, cls) => `<svg${cls ? ` class="${cls}"` : ''}><use href="#i-${id}"/></svg>`;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const COLORS = ['blue', 'red', 'orange', 'yellow', 'green', 'teal', 'purple', 'pink', 'brown', 'gray'];

let ME = null, USERS = [], VAPID = '', SUBS = [];
let D = { folders: [], notes: [], reminders: [], names: {} };
let SEL = 'today';          // today | scheduled | all | flagged | notes | done | f:<id> | f:none | t:<tag> | search | trash
let MODE = 'all';           // all | rem | notes (folder and tag views)
let SHOW_DONE = false;
let NOTE = null;            // open note (full)
let SEARCH = null;          // { q, notes, reminders }
let TRASH = null;

// ---------- api ----------
async function call(path, opts = {}) {
  const o = { method: opts.method || 'GET', headers: {} };
  if (opts.body !== undefined) { o.body = JSON.stringify(opts.body); o.headers['content-type'] = 'application/json'; }
  o.redirect = 'manual'; // an expired Google/Access sign-in shows up as a redirect to the login page
  o.credentials = 'same-origin';
  let r;
  try { r = await fetch(path, o); } catch (e) {
    // Safari reports a blocked sign-in redirect as a network error, so retry once and then sign in again.
    try { await new Promise((res) => setTimeout(res, 800)); r = await fetch(path, o); } catch (_) { return signInAgain(); }
  }
  if (r.type === 'opaqueredirect' || r.status === 0 || r.redirected || (r.headers.get('content-type') || '').includes('text/html')) return signInAgain();
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'HTTP ' + r.status); e.status = r.status; e.data = j; throw e; }
  return j;
}
// Reload the page so Cloudflare Access can send the person through Google sign-in again (at most once a minute).
function signInAgain() {
  let last = 0;
  try { last = +sessionStorage.getItem('reauth') || 0; } catch (_) {}
  if (Date.now() - last > 60e3) {
    try { sessionStorage.setItem('reauth', String(Date.now())); } catch (_) {}
    location.href = '/?signin=' + Date.now();
    return new Promise(() => {});
  }
  throw new Error("Can't reach the server. Check your connection, or sign out and back in from Settings.");
}
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 2600); }
const fail = (e) => toast(e.message || String(e));

// ---------- dates ----------
const DAY = 864e5;
function sod(t = Date.now()) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function eod(t = Date.now()) { const d = new Date(t); d.setHours(23, 59, 59, 999); return d.getTime(); }
function daysFromToday(t) { return Math.round((sod(t) - sod()) / DAY); }
function fmtDay(t, long) {
  const n = daysFromToday(t);
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  const d = new Date(t);
  if (n > 1 && n < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  const o = { month: long ? 'long' : 'short', day: 'numeric' };
  if (long) o.weekday = 'short';
  if (d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
  return d.toLocaleDateString(undefined, o);
}
const fmtTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
function fmtDue(r) { if (!r.due_at) return ''; return r.all_day ? fmtDay(r.due_at) : fmtDay(r.due_at) + ', ' + fmtTime(r.due_at); }
function overdue(r) { if (!r.due_at || r.done_at) return false; return r.all_day ? sod(r.due_at) < sod() : r.due_at < Date.now(); }
function fmtAgo(t) {
  const n = daysFromToday(t);
  if (n === 0) return fmtTime(t);
  if (n === -1) return 'Yesterday';
  if (n > -7) return new Date(t).toLocaleDateString(undefined, { weekday: 'long' });
  return new Date(t).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric', year: '2-digit' });
}
function repeatLabel(r) {
  if (!r.repeat) return '';
  const e = r.every || 1;
  if (r.repeat === 'weekdays') return 'Weekdays';
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[r.repeat];
  if (e === 1) return { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' }[r.repeat];
  if (e === 2 && r.repeat === 'weekly') return 'Biweekly';
  return `Every ${e} ${unit}s`;
}
// Next occurrence after completing a repeating reminder, in this device's time zone; skips past occurrences.
function nextDue(r) {
  if (!r.repeat || !r.due_at) return null;
  const d = new Date(r.due_at);
  const day0 = d.getDate();
  const step = () => {
    const e = r.every || 1;
    if (r.repeat === 'daily') d.setDate(d.getDate() + e);
    else if (r.repeat === 'weekdays') { do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6); }
    else if (r.repeat === 'weekly') d.setDate(d.getDate() + 7 * e);
    else if (r.repeat === 'monthly') { d.setDate(1); d.setMonth(d.getMonth() + e); d.setDate(Math.min(day0, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); }
    else if (r.repeat === 'yearly') { d.setDate(1); d.setFullYear(d.getFullYear() + e); d.setDate(Math.min(day0, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); }
  };
  step();
  const floor = r.all_day ? eod() : Date.now();
  let guard = 0;
  while (d.getTime() <= floor && guard++ < 1000) step();
  return d.getTime();
}
// "Call Sam tomorrow at 5pm" → { title: 'Call Sam', due_at, all_day }
function parseQuick(s) {
  let txt = ' ' + s + ' ', day = null, time = null;
  const take = (re, fn) => { const m = txt.match(re); if (m) { fn(m); txt = txt.replace(m[0], ' '); } };
  const wd = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  take(/\s(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)\s/i, (m) => { let h = +m[1] % 12; if (/p/i.test(m[3])) h += 12; time = [h, +(m[2] || 0)]; });
  if (!time) take(/\sat\s+(\d{1,2}):(\d{2})\s/i, (m) => { time = [+m[1], +m[2]]; });
  if (!time) take(/\sat\s+(\d{1,2})\s/i, (m) => { let h = +m[1]; if (h < 7) h += 12; time = [h, 0]; });
  take(/\s(today|tonight)\s/i, (m) => { day = sod(); if (/tonight/i.test(m[1]) && !time) time = [19, 0]; });
  if (day == null) take(/\s(tomorrow|tmrw)\s/i, () => { day = sod() + DAY; });
  if (day == null) take(/\snext week\s/i, () => { const d = new Date(sod()); d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); day = d.getTime(); });
  if (day == null) take(new RegExp('\\s(?:on\\s+|next\\s+)?(' + wd.map((w) => w + '|' + w.slice(0, 3)).join('|') + ')\\s', 'i'), (m) => {
    const want = wd.findIndex((w) => w.startsWith(m[1].toLowerCase().slice(0, 3)));
    const d = new Date(sod()); let add = (want - d.getDay() + 7) % 7; if (add === 0) add = 7; d.setDate(d.getDate() + add); day = d.getTime();
  });
  const title = txt.replace(/\s+/g, ' ').trim();
  if (day == null && !time) return { title: s.trim() };
  if (day == null) { day = sod(); if (new Date().getHours() * 60 + new Date().getMinutes() >= time[0] * 60 + time[1]) day += DAY; }
  const d = new Date(day);
  if (time) { d.setHours(time[0], time[1], 0, 0); return { title: title || s.trim(), due_at: d.getTime(), all_day: false }; }
  d.setHours(9, 0, 0, 0);
  return { title: title || s.trim(), due_at: d.getTime(), all_day: true };
}

// ---------- data helpers ----------
const folderOf = (id) => D.folders.find((f) => f.id === id);
const folderName = (id) => (id ? (folderOf(id) || {}).name || 'Folder' : 'Inbox');
const folderColor = (id) => (id ? (folderOf(id) || {}).color || 'blue' : 'gray');
const openRems = () => D.reminders.filter((r) => !r.done_at);
const who = (email) => (email === ME.email ? 'you' : D.names[email] || email);
function isShared(item) { const f = item.folder_id && folderOf(item.folder_id); return !!(f && f.shared); }
function counts() {
  const o = openRems(), e = eod();
  return {
    today: o.filter((r) => r.due_at && r.due_at <= e).length,
    scheduled: o.filter((r) => r.due_at).length,
    all: o.length,
    flagged: o.filter((r) => r.flagged).length,
    notes: D.notes.length,
  };
}
function allTags() {
  const m = new Map();
  for (const x of [...D.notes, ...openRems()]) for (const t of x.tags || []) m.set(t, (m.get(t) || 0) + 1);
  return [...m].sort((a, b) => a[0].localeCompare(b[0]));
}

// ---------- boot ----------
async function boot() {
  try {
    const j = await call('/api/me');
    ME = j.me; USERS = j.users; VAPID = j.vapid; SUBS = j.subs;
  } catch (e) {
    if (e.status === 403) return gate(e.data || {});
    document.body.innerHTML = `<div class="gate"><p>${esc(e.message)}</p><p><button class="pill" onclick="location.reload()">Try again</button></p><p><a href="/cdn-cgi/access/logout">Sign out and sign in again</a></p></div>`;
    return;
  }
  if (ME.tz !== TZ) call('/api/me', { method: 'PATCH', body: { tz: TZ } }).catch(() => {});
  try { SEL = localStorage.getItem('sel') || 'today'; MODE = localStorage.getItem('mode') || 'all'; } catch (_) {}
  wire();
  await load();
  route();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker && navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.url) { location.hash = e.data.url.replace(/^\/?/, ''); route(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 60e3);
}
function gate(d) {
  document.body.style.overflow = 'auto';
  document.body.innerHTML = `<div class="gate"><img src="/icon.svg" alt=""><h2>Notes</h2>
    <p>${d.email ? `You're signed in as <b>${esc(d.email)}</b>, which isn't on the list yet. Ask Michael to add you.` : 'Please sign in with Google to use Notes.'}</p>
    <p class="cnt">${esc(d.why || '')}</p><a class="pill" href="/cdn-cgi/access/logout">Sign out</a></div>`;
}
async function load() {
  const j = await call('/api/data');
  D = j;
}
let refreshing = false;
async function refresh() {
  if (refreshing || document.querySelector('dialog[open]') || editing()) return;
  refreshing = true;
  try { await load(); drawSide(); drawList(); if (NOTE && !dirty) await reloadNoteIfChanged(); } catch (_) {} finally { refreshing = false; }
}
function editing() { const a = document.activeElement; return a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && a.closest('#editor, .rem.add'); }

// ---------- routing ----------
// #/ = folders, #/l = the list, #/n/<id> = a note, #r=<id> = open a reminder (from a notification)
function setView(v) { document.body.dataset.view = v; }
function route() {
  const h = location.hash;
  const r = h.match(/r=([\w-]+)/);
  if (r) { history.replaceState(null, '', '#/l'); setView('list'); drawAll(); const x = D.reminders.find((y) => y.id === r[1]); if (x) openRem(x); else call('/api/reminders/' + r[1]).then((j) => openRem(j.reminder)).catch(fail); return; }
  const n = h.match(/^#\/n\/([\w-]+)/);
  if (n) { setView('detail'); drawSide(); drawList(); if (!NOTE || NOTE.id !== n[1]) openNote(n[1]); return; }
  if (h.startsWith('#/l')) setView('list');
  else if (!h && wide()) setView('list');
  else setView('side');
  if (NOTE && !h.startsWith('#/n/')) closeNote();
  drawAll();
}
const wide = () => matchMedia('(min-width:700px)').matches;
window.addEventListener('hashchange', route);
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
function drawAll() { drawSide(); drawList(); drawNote(); }

// ---------- sidebar ----------
function tile(key, label, color, icon, n) {
  return `<button class="tile c-${color}${SEL === key ? ' on' : ''}" data-sel="${key}"><span class="dot">${ico(icon)}</span><span class="n">${n}</span><span class="l">${label}</span></button>`;
}
function drawSide() {
  if (!ME) return;
  const c = counts();
  const mine = D.folders.filter((f) => f.owner === ME.email && !f.shared);
  const shared = D.folders.filter((f) => f.shared);
  const inboxN = D.notes.filter((n) => !n.folder_id).length + openRems().filter((r) => !r.folder_id).length;
  const fcount = (f) => D.notes.filter((n) => n.folder_id === f.id).length + openRems().filter((r) => r.folder_id === f.id).length;
  const frow = (f) => `<button class="row c-${f.color}${SEL === 'f:' + f.id ? ' on' : ''}" data-sel="f:${f.id}"><span class="fi">${ico('folder')}</span><span class="nm">${esc(f.name)}</span>${f.shared ? ico('people', 'sh') : ''}<span class="k">${fcount(f)}</span></button>`;
  const tags = allTags();
  $('#sideBody').innerHTML = `
    <div class="tiles">
      ${tile('today', 'Today', 'blue', 'sun', c.today)}${tile('scheduled', 'Scheduled', 'red', 'cal', c.scheduled)}
      ${tile('all', 'All', 'gray', 'tray-full', c.all)}${tile('flagged', 'Flagged', 'orange', 'flag', c.flagged)}
      ${tile('notes', 'Notes', 'yellow', 'note', c.notes)}${tile('done', 'Completed', 'gray', 'check', '')}
    </div>
    <div class="sec">My Folders</div>
    <div class="group">
      <button class="row c-gray${SEL === 'f:none' ? ' on' : ''}" data-sel="f:none"><span class="fi">${ico('tray')}</span><span class="nm">Inbox</span><span class="k">${inboxN}</span></button>
      ${mine.map(frow).join('')}
    </div>
    ${shared.length ? `<div class="sec">Shared <small>with ${esc(USERS.filter((u) => u.email !== ME.email).map((u) => u.name).join(', ') || 'everyone')}</small></div><div class="group">${shared.map(frow).join('')}</div>` : ''}
    ${tags.length ? `<div class="sec">Tags</div><div class="tags">${tags.map(([t]) => `<button class="tag${SEL === 't:' + t ? ' on' : ''}" data-sel="t:${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
    <div class="group"><button class="row c-gray${SEL === 'trash' ? ' on' : ''}" data-sel="trash"><span class="fi">${ico('trash')}</span><span class="nm">Recently Deleted</span></button></div>
    <p class="mini">Signed in as ${esc(ME.name)} · ${esc(ME.email)}</p>`;
}

// ---------- list ----------
function selTitle() {
  if (SEL === 'search') return 'Search';
  if (SEL.startsWith('f:')) return folderName(SEL === 'f:none' ? null : SEL.slice(2));
  if (SEL.startsWith('t:')) return '#' + SEL.slice(2);
  return { today: 'Today', scheduled: 'Scheduled', all: 'All', flagged: 'Flagged', notes: 'Notes', done: 'Completed', trash: 'Recently Deleted' }[SEL] || 'Notes';
}
function selColor() {
  if (SEL.startsWith('f:')) return folderColor(SEL === 'f:none' ? null : SEL.slice(2));
  return { today: 'blue', scheduled: 'red', all: 'gray', flagged: 'orange', notes: 'yellow', done: 'gray', trash: 'gray' }[SEL] || 'blue';
}
const curFolder = () => (SEL.startsWith('f:') && SEL !== 'f:none' ? SEL.slice(2) : null);
const hasMode = () => SEL.startsWith('f:') || SEL.startsWith('t:');

function remRow(r, opts = {}) {
  const c = folderColor(r.folder_id);
  const od = overdue(r);
  const bits = [];
  if (r.due_at) bits.push(`<span class="${od ? 'od' : ''}">${esc(fmtDue(r))}</span>`);
  if (r.repeat) bits.push(`<span>${ico('repeat')} ${esc(repeatLabel(r))}</span>`);
  if (opts.folder && (r.folder_id || SEL !== 'f:none')) bits.push(`<span>${esc(folderName(r.folder_id))}</span>`);
  if (r.note_id) { const n = D.notes.find((x) => x.id === r.note_id); bits.push(`<span>${ico('note')} ${esc(n ? n.title || 'Note' : 'Note')}</span>`); }
  if (isShared(r) && r.owner !== ME.email) bits.push(`<span>${esc(who(r.owner))}</span>`);
  if (r.done_at && SEL === 'done') bits.push(`<span>Completed ${esc(fmtAgo(r.done_at))}</span>`);
  const pri = r.priority ? `<span class="pri">${'!'.repeat(r.priority)}</span>` : '';
  return `<div class="rem c-${c}${r.done_at ? ' done' : ''}" data-rid="${r.id}">
    <button class="circ" data-act="toggle" aria-label="${r.done_at ? 'Mark not done' : 'Complete'}">${ico('check')}</button>
    <button class="rb" data-act="open"><div class="rt">${pri}${esc(r.title)}</div>${r.notes ? `<div class="rn">${esc(r.notes)}</div>` : ''}${bits.length ? `<div class="rs">${bits.join('')}</div>` : ''}</button>
    ${r.flagged ? ico('flag', 'fl') : ''}</div>`;
}
function addRow(ph = 'New Reminder') { return `<div class="rem add"><span class="circ"></span><input id="quickAdd" placeholder="${ph}" enterkeyhint="done" autocomplete="off"></div>`; }
function noteRow(n, opts = {}) {
  const f = opts.folder ? `<span>${ico('folder')}${esc(folderName(n.folder_id))}</span>` : '';
  const sh = isShared(n) && n.edited_by && n.edited_by !== ME.email ? `<span>${esc(who(n.edited_by))}</span>` : '';
  const ck = n.checks ? `<span>${n.checks[0]}/${n.checks[1]} done</span>` : '';
  return `<button class="nrow${NOTE && NOTE.id === n.id ? ' on' : ''}" data-nid="${n.id}"><b>${n.pinned ? '📌 ' : ''}${esc(n.title || 'New Note')}</b>
    ${opts.hit ? `<div class="hit">${hl(n.hit, opts.hit)}</div>` : `<div class="ns"><span>${esc(fmtAgo(n.updated))}</span>${esc(n.snippet || 'No additional text')}</div>`}
    ${f || sh || ck ? `<div class="nf">${f}${ck}${sh}</div>` : ''}</button>`;
}
function hl(s, q) { const i = (s || '').toLowerCase().indexOf(q.toLowerCase()); if (i < 0) return esc(s); return esc(s.slice(0, i)) + '<mark>' + esc(s.slice(i, i + q.length)) + '</mark>' + esc(s.slice(i + q.length)); }
function noteGroups(notes) {
  const out = []; const add = (k, n) => { let g = out.find((x) => x[0] === k); if (!g) out.push(g = [k, []]); g[1].push(n); };
  const today = sod();
  for (const n of notes) {
    if (n.pinned) add('Pinned', n);
    else if (n.updated >= today) add('Today', n);
    else if (n.updated >= today - DAY) add('Yesterday', n);
    else if (n.updated >= today - 7 * DAY) add('Previous 7 Days', n);
    else if (n.updated >= today - 30 * DAY) add('Previous 30 Days', n);
    else { const d = new Date(n.updated); add(d.getFullYear() === new Date().getFullYear() ? d.toLocaleDateString(undefined, { month: 'long' }) : String(d.getFullYear()), n); }
  }
  return out;
}
function notesBlock(notes, opts = {}) {
  if (!notes.length) return '';
  return noteGroups(notes).map(([k, ns]) => `<div class="lsub">${esc(k)}</div><div class="nlist">${ns.map((n) => noteRow(n, opts)).join('')}</div>`).join('');
}
function byDue(a, b) { return (a.due_at || Infinity) - (b.due_at || Infinity) || a.created - b.created; }

function drawList() {
  if (!ME) return;
  const color = selColor();
  $('#listTitle').textContent = selTitle();
  $('#listTitle').style.color = SEL.startsWith('f:') || ['today', 'scheduled', 'flagged'].includes(SEL) ? `var(--${color})` : '';
  $('#seg').hidden = !hasMode();
  $$('#seg button').forEach((b) => b.classList.toggle('on', b.dataset.m === MODE));
  $('#listBack span').textContent = 'Folders';
  const showRem = !hasMode() || MODE !== 'notes', showNotes = !hasMode() || MODE !== 'rem';
  const canAddRem = !['notes', 'done', 'trash', 'search'].includes(SEL);
  $('#newRemBtn').style.visibility = canAddRem ? '' : 'hidden';
  const body = $('#listBody');
  let h = '', count = '';
  const o = openRems();

  if (SEL === 'today') {
    const e = eod(), s = sod();
    const od = o.filter((r) => r.due_at && r.due_at < s && !(r.all_day && sod(r.due_at) === s)).sort(byDue);
    const td = o.filter((r) => r.due_at && r.due_at >= s && r.due_at <= e || (r.all_day && r.due_at && sod(r.due_at) === s)).filter((r) => !od.includes(r)).sort(byDue);
    if (od.length) h += `<div class="lsec" style="color:var(--red)">Overdue</div>` + od.map((r) => remRow(r, { folder: true })).join('');
    h += (od.length ? `<div class="lsec">Today</div>` : '') + td.map((r) => remRow(r, { folder: true })).join('') + addRow();
    const edited = D.notes.filter((n) => n.updated >= s).slice(0, 8);
    if (edited.length) h += `<div class="lsec">Notes edited today</div><div class="nlist">${edited.map((n) => noteRow(n, { folder: true })).join('')}</div>`;
    count = `${od.length + td.length} reminder${od.length + td.length === 1 ? '' : 's'}`;
  } else if (SEL === 'scheduled') {
    const rs = o.filter((r) => r.due_at).sort(byDue);
    const groups = new Map();
    for (const r of rs) { const k = overdue(r) ? 'Overdue' : fmtDay(r.due_at, true); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    for (const [k, list] of groups) h += `<div class="lsec"${k === 'Overdue' ? ' style="color:var(--red)"' : ''}>${esc(k)}</div>` + list.map((r) => remRow(r, { folder: true })).join('');
    if (!rs.length) h = empty('No scheduled reminders');
    h += addRow('New Reminder (e.g. "Dentist Tue 3pm")');
    count = `${rs.length} scheduled`;
  } else if (SEL === 'all' || SEL === 'flagged') {
    const rs = (SEL === 'flagged' ? o.filter((r) => r.flagged) : o);
    const ids = [null, ...D.folders.map((f) => f.id)];
    for (const id of ids) {
      const list = rs.filter((r) => (r.folder_id || null) === id).sort(byDue);
      if (!list.length) continue;
      h += `<div class="lsec c c-${folderColor(id)}">${esc(folderName(id))}</div>` + list.map((r) => remRow(r)).join('');
    }
    if (!rs.length) h = empty(SEL === 'flagged' ? 'No flagged reminders' : 'No reminders');
    h += addRow();
    count = `${rs.length} reminder${rs.length === 1 ? '' : 's'}`;
  } else if (SEL === 'done') {
    const rs = D.reminders.filter((r) => r.done_at).sort((a, b) => b.done_at - a.done_at);
    h = rs.length ? rs.map((r) => remRow(r, { folder: true })).join('') + `<p class="mini" style="text-align:center;padding-top:12px">Showing the last 30 days</p>` : empty('Nothing completed in the last 30 days');
    count = `${rs.length} completed`;
  } else if (SEL === 'notes') {
    h = notesBlock(D.notes, { folder: true }) || empty('No notes yet', 'New Note', 'newNote');
    count = `${D.notes.length} note${D.notes.length === 1 ? '' : 's'}`;
  } else if (SEL === 'search') {
    const s = SEARCH || { q: '', notes: [], reminders: [] };
    if (s.reminders.length) h += `<div class="lsec">Reminders</div>` + s.reminders.map((r) => remRow(r, { folder: true })).join('');
    if (s.notes.length) h += `<div class="lsec">Notes</div><div class="nlist">${s.notes.map((n) => noteRow(n, { folder: true, hit: s.q })).join('')}</div>`;
    if (!s.reminders.length && !s.notes.length) h = empty(s.q ? `No results for “${esc(s.q)}”` : 'Type to search notes and reminders');
    count = s.q ? `${s.notes.length + s.reminders.length} found` : '';
  } else if (SEL === 'trash') {
    const t = TRASH;
    if (!t) { h = empty('Loading…'); call('/api/trash').then((j) => { TRASH = j; drawList(); }).catch(fail); }
    else {
      if (t.reminders.length) h += `<div class="lsec">Reminders</div>` + t.reminders.map((r) => `<div class="rem" data-trash-r="${r.id}"><span class="circ"></span><div class="rb"><div class="rt">${esc(r.title)}</div><div class="rs"><span>Deleted ${esc(fmtAgo(r.deleted_at))}</span></div></div></div>`).join('');
      if (t.notes.length) h += `<div class="lsec">Notes</div><div class="nlist">${t.notes.map((n) => `<button class="nrow" data-trash-n="${n.id}"><b>${esc(n.title || 'New Note')}</b><div class="ns"><span>Deleted ${esc(fmtAgo(n.deleted_at))}</span>${esc(n.snippet)}</div></button>`).join('')}</div>`;
      h = h ? `<p class="mini" style="padding-top:8px">Items are removed for good after ${t.days} days. Tap one to restore it.</p>` + h : empty('Nothing recently deleted');
      count = `${t.notes.length + t.reminders.length} items`;
    }
  } else {
    // folder or tag
    let rs, ns, doneN = 0;
    if (SEL.startsWith('f:')) {
      const id = curFolder();
      const all = D.reminders.filter((r) => (r.folder_id || null) === id);
      doneN = all.filter((r) => r.done_at).length;
      rs = all.filter((r) => SHOW_DONE || !r.done_at);
      ns = D.notes.filter((n) => (n.folder_id || null) === id);
    } else {
      const t = SEL.slice(2);
      rs = o.filter((r) => (r.tags || []).includes(t));
      ns = D.notes.filter((n) => (n.tags || []).includes(t));
    }
    rs.sort((a, b) => (!!a.done_at - !!b.done_at) || byDue(a, b));
    if (showRem) {
      h += `<div class="lsec c c-${color}">Reminders <small>${rs.filter((r) => !r.done_at).length}</small><span class="grow"></span>${doneN ? `<button data-act="showdone">${SHOW_DONE ? 'Hide' : 'Show'} Completed</button>` : ''}</div>`;
      h += rs.map((r) => remRow(r, { folder: SEL.startsWith('t:') })).join('') + addRow();
    }
    if (showNotes) {
      h += `<div class="lsec">Notes <small>${ns.length}</small></div>`;
      h += notesBlock(ns, { folder: SEL.startsWith('t:') }) || `<p class="mini" style="padding-left:32px">No notes here yet.</p>`;
    }
    count = `${ns.length} note${ns.length === 1 ? '' : 's'} · ${rs.filter((r) => !r.done_at).length} reminder${rs.length === 1 ? '' : 's'}`;
  }
  body.innerHTML = h;
  $('#listCount').textContent = count;
  $('#listMore').hidden = !SEL.startsWith('f:') || SEL === 'f:none';
}
function empty(msg, btn, act) { return `<div class="empty"><p>${msg}</p>${btn ? `<button class="pill pri" data-act="${act}">${btn}</button>` : ''}</div>`; }

function select(sel) {
  if (SEL !== sel) SHOW_DONE = false;
  SEL = sel;
  try { localStorage.setItem('sel', sel); } catch (_) {}
  if (sel === 'trash') TRASH = null;
  drawSide(); drawList();
  if (location.hash.startsWith('#/n/') && wide()) { /* keep note open beside the list */ } else go('#/l');
  $('#listBody').scrollTop = 0;
}

// ---------- reminders ----------
async function quickAdd(text) {
  const q = parseQuick(text);
  if (!q.title) return;
  const b = { title: q.title, tz: TZ };
  if (q.due_at) { b.due_at = q.due_at; b.all_day = q.all_day; }
  else if (SEL === 'today') { const d = new Date(); d.setHours(9, 0, 0, 0); b.due_at = d.getTime(); b.all_day = true; }
  if (SEL.startsWith('f:') && SEL !== 'f:none') b.folder_id = SEL.slice(2);
  if (SEL === 'flagged') b.flagged = true;
  if (SEL.startsWith('t:') && !q.title.includes('#' + SEL.slice(2))) b.title = q.title + ' #' + SEL.slice(2);
  const j = await call('/api/reminders', { method: 'POST', body: b });
  D.reminders.push(j.reminder);
  drawSide(); drawList();
  const el = $(`[data-rid="${j.reminder.id}"]`); if (el) el.classList.add('fresh');
  const qa = $('#quickAdd'); if (qa) qa.focus();
  if (q.due_at) toast(`Reminder set for ${fmtDue(j.reminder)}`);
}
async function toggleRem(r, el) {
  const done = !r.done_at;
  const b = { done };
  if (done && r.repeat) b.next_due = nextDue(r);
  if (el) el.classList.toggle('done', done);
  try {
    const j = await call('/api/reminders/' + r.id, { method: 'PATCH', body: b });
    Object.assign(r, j.reminder);
    if (done && r.repeat && !r.done_at) toast(`Next: ${fmtDue(r)}`);
    syncNoteCheck(r);
    setTimeout(() => { drawSide(); drawList(); drawNoteRems(); }, done ? 450 : 0);
  } catch (e) { if (el) el.classList.toggle('done', !done); fail(e); }
}
function syncNoteCheck(r) {
  if (!NOTE || NOTE.id !== r.note_id) return;
  const b = NOTE.body.find((x) => x.r === r.id);
  if (b && !!b.d !== !!r.done_at) { b.d = !!r.done_at; renderBlocks(); }
}

let REM = null, REM_NEW = null;
function folderOptions(sel) {
  return `<option value="">Inbox</option>` + D.folders.map((f) => `<option value="${f.id}"${f.id === sel ? ' selected' : ''}>${esc(f.name)}${f.shared ? ' (shared)' : ''}</option>`).join('');
}
function openRem(r, preset) {
  REM = r; REM_NEW = r ? null : preset || {};
  const x = r || { title: '', notes: '', folder_id: curFolder(), due_at: null, all_day: false, repeat: '', every: 1, flagged: false, priority: 0, ...REM_NEW };
  $('#remHead').textContent = r ? 'Details' : 'New Reminder';
  $('#rTitle').value = x.title; $('#rNotes').value = x.notes || '';
  $('#rHasDate').checked = !!x.due_at; $('#rHasTime').checked = !!x.due_at && !x.all_day;
  const d = x.due_at ? new Date(x.due_at) : null;
  $('#rDate').value = d ? ymd(d) : ymd(new Date());
  $('#rTime').value = d && !x.all_day ? hm(d) : nextHour();
  const rep = x.repeat === 'weekly' && x.every === 2 ? 'biweekly' : x.repeat && (x.every || 1) > 1 ? 'custom' : x.repeat || '';
  $('#rRepeat').value = rep; $('#rEvery').value = x.every || 1; $('#rUnit').value = x.repeat && x.repeat !== 'weekdays' ? x.repeat : 'daily';
  $('#rEnd').value = x.repeat_end ? ymd(new Date(x.repeat_end)) : '';
  $('#rFlag').checked = !!x.flagged; $('#rPri').value = String(x.priority || 0);
  $('#rFolder').innerHTML = folderOptions(x.folder_id || '');
  $('#rFolder').value = x.folder_id || '';
  const note = x.note_id && D.notes.find((n) => n.id === x.note_id);
  $('#rNoteGroup').hidden = !note; $('#rNoteTitle').textContent = note ? note.title || 'New Note' : '';
  $('#rDelGroup').hidden = !r;
  $('#rMeta').textContent = r ? `Created ${fmtDay(r.created)}${r.created_by ? '' : ''}${r.edited_by && r.edited_by !== ME.email ? ' · last edited by ' + who(r.edited_by) : ''}${isShared(r) ? ' · in a shared folder' : ''}` : '';
  remUI();
  $('#remSheet').showModal();
  if (!r) setTimeout(() => $('#rTitle').focus(), 60);
}
function remUI() {
  const hasD = $('#rHasDate').checked, hasT = $('#rHasTime').checked;
  $('#rDateRow').hidden = !hasD; $('#rTimeRow').hidden = !hasT;
  $('#rRepRow').hidden = !hasD;
  const rep = $('#rRepeat').value;
  $('#rCustomRow').hidden = !hasD || rep !== 'custom';
  $('#rEndRow').hidden = !hasD || !rep;
  const dt = hasD ? new Date($('#rDate').value + 'T00:00') : null;
  $('#rDateTxt').textContent = hasD && !isNaN(dt) ? fmtDay(dt.getTime(), true) : '';
  $('#rTimeTxt').textContent = hasT && $('#rTime').value ? fmtTime(new Date('2000-01-01T' + $('#rTime').value)) : '';
}
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const hm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
function nextHour() { const d = new Date(); d.setHours(d.getHours() + 1, 0); return hm(d); }
function remFormBody() {
  const b = { title: $('#rTitle').value.trim(), notes: $('#rNotes').value, flagged: $('#rFlag').checked, priority: +$('#rPri').value, folder_id: $('#rFolder').value || null, tz: TZ };
  if ($('#rHasDate').checked && $('#rDate').value) {
    const hasT = $('#rHasTime').checked && $('#rTime').value;
    const d = new Date($('#rDate').value + 'T' + (hasT ? $('#rTime').value : '09:00'));
    b.due_at = d.getTime(); b.all_day = !hasT;
    const rep = $('#rRepeat').value;
    if (rep === 'biweekly') { b.repeat = 'weekly'; b.every = 2; }
    else if (rep === 'custom') { b.repeat = $('#rUnit').value; b.every = Math.max(1, +$('#rEvery').value || 1); }
    else { b.repeat = rep; b.every = 1; }
    b.repeat_end = b.repeat && $('#rEnd').value ? new Date($('#rEnd').value + 'T23:59').getTime() : null;
  } else { b.due_at = null; b.all_day = false; b.repeat = ''; }
  return b;
}
async function saveRem() {
  const b = remFormBody();
  if (!b.title) { if (!REM) return; b.title = REM.title; }
  try {
    if (REM) {
      const j = await call('/api/reminders/' + REM.id, { method: 'PATCH', body: b });
      Object.assign(REM, j.reminder);
    } else {
      Object.assign(b, { note_id: REM_NEW.note_id, block: REM_NEW.block });
      const j = await call('/api/reminders', { method: 'POST', body: b });
      D.reminders.push(j.reminder);
      if (NOTE && REM_NEW.note_id === NOTE.id && Number.isInteger(REM_NEW.block) && NOTE.body[REM_NEW.block]) { NOTE.body[REM_NEW.block].r = j.reminder.id; NOTE.updated = Date.now(); renderBlocks(); }
      if (j.reminder.due_at) toast(`Reminder set for ${fmtDue(j.reminder)}`);
    }
    drawSide(); drawList(); drawNoteRems();
  } catch (e) { fail(e); }
}
function quickDate(q) {
  const d = new Date(); let t = null;
  if (q === 'today') { t = null; }
  if (q === 'tonight') { t = '19:00'; }
  if (q === 'tomorrow') { d.setDate(d.getDate() + 1); t = '09:00'; }
  if (q === 'weekend') { const add = (6 - d.getDay() + 7) % 7 || (d.getDay() === 6 ? 0 : 7); d.setDate(d.getDate() + add); t = '09:00'; }
  if (q === 'nextweek') { d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); t = '09:00'; }
  $('#rHasDate').checked = true; $('#rDate').value = ymd(d);
  $('#rHasTime').checked = !!t; if (t) $('#rTime').value = t;
  remUI();
}

// ---------- notes: editor ----------
let dirty = false, saveTimer = null, saving = null;
async function openNote(id) {
  await flush();
  const cached = D.notes.find((n) => n.id === id);
  if (cached) { NOTE = { ...cached, body: null }; }
  try {
    const j = await call('/api/notes/' + id);
    NOTE = j.note; dirty = false;
  } catch (e) { NOTE = null; fail(e); go('#/l'); return; }
  drawNote(true); drawList();
}
async function reloadNoteIfChanged() {
  const m = D.notes.find((n) => n.id === NOTE.id);
  if (m && m.updated > NOTE.updated) { const j = await call('/api/notes/' + NOTE.id); NOTE = j.note; drawNote(); }
}
function closeNote() {
  flush();
  const n = NOTE; NOTE = null;
  // Leaving an empty new note throws it away, like Notes does.
  if (n && !n.title.trim() && !(n.body || []).some((b) => b.x.trim())) {
    call('/api/notes/' + n.id, { method: 'DELETE' }).then(() => call('/api/notes/' + n.id + '?purge=1', { method: 'DELETE' })).catch(() => {});
    D.notes = D.notes.filter((x) => x.id !== n.id);
  }
  drawNote(); drawList(); drawSide();
}
function drawNote(focus) {
  const ed = $('#editor');
  if (!NOTE || !NOTE.body) { ed.hidden = true; $('#noNote').hidden = false; $$('#fmtBtn,#chkBtn,#remindBtn,#noteMore').forEach((b) => (b.hidden = true)); $('#saved').textContent = ''; return; }
  ed.hidden = false; $('#noNote').hidden = true; $$('#fmtBtn,#chkBtn,#remindBtn,#noteMore').forEach((b) => (b.hidden = false));
  $('#detBackLabel').textContent = SEL === 'search' ? 'Search' : selTitle();
  $('#title').value = NOTE.title;
  autosize($('#title'));
  drawWhen();
  renderBlocks();
  drawNoteRems();
  if (focus && !NOTE.title && !NOTE.body.some((b) => b.x)) setTimeout(() => $('#title').focus(), 50);
}
function drawWhen() {
  if (!NOTE) return;
  const d = new Date(NOTE.updated);
  const by = NOTE.edited_by && NOTE.edited_by !== ME.email ? ` · edited by ${who(NOTE.edited_by)}` : '';
  const sh = isShared(NOTE) ? ` · ${folderName(NOTE.folder_id)} (shared)` : ` · ${folderName(NOTE.folder_id)}`;
  $('#when').textContent = d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) + ' at ' + fmtTime(d) + by + sh;
}
function drawNoteRems() {
  const box = $('#noteRems');
  if (!NOTE || !box) return;
  const linked = new Set(NOTE.body ? NOTE.body.filter((b) => b.r).map((b) => b.r) : []);
  const rs = D.reminders.filter((r) => r.note_id === NOTE.id && !linked.has(r.id) && !r.done_at);
  box.innerHTML = rs.length ? `<div class="nrtitle">Reminders for this note</div>` + rs.map((r) => remRow(r)).join('') : '';
}
function autosize(t) { t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; }
function blockHtml(b, i) {
  const t = b.t;
  let pre = '', post = '';
  if (t === 'check') {
    pre = `<button class="cb" data-act="check" tabindex="-1" aria-label="Check">${ico('check')}</button>`;
    const r = b.r && D.reminders.find((x) => x.id === b.r);
    post = r ? `<button class="rbell set${overdue(r) ? ' od' : ''}" data-act="bell" tabindex="-1" title="Reminder">${ico('bell')}${r.due_at ? esc(fmtDue(r)) : ''}</button>`
      : `<button class="rbell ghost" data-act="bell" tabindex="-1" title="Make this a reminder">${ico('bell')}</button>`;
  } else if (t === 'li') pre = `<span class="mk">•</span>`;
  return `<div class="blk t-${t}${b.d ? ' done' : ''}" data-i="${i}">${pre}<textarea rows="1" spellcheck="true" enterkeyhint="enter" placeholder="${i === 0 && NOTE.body.length === 1 && !b.x ? (t === 'check' ? 'List item' : 'Start typing…') : ''}">${esc(b.x)}</textarea>${post}</div>`;
}
function renderBlocks(focusI, caret) {
  if (!NOTE || !NOTE.body) return;
  if (!NOTE.body.length) NOTE.body.push({ t: 'p', x: '' });
  const box = $('#blocks');
  box.innerHTML = NOTE.body.map(blockHtml).join('');
  $$('textarea', box).forEach(autosize);
  if (focusI != null) focusBlock(focusI, caret);
}
function focusBlock(i, caret) {
  const ta = $(`.blk[data-i="${i}"] textarea`);
  if (!ta) return;
  ta.focus();
  const p = caret === 'end' || caret == null ? ta.value.length : caret;
  try { ta.setSelectionRange(p, p); } catch (_) {}
}
function curBlockIndex() { const a = document.activeElement; const blk = a && a.closest && a.closest('.blk'); return blk ? +blk.dataset.i : -1; }
function changed() {
  dirty = true; $('#saved').textContent = '';
  clearTimeout(saveTimer); saveTimer = setTimeout(save, 700);
}
async function save() {
  clearTimeout(saveTimer);
  if (!NOTE || !dirty) return;
  if (saving) { await saving; if (!dirty) return; }
  dirty = false;
  const n = NOTE;
  const body = { title: n.title, body: n.body, base: n.updated };
  saving = call('/api/notes/' + n.id, { method: 'PATCH', body }).then((j) => {
    if (NOTE && NOTE.id === n.id) { NOTE.updated = j.note.updated; NOTE.edited_by = j.note.edited_by; NOTE.tags = j.note.tags; drawWhen(); $('#saved').textContent = 'Saved'; }
    upsertMeta(j.note);
  }).catch(async (e) => {
    if (e.status === 409 && e.data && e.data.note) {
      toast(`${who(e.data.note.edited_by)} changed this note — showing the latest`);
      if (NOTE && NOTE.id === n.id) { NOTE = e.data.note; drawNote(); }
    } else { dirty = true; $('#saved').textContent = 'Not saved'; fail(e); }
  }).finally(() => { saving = null; });
  await saving;
}
async function flush() { if (dirty) await save(); else if (saving) await saving; }
function upsertMeta(full) {
  const { body, deleted_at, ...meta } = full;
  void body; void deleted_at;
  const i = D.notes.findIndex((x) => x.id === meta.id);
  if (i >= 0) D.notes[i] = meta; else D.notes.unshift(meta);
  D.notes.sort((a, b) => (b.pinned - a.pinned) || (b.updated - a.updated));
  clearTimeout(upsertMeta._t); upsertMeta._t = setTimeout(() => { if (!editingList()) { drawList(); drawSide(); } }, 300);
}
function editingList() { const a = document.activeElement; return a && a.id === 'quickAdd'; }

async function newNote(preset = {}) {
  await flush();
  const folder = preset.folder_id !== undefined ? preset.folder_id : curFolder();
  try {
    const tagLine = SEL.startsWith('t:') ? [{ t: 'p', x: '#' + SEL.slice(2) }] : [{ t: 'p', x: '' }];
    const j = await call('/api/notes', { method: 'POST', body: { folder_id: folder, title: '', body: preset.body || tagLine } });
    NOTE = j.note; dirty = false;
    upsertMeta(j.note);
    if (SEL === 'today' || SEL === 'scheduled' || SEL === 'all' || SEL === 'flagged' || SEL === 'done' || SEL === 'trash' || SEL === 'search') { SEL = folder ? 'f:' + folder : 'notes'; }
    location.hash = '#/n/' + j.note.id;
    drawSide(); drawList(); drawNote(true);
  } catch (e) { fail(e); }
}
function setType(t) {
  const i = curBlockIndex();
  if (i < 0) { NOTE.body.push({ t, x: '' }); renderBlocks(NOTE.body.length - 1); changed(); return; }
  const b = NOTE.body[i];
  const ta = document.activeElement; const pos = ta.selectionStart;
  b.t = b.t === t ? 'p' : t;
  if (b.t !== 'check') { delete b.d; delete b.r; }
  renderBlocks(i, pos); changed();
}

// Keyboard behaviour inside a block (Enter splits, Backspace merges, arrows move between lines).
function blockKey(e) {
  const ta = e.target; if (ta.tagName !== 'TEXTAREA') return;
  const i = +ta.closest('.blk').dataset.i; const b = NOTE.body[i];
  const s = ta.selectionStart, en = ta.selectionEnd;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if ((b.t === 'check' || b.t === 'li') && !b.x.trim()) { b.t = 'p'; delete b.d; delete b.r; renderBlocks(i, 0); changed(); return; }
    const before = b.x.slice(0, s), after = b.x.slice(en);
    b.x = before;
    const nb = { t: b.t === 'h' ? 'p' : b.t, x: after };
    if (s === 0 && before === '' && after) { // Enter at the start: push this line down, keep its type and state on the new line
      NOTE.body.splice(i, 0, { t: b.t === 'h' ? 'p' : b.t === 'check' ? 'check' : b.t, x: '' }); b.x = after; renderBlocks(i + 1, 0); changed(); return;
    }
    NOTE.body.splice(i + 1, 0, nb);
    renderBlocks(i + 1, 0); changed();
  } else if (e.key === 'Backspace' && s === 0 && en === 0) {
    if (b.t !== 'p') { e.preventDefault(); b.t = 'p'; delete b.d; delete b.r; renderBlocks(i, 0); changed(); return; }
    if (i === 0) { if (!b.x && NOTE.body.length === 1) { e.preventDefault(); const t = $('#title'); t.focus(); t.setSelectionRange(t.value.length, t.value.length); } return; }
    e.preventDefault();
    const prev = NOTE.body[i - 1]; const p = prev.x.length;
    prev.x += b.x; NOTE.body.splice(i, 1);
    renderBlocks(i - 1, p); changed();
  } else if (e.key === 'ArrowUp' && s === 0 && en === 0) {
    if (i > 0) { e.preventDefault(); focusBlock(i - 1, 'end'); } else { e.preventDefault(); $('#title').focus(); }
  } else if (e.key === 'ArrowDown' && s === ta.value.length && i < NOTE.body.length - 1) {
    e.preventDefault(); focusBlock(i + 1, 0);
  } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'l' || e.key === 'L')) {
    e.preventDefault(); setType('check');
  } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && b.t === 'check') {
    e.preventDefault(); b.d = !b.d; renderBlocks(i, s); changed();
  }
}
function blockInput(e) {
  const ta = e.target; if (ta.tagName !== 'TEXTAREA') return;
  const blk = ta.closest('.blk'); const i = +blk.dataset.i; const b = NOTE.body[i];
  let v = ta.value;
  // Markdown-ish shortcuts at the start of a plain line.
  if (b.t === 'p') {
    const m = v.match(/^(\[ ?\]|- \[ ?\]|-|\*|•|#) /);
    if (m) {
      const t = m[1] === '#' ? 'h' : /\[/.test(m[1]) ? 'check' : 'li';
      b.t = t; b.x = v.slice(m[0].length); renderBlocks(i, 0); changed(); return;
    }
  }
  if (v.includes('\n')) { // pasted multiple lines → one block each
    const lines = v.split('\n');
    const nbs = lines.map((x, k) => {
      if (k === 0) return { ...b, x };
      const m = x.match(/^\s*(- \[( |x)\]|\[( |x)\]|[-*•]) (.*)$/i);
      if (m) { const chk = /\[/.test(m[1]); const nb = { t: chk ? 'check' : 'li', x: m[4] }; if (chk && /x/i.test(m[1])) nb.d = true; return nb; }
      return { t: b.t === 'h' ? 'p' : b.t, x };
    });
    if (nbs[0].t === 'check' && !nbs[0].x && b.r) nbs[0].r = b.r;
    NOTE.body.splice(i, 1, ...nbs);
    renderBlocks(i + nbs.length - 1, 'end'); changed(); return;
  }
  b.x = v; autosize(ta); changed();
}
async function bellFor(i) {
  await flush();
  const b = NOTE.body[i];
  const r = b.r && D.reminders.find((x) => x.id === b.r);
  if (r) return openRem(r);
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
  openRem(null, { title: b.x.trim() || NOTE.title || 'Reminder', note_id: NOTE.id, block: i, folder_id: NOTE.folder_id, due_at: d.getTime(), all_day: false });
}

// ---------- menus ----------
function menu(items, anchorTitle) {
  const m = $('#menu');
  $('#menuBody').innerHTML = (anchorTitle ? `<div class="mh">${esc(anchorTitle)}</div>` : '') + items.map((it, k) => `<button data-k="${k}" class="${it.danger ? 'danger' : ''}${it.cur ? ' cur' : ''}">${esc(it.label)}${it.icon ? ico(it.icon) : ''}</button>`).join('');
  m.onclick = (e) => { const b = e.target.closest('button'); m.close(); if (b) items[+b.dataset.k].run(); else if (e.target === m) m.close(); };
  m.showModal();
}
function ask(title, html, okLabel = 'OK') {
  return new Promise((res) => {
    $('#askTitle').textContent = title; $('#askBody').innerHTML = html; $('#askOk').textContent = okLabel;
    const d = $('#ask');
    const done = (v) => { d.close(); res(v); };
    $('#askCancel').onclick = () => done(null);
    $('#askForm').onsubmit = (e) => { e.preventDefault(); const o = {}; $$('input,select', $('#askBody')).forEach((el) => { o[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'radio' ? (el.checked ? el.value : o[el.name]) : el.value; }); done(o); };
    d.showModal();
    const f = $('input[type=text],input[type=email]', d); if (f) setTimeout(() => f.focus(), 50);
  });
}
const colorPicker = (cur) => `<div class="colors">${COLORS.map((c) => `<label class="c-${c}"><input type="radio" name="color" value="${c}"${c === cur ? ' checked' : ''}><span></span></label>`).join('')}</div>`;
async function folderDialog(f) {
  const others = USERS.filter((u) => u.email !== ME.email).map((u) => u.name).join(', ');
  const canShare = !f || f.owner === ME.email;
  const o = await ask(f ? 'Edit Folder' : 'New Folder', `<input class="field" type="text" name="name" placeholder="Name" value="${esc(f ? f.name : '')}" maxlength="80" autocomplete="off">${colorPicker(f ? f.color : 'blue')}
    ${canShare ? `<label class="chkline"><input type="checkbox" name="shared"${f && f.shared ? ' checked' : ''}> Share with ${esc(others || 'everyone on Notes')}</label>` : ''}`, f ? 'Save' : 'Create');
  if (!o || !o.name.trim()) return;
  try {
    const body = { name: o.name.trim(), color: o.color || 'blue' };
    if (canShare) body.shared = !!o.shared;
    const j = f ? await call('/api/folders/' + f.id, { method: 'PATCH', body }) : await call('/api/folders', { method: 'POST', body });
    if (f) { await load(); } else D.folders.push(j.folder);
    if (!f) select('f:' + j.folder.id); else { drawSide(); drawList(); }
  } catch (e) { fail(e); }
}
async function deleteFolder(f) {
  const n = D.notes.filter((x) => x.folder_id === f.id).length, r = D.reminders.filter((x) => x.folder_id === f.id && !x.done_at).length;
  const o = await ask(`Delete “${f.name}”?`, `<p style="text-align:center;margin:0 0 8px;color:var(--mut)">${n} note${n === 1 ? '' : 's'} and ${r} reminder${r === 1 ? '' : 's'} will move to Recently Deleted.</p>`, 'Delete');
  if (!o) return;
  try { await call('/api/folders/' + f.id, { method: 'DELETE' }); await load(); select('f:none'); } catch (e) { fail(e); }
}
function moveNoteMenu() {
  menu([{ label: 'Inbox', cur: !NOTE.folder_id, run: () => moveNote(null) }, ...D.folders.map((f) => ({ label: f.name + (f.shared ? ' (shared)' : ''), cur: NOTE.folder_id === f.id, run: () => moveNote(f.id) }))], 'Move to folder');
}
async function moveNote(fid) {
  await flush();
  try { const j = await call('/api/notes/' + NOTE.id, { method: 'PATCH', body: { folder_id: fid } }); NOTE.folder_id = j.note.folder_id; NOTE.owner = j.note.owner; upsertMeta(j.note); await load(); drawWhen(); drawSide(); drawList(); toast('Moved to ' + folderName(fid)); } catch (e) { fail(e); }
}
async function deleteNote() {
  await flush();
  const id = NOTE.id;
  try {
    await call('/api/notes/' + id, { method: 'DELETE' });
    D.notes = D.notes.filter((n) => n.id !== id); NOTE = null; TRASH = null;
    toast('Moved to Recently Deleted'); go('#/l'); drawAll();
  } catch (e) { fail(e); }
}

// ---------- settings ----------
function isIOS() { return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
function standalone() { return navigator.standalone || matchMedia('(display-mode: standalone)').matches; }
function deviceLabel() { const u = navigator.userAgent; if (/iPhone/.test(u)) return 'iPhone'; if (/iPad/.test(u) || (isIOS() && /Mac/.test(u))) return 'iPad'; if (/Mac/.test(u)) return 'Mac'; if (/Android/.test(u)) return 'Android'; if (/Windows/.test(u)) return 'Windows PC'; return 'Browser'; }
async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return { ok: false, why: isIOS() && !standalone() ? 'ios-browser' : 'unsupported' };
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  return { ok: true, sub, perm: Notification.permission };
}
async function drawSettings() {
  const body = $('#setBody');
  const ps = await pushState().catch(() => ({ ok: false, why: 'unsupported' }));
  let push = '';
  if (!ps.ok && ps.why === 'ios-browser') {
    push = `<div class="group"><div class="cell"><span class="ic red">${ico('bell')}</span><div class="cl"><b>Add Notes to your Home Screen</b></div></div></div>
      <p class="note">On iPhone and iPad, reminders can only alert you from the Home Screen app: tap Share <b>⎙</b> → <b>Add to Home Screen</b>, open Notes from there, then come back to Settings and turn on notifications.</p>`;
  } else if (!ps.ok) {
    push = `<p class="note">This browser can't receive notifications.</p>`;
  } else {
    const on = !!ps.sub && ps.perm === 'granted';
    push = `<div class="group">
      <div class="cell"><span class="ic red">${ico('bell')}</span><div class="cl"><b>Notifications on this ${esc(deviceLabel())}</b><small>${on ? 'On' : ps.perm === 'denied' ? 'Blocked in system settings' : 'Off'}</small></div><label class="sw"><input type="checkbox" id="pushToggle"${on ? ' checked' : ''}${ps.perm === 'denied' ? ' disabled' : ''}><i></i></label></div>
      ${SUBS.length ? `<button class="cell" id="pushTest"><span class="ic blue">${ico('bell')}</span><div class="cl"><b style="color:var(--blue)">Send a test notification</b></div></button>` : ''}
    </div>
    <p class="note">${SUBS.length ? `Signed up: ${SUBS.map((s) => esc(s.label || 'device')).join(', ')}.` : 'No devices signed up yet.'} Reminders alert at their time; date-only reminders alert at 9 AM.</p>`;
  }
  const th = (() => { try { return localStorage.getItem('theme') || 'system'; } catch (_) { return 'system'; } })();
  body.innerHTML = `<div class="set">
    <h4>Reminders</h4>${push}
    <h4>Appearance</h4>
    <div class="group"><div class="cell"><div class="themes" id="themes">${['system', 'light', 'dark'].map((t) => `<button data-t="${t}" class="${t === th ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div></div></div>
    <h4>Import</h4>
    <div class="group"><button class="cell" id="impBtn"><span class="ic yellow">${ico('note')}</span><div class="cl"><b style="color:var(--blue)">Import Apple Notes / Reminders file…</b></div></button></div>
    <div class="group"><a class="cell" href="/export-apple.js" download="export-apple.js" style="text-decoration:none;color:inherit"><span class="ic gray">${ico('note')}</span><div class="cl"><b style="color:var(--blue)">Download the Mac export script</b></div></a></div>
    <p class="note">On a Mac: open Terminal, run <b>cd ~/Downloads</b>, then <b>osascript -l JavaScript export-apple.js &gt; ~/Desktop/apple-export.json</b> and allow Terminal to control Notes and Reminders. Then import <b>apple-export.json</b> from your Desktop above. Your folders and lists come in as private folders; running it again skips anything already imported. Locked notes and pictures are left out.</p>
    ${ME.admin ? `<h4>People</h4><div class="group" id="people"><div class="cell"><div class="cl"><small style="color:var(--mut)">Loading…</small></div></div></div>
      <p class="note">People sign in with their Google account. Shared folders are visible to everyone listed here.</p>` : ''}
    <h4>Account</h4>
    <div class="group"><div class="cell"><div class="cl"><b>${esc(ME.name)}</b><small style="color:var(--mut)">${esc(ME.email)}</small></div></div>
      <a class="cell" href="/cdn-cgi/access/logout" style="color:var(--red);text-decoration:none;justify-content:center">Sign Out</a></div>
  </div>`;
  if (ME.admin) drawPeople();
}
async function drawPeople() {
  try {
    const j = await call('/api/admin/people');
    $('#people').innerHTML = j.people.map((p) => `<div class="cell"><div class="cl"><b>${esc(p.name)}${p.admin ? ' <small style="color:var(--mut)">admin</small>' : ''}</b><small style="color:var(--mut)">${esc(p.email)} · ${p.notes} notes · ${p.reminders} open reminders · ${p.devices} device${p.devices === 1 ? '' : 's'}</small></div>${p.email !== ME.email ? `<button class="act" data-del-person="${esc(p.email)}" style="color:var(--red)">Remove</button>` : ''}</div>`).join('')
      + `<button class="cell" id="addPerson"><span class="ic green">${ico('people')}</span><div class="cl"><b style="color:var(--blue)">Add Person…</b></div></button>`;
    $('#people').dataset.canEdit = j.canEditSignIn ? '1' : '';
  } catch (e) { fail(e); }
}
async function togglePush(on) {
  try {
    const reg = await navigator.serviceWorker.ready;
    if (on) {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { toast('Notifications were not allowed'); return drawSettings(); }
      if (!VAPID) throw new Error('Push keys are not set up on the server yet.');
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(VAPID) });
      await call('/api/push/subscribe', { method: 'POST', body: { ...sub.toJSON(), label: deviceLabel() } });
      toast('Notifications are on for this device');
    } else {
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await call('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
      toast('Notifications are off for this device');
    }
    SUBS = (await call('/api/me')).subs;
  } catch (e) { fail(e); }
  drawSettings();
}
function b64ToBytes(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
function applyTheme(t) {
  try { localStorage.setItem('theme', t); } catch (_) {}
  if (t === 'system') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', t);
}

// ---------- wiring ----------
function wire() {
  // Sidebar
  $('#sideBody').addEventListener('click', (e) => { const b = e.target.closest('[data-sel]'); if (b) { $('#q').value = ''; select(b.dataset.sel); } });
  let qt = null;
  $('#q').addEventListener('input', () => {
    clearTimeout(qt);
    const q = $('#q').value.trim();
    if (!q) { if (SEL === 'search') select(localStorage.getItem('sel') || 'today'); return; }
    qt = setTimeout(async () => {
      try { const j = await call('/api/search?q=' + encodeURIComponent(q)); SEARCH = { q, ...j }; if (SEL !== 'search') { SEL = 'search'; go('#/l'); } drawList(); drawSide(); } catch (e) { fail(e); }
    }, 250);
  });
  $('#newFolderBtn').onclick = () => folderDialog(null);
  $('#settingsBtn').onclick = async () => { $('#setSheet').showModal(); drawSettings(); };
  $('#setDone').onclick = () => $('#setSheet').close();
  $('#setBody').addEventListener('click', async (e) => {
    const t = e.target.closest('[data-t]'); if (t) { applyTheme(t.dataset.t); $$('#themes button').forEach((b) => b.classList.toggle('on', b === t)); return; }
    if (e.target.closest('#pushTest')) { try { const r = await call('/api/push/test', { method: 'POST' }); toast(r.sent ? `Sent to ${r.sent} device${r.sent === 1 ? '' : 's'}` : 'Could not send: ' + (r.errors || []).join('; ')); } catch (x) { fail(x); } return; }
    if (e.target.closest('#impBtn')) { $('#importFile').click(); return; }
    if (e.target.closest('#addPerson')) {
      const o = await ask('Add Person', `<input class="field" type="text" name="name" placeholder="Name" autocomplete="off"><input class="field" type="email" name="email" placeholder="Google email address" autocomplete="off">`, 'Add');
      if (!o) return;
      try { const r = await call('/api/admin/people', { method: 'POST', body: o }); toast(r.signIn === 'added' ? 'Added — they can sign in now' : r.signIn === 'not-configured' ? 'Added. Ask Claude to add their email to the Notes sign-in policy.' : 'Added, but sign-in: ' + r.signIn); USERS = (await call('/api/me')).users; drawPeople(); } catch (x) { fail(x); }
      return;
    }
    const dp = e.target.closest('[data-del-person]');
    if (dp) { if (!(await ask('Remove ' + dp.dataset.delPerson + '?', '<p style="text-align:center;color:var(--mut);margin:0 0 8px">Their notes stay in the database; they just can’t sign in.</p>', 'Remove'))) return; try { await call('/api/admin/people/' + encodeURIComponent(dp.dataset.delPerson), { method: 'DELETE' }); drawPeople(); } catch (x) { fail(x); } }
  });
  $('#setBody').addEventListener('change', (e) => { if (e.target.id === 'pushToggle') togglePush(e.target.checked); });
  $('#importFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      toast('Importing…');
      const r = await call('/api/import', { method: 'POST', body: data });
      toast(`Imported ${r.notes} notes and ${r.reminders} reminders${r.skipped ? ` (${r.skipped} already here)` : ''}`);
      await load(); drawAll();
    } catch (x) { fail(x); }
  });

  // List
  $('#listBack').onclick = () => go('#/');
  $('#seg').addEventListener('click', (e) => { const b = e.target.closest('[data-m]'); if (!b) return; MODE = b.dataset.m; try { localStorage.setItem('mode', MODE); } catch (_) {} drawList(); });
  $('#listMore').onclick = () => {
    const f = folderOf(curFolder()); if (!f) return;
    const mine = f.owner === ME.email;
    menu([
      { label: 'Edit Folder…', icon: 'folder', run: () => folderDialog(f) },
      ...(mine ? [{ label: f.shared ? 'Stop Sharing' : 'Share Folder', icon: 'people', run: async () => { try { await call('/api/folders/' + f.id, { method: 'PATCH', body: { shared: !f.shared } }); await load(); drawAll(); toast(f.shared ? 'No longer shared' : 'Shared'); } catch (e) { fail(e); } } }] : []),
      { label: SHOW_DONE ? 'Hide Completed' : 'Show Completed', icon: 'check', run: () => { SHOW_DONE = !SHOW_DONE; drawList(); } },
      ...(mine ? [{ label: 'Delete Folder', icon: 'trash', danger: true, run: () => deleteFolder(f) }] : []),
    ], f.shared && !mine ? `Shared by ${who(f.owner)}` : f.name);
  };
  $('#newRemBtn').onclick = () => { const qa = $('#quickAdd'); if (qa && !wideRem()) { qa.scrollIntoView({ block: 'center' }); qa.focus(); } else openRem(null, SEL === 'today' ? { due_at: (() => { const d = new Date(); d.setHours(9, 0, 0, 0); return d.getTime(); })(), all_day: true } : SEL === 'flagged' ? { flagged: true } : {}); };
  $('#listCompose').onclick = () => newNote();
  $('#sideCompose').onclick = () => newNote();
  const lb = $('#listBody');
  lb.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]');
    const row = e.target.closest('[data-rid]');
    if (act && act.dataset.act === 'showdone') { SHOW_DONE = !SHOW_DONE; drawList(); return; }
    if (act && act.dataset.act === 'newNote') return newNote();
    if (row && act) { const r = D.reminders.find((x) => x.id === row.dataset.rid) || (SEARCH && SEARCH.reminders.find((x) => x.id === row.dataset.rid)); if (!r) return; if (act.dataset.act === 'toggle') toggleRem(r, row); else openRem(r); return; }
    const n = e.target.closest('[data-nid]'); if (n) { location.hash = '#/n/' + n.dataset.nid; return; }
    const tn = e.target.closest('[data-trash-n]'); if (tn) { if (await ask('Restore note?', '', 'Restore')) { await call('/api/notes/' + tn.dataset.trashN + '/restore', { method: 'POST' }).catch(fail); TRASH = null; await load(); drawAll(); toast('Restored'); } return; }
    const tr = e.target.closest('[data-trash-r]'); if (tr) { if (await ask('Restore reminder?', '', 'Restore')) { await call('/api/reminders/' + tr.dataset.trashR + '/restore', { method: 'POST' }).catch(fail); TRASH = null; await load(); drawAll(); toast('Restored'); } }
  });
  lb.addEventListener('keydown', (e) => { if (e.target.id === 'quickAdd' && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); const v = e.target.value.trim(); if (!v) return e.target.blur(); e.target.value = ''; quickAdd(v).catch(fail); } });
  lb.addEventListener('focusout', (e) => { if (e.target.id === 'quickAdd' && e.target.value.trim()) { const v = e.target.value.trim(); e.target.value = ''; quickAdd(v).catch(fail); } });

  // Note editor
  $('#detBack').onclick = () => { go('#/l'); };
  $('#title').addEventListener('input', (e) => { if (!NOTE) return; NOTE.title = e.target.value.replace(/\n/g, ' '); if (e.target.value.includes('\n')) e.target.value = NOTE.title; autosize(e.target); changed(); });
  $('#title').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (!NOTE.body.length) NOTE.body.push({ t: 'p', x: '' }); focusBlock(0, 0); } if (e.key === 'ArrowDown') { e.preventDefault(); focusBlock(0, 0); } });
  const bl = $('#blocks');
  bl.addEventListener('keydown', blockKey);
  bl.addEventListener('input', blockInput);
  bl.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]'); if (!act) return;
    const i = +act.closest('.blk').dataset.i;
    if (act.dataset.act === 'check') {
      const b = NOTE.body[i]; b.d = !b.d; if (!b.d) delete b.d;
      act.closest('.blk').classList.toggle('done', !!b.d);
      const r = b.r && D.reminders.find((x) => x.id === b.r);
      if (r && !r.repeat) { r.done_at = b.d ? Date.now() : null; setTimeout(() => { drawList(); drawSide(); }, 300); }
      changed(); save();
    } else if (act.dataset.act === 'bell') bellFor(i);
  });
  bl.addEventListener('mousedown', (e) => { if (e.target.closest('[data-act]')) e.preventDefault(); }); // keep the keyboard focus
  $('#tail').onclick = () => { if (!NOTE) return; const last = NOTE.body[NOTE.body.length - 1]; if (last && !last.x && last.t === 'p') return focusBlock(NOTE.body.length - 1, 0); NOTE.body.push({ t: last && last.t === 'check' ? 'check' : 'p', x: '' }); renderBlocks(NOTE.body.length - 1, 0); changed(); };
  $('#noteRems').addEventListener('click', (e) => { const row = e.target.closest('[data-rid]'); const act = e.target.closest('[data-act]'); if (!row || !act) return; const r = D.reminders.find((x) => x.id === row.dataset.rid); if (!r) return; if (act.dataset.act === 'toggle') toggleRem(r, row); else openRem(r); });
  for (const id of ['chkBtn', 'fmtBtn', 'remindBtn', 'noteMore']) $('#' + id).addEventListener('mousedown', (e) => e.preventDefault());
  $('#chkBtn').onclick = () => setType('check');
  $('#fmtBtn').onclick = () => {
    const i = curBlockIndex(); const cur = i >= 0 ? NOTE.body[i].t : null;
    const keep = i >= 0 ? i : null;
    const apply = (t) => { if (keep != null) { focusBlock(keep); NOTE.body[keep].t = t; if (t !== 'check') { delete NOTE.body[keep].d; delete NOTE.body[keep].r; } renderBlocks(keep, 'end'); changed(); } else setType(t); };
    menu([{ label: 'Heading', cur: cur === 'h', run: () => apply('h') }, { label: 'Body', cur: cur === 'p', run: () => apply('p') }, { label: '• Bulleted List', cur: cur === 'li', run: () => apply('li') }, { label: '◯ Checklist', cur: cur === 'check', run: () => apply('check') }], 'Format');
  };
  $('#remindBtn').onclick = async () => { await flush(); const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); openRem(null, { title: NOTE.title || 'Look at note', note_id: NOTE.id, folder_id: NOTE.folder_id, due_at: d.getTime(), all_day: false }); };
  $('#noteMore').onclick = () => {
    const checks = NOTE.body.filter((b) => b.t === 'check');
    menu([
      { label: NOTE.pinned ? 'Unpin Note' : 'Pin Note', icon: 'pin', run: async () => { try { const j = await call('/api/notes/' + NOTE.id, { method: 'PATCH', body: { pinned: !NOTE.pinned } }); NOTE.pinned = j.note.pinned; upsertMeta(j.note); } catch (e) { fail(e); } } },
      { label: 'Move to Folder…', icon: 'folder', run: moveNoteMenu },
      ...(checks.some((b) => b.d) ? [{ label: 'Uncheck All', icon: 'checklist', run: () => { checks.forEach((b) => delete b.d); renderBlocks(); changed(); } }, { label: 'Move Checked to Bottom', icon: 'checklist', run: () => { const un = NOTE.body.filter((b) => !(b.t === 'check' && b.d)), dn = NOTE.body.filter((b) => b.t === 'check' && b.d); NOTE.body = [...un, ...dn]; renderBlocks(); changed(); } }] : []),
      { label: 'Copy Text', icon: 'note', run: () => { const t = [NOTE.title, ...NOTE.body.map((b) => (b.t === 'check' ? (b.d ? '✓ ' : '○ ') : b.t === 'li' ? '• ' : '') + b.x)].join('\n'); navigator.clipboard.writeText(t).then(() => toast('Copied'), () => toast('Could not copy')); } },
      { label: 'Delete Note', icon: 'trash', danger: true, run: deleteNote },
    ]);
  };

  // Reminder sheet
  const rs = $('#remSheet');
  ['rHasDate', 'rHasTime', 'rRepeat', 'rDate', 'rTime'].forEach((id) => $('#' + id).addEventListener('change', () => {
    if (id === 'rHasTime' && $('#rHasTime').checked) $('#rHasDate').checked = true;
    if (id === 'rHasDate' && !$('#rHasDate').checked) { $('#rHasTime').checked = false; $('#rRepeat').value = ''; }
    remUI();
  }));
  $('#rQuick').addEventListener('click', (e) => { const b = e.target.closest('[data-q]'); if (b) quickDate(b.dataset.q); });
  $('#remCancel').onclick = () => { REM = null; REM_NEW = null; rs.close('cancel'); };
  $('#remForm').addEventListener('submit', () => { saveRem(); });
  $('#rTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('#remDone').click(); } });
  rs.addEventListener('cancel', () => { REM = null; });
  rs.addEventListener('click', (e) => { if (e.target === rs) { rs.close(); saveRem(); } });
  $('#rDelete').onclick = async () => {
    const r = REM; rs.close('cancel');
    try { await call('/api/reminders/' + r.id, { method: 'DELETE' }); D.reminders = D.reminders.filter((x) => x.id !== r.id); TRASH = null;
      if (NOTE && r.note_id === NOTE.id) { const b = NOTE.body.find((x) => x.r === r.id); if (b) { delete b.r; renderBlocks(); } }
      drawSide(); drawList(); drawNoteRems(); toast('Reminder deleted'); } catch (e) { fail(e); }
  };
  $('#rOpenNote').onclick = () => { const id = (REM || REM_NEW || {}).note_id; rs.close('cancel'); if (id) location.hash = '#/n/' + id; };

  // Keyboard shortcuts (Mac / iPad keyboard)
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === 'n' && !e.shiftKey) { e.preventDefault(); newNote(); }
    if (mod && e.key === 'n' && e.shiftKey) { e.preventDefault(); openRem(null); }
    if (mod && e.key === 'f' && !e.target.closest('#editor')) { e.preventDefault(); setView(wide() ? document.body.dataset.view : 'side'); $('#q').focus(); }
  });
  window.addEventListener('beforeunload', () => { if (dirty && NOTE) navigator.sendBeacon && fetch('/api/notes/' + NOTE.id, { method: 'PATCH', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: NOTE.title, body: NOTE.body }) }); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
}
function wideRem() { return false; }

boot();
