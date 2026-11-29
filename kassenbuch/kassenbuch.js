// Kassenbuch: speichert alle Buchungen als eine JSON-Datei im privaten Daten-Repo (Standard: bntysx/notizen).
// Jede Änderung ist ein Commit. Buchungen werden nur hinzugefügt oder storniert, nie geändert oder gelöscht.
// Dadurch lassen sich gleichzeitige Änderungen von PC und iPhone ohne Datenverlust zusammenführen.

import { Repo } from '../js/github.js';

const $ = (s) => document.querySelector(s);
const PATH = '.kassenbuch/kassenbuch.json';
const MON = ['Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const EMPTY = { version: 1, firma: '', start: null, betrag: 0, entries: [], notes: {} };
const DEVICE = /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Handy' : 'PC';

const store = {
  get(k, f, prefix = 'kb.') {
    try { const v = localStorage.getItem(prefix + k); return v === null ? f : JSON.parse(v); } catch { return f; }
  },
  set(k, v) { try { localStorage.setItem('kb.' + k, JSON.stringify(v)); } catch { /* ohne Zwischenspeicher weiter */ } },
  del(k) { try { localStorage.removeItem('kb.' + k); } catch {} },
};

/* ---------- Hilfen ---------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const ymOf = (d) => d.slice(0, 7);
const ymAdd = (ym, k) => { let [y, m] = ym.split('-').map(Number); m += k; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return `${y}-${pad(m)}`; };
const ymName = (ym) => { const [y, m] = ym.split('-'); return `${MON[+m - 1]} ${y}`; };
const dShort = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}.`;
const dLong = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const clone = (o) => JSON.parse(JSON.stringify(o));
const newId = () => 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function money(c) {
  if (c == null) return '';
  const neg = c < 0; c = Math.abs(c);
  return (neg ? '−' : '') + String(Math.floor(c / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + pad(c % 100);
}
function parseMoney(s) {
  s = String(s || '').trim().replace(/\s|€/g, '');
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100);
}

function errorText(e) {
  switch (e && e.status) {
    case 0: return 'Keine Verbindung zum Internet.';
    case 401: return 'Der Token ist ungültig oder abgelaufen.';
    case 403: return 'Der Token hat dafür keine Berechtigung (nötig: Contents – Lesen und Schreiben).';
    case 404: return 'Repo nicht gefunden. Stimmen Konto und Repo-Name, und darf der Token darauf zugreifen?';
    default: return (e && e.message) || 'Unbekannter Fehler.';
  }
}

/* ---------- Daten ---------- */

let repo = null;
let remote = store.get('remote', null); // { data, sha } – letzter bekannter Stand auf GitHub
let pending = store.get('pending', []); // Änderungen, die noch nicht auf GitHub sind
let S = clone(EMPTY); // was angezeigt wird: remote + pending
let view = ymOf(today());

// Wendet Änderungen auf einen Stand an. Doppelte oder nicht mehr gültige Änderungen werden übersprungen.
function applyOps(base, ops) {
  const d = clone(base);
  d.entries = d.entries || [];
  d.notes = d.notes || {};
  for (const op of ops) {
    if (op.t === 'add') {
      if (d.start && ymOf(op.e.date) >= d.start && !d.entries.some((e) => e.id === op.e.id)) d.entries.push(op.e);
    } else if (op.t === 'storno') {
      const orig = d.entries.some((e) => e.id === op.e.stornoOf);
      const done = d.entries.some((e) => e.stornoOf === op.e.stornoOf);
      if (orig && !done) d.entries.push(op.e);
    } else if (op.t === 'set') {
      d.firma = op.firma;
      if (!d.entries.length && op.start) { d.start = op.start; d.betrag = op.betrag; }
    } else if (op.t === 'note') {
      if (op.text) d.notes[op.ym] = op.text; else delete d.notes[op.ym];
    }
  }
  return d;
}

function recompute() {
  S = applyOps(remote ? remote.data : EMPTY, pending);
  if (S.start && view < S.start) view = S.start;
  render();
}

function addOp(op) {
  pending.push(op);
  store.set('pending', pending);
  recompute();
  sync();
}

function commitMessage(ops) {
  if (ops.length > 1) return `${ops.length} Änderungen im Kassenbuch (${DEVICE})`;
  const op = ops[0];
  const e = op.e;
  if (op.t === 'add') return `Buchung ${dLong(e.date)}: ${e.text} ${e.ein ? '+' + money(e.ein) : '−' + money(e.aus)} € (${DEVICE})`;
  if (op.t === 'storno') return `${e.text} ${e.ein ? '+' + money(e.ein) : '−' + money(e.aus)} € (${DEVICE})`;
  if (op.t === 'note') return `Notiz ${ymName(op.ym)} (${DEVICE})`;
  return `Kassenbuch-Einstellungen (${DEVICE})`;
}

async function getRemote() {
  try {
    const f = await repo.getFile(PATH);
    return { data: JSON.parse(f.content), sha: f.sha };
  } catch (e) {
    if (e.status === 404) return { data: clone(EMPTY), sha: null };
    throw e;
  }
}

function setRemote(r) { remote = r; store.set('remote', r); }

let syncing = null;
let again = false;
function sync() {
  if (!repo) return Promise.resolve();
  if (syncing) { again = true; return syncing; }
  syncing = doSync().finally(() => {
    syncing = null;
    if (again) { again = false; sync(); }
  });
  return syncing;
}

async function doSync() {
  if (pending.length) status('Speichert …');
  try {
    let fresh = !remote;
    if (!pending.length || fresh) { setRemote(await getRemote()); fresh = true; }
    for (let attempt = 0; pending.length && attempt < 4; attempt++) {
      const ops = pending.slice();
      const next = applyOps(remote.data, ops);
      try {
        const res = await repo.putFile(PATH, JSON.stringify(next, null, 1) + '\n', remote.sha, commitMessage(ops));
        setRemote({ data: next, sha: res.sha });
        pending = pending.slice(ops.length);
        store.set('pending', pending);
      } catch (e) {
        if (!e.conflict) throw e;
        setRemote(await getRemote()); // anderes Gerät war schneller: neu laden und eigene Änderungen darauf anwenden
      }
    }
    recompute();
    status(pending.length ? `${pending.length} Änderung(en) warten auf Speicherung` : 'Auf GitHub gespeichert', !!pending.length);
    if (!S.start && !document.querySelector('dialog[open]')) openSet(true);
  } catch (e) {
    recompute();
    if (e.status === 401) { needSetup(errorText(e)); return; }
    status(errorText(e) + (pending.length ? ` ${pending.length} Änderung(en) warten.` : ''), true);
  }
}

/* ---------- Anzeige ---------- */

let stT;
function status(t, bad = false) {
  const s = $('#status');
  s.textContent = t;
  s.classList.toggle('bad', bad);
  clearTimeout(stT);
  if (!bad) stT = setTimeout(() => { s.textContent = ''; }, 5000);
}

const sorted = () => [...S.entries].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.created - b.created));
function vortrag(ym) { let v = S.betrag || 0; for (const e of S.entries) if (ymOf(e.date) < ym) v += e.ein - e.aus; return v; }

function render() {
  $('#mon').textContent = ymName(view);
  $('#prev').disabled = !S.start || view <= S.start;
  $('#firma').textContent = S.firma || '—';
  $('#zeit').textContent = ymName(view);
  const waiting = new Set(pending.filter((o) => o.e).map((o) => o.e.id));
  const stornoed = new Set(S.entries.filter((e) => e.stornoOf).map((e) => e.stornoOf));
  const list = sorted().filter((e) => ymOf(e.date) === view);
  let sal = S.start ? vortrag(view) : 0, ein = 0, aus = 0, firstNeg = null;

  let h = `<tr class="v"><td class="n"></td><td colspan="4" class="l">${S.start ? 'Vortrag:' : 'Noch nicht eingerichtet'}</td><td class="m hwc">${S.start ? money(sal) : ''}</td></tr>`;
  list.forEach((e, i) => {
    sal += e.ein - e.aus; ein += e.ein; aus += e.aus;
    if (sal < 0 && !firstNeg) firstNeg = e.date;
    let tag = '';
    if (stornoed.has(e.id)) tag = '<span class="tag">storniert</span>';
    if (e.stornoOf) tag = '<span class="tag">Storno</span>';
    if (waiting.has(e.id)) tag += '<span class="tag">noch nicht gespeichert</span>';
    h += `<tr class="e${waiting.has(e.id) ? ' wait' : ''}" data-id="${esc(e.id)}"><td class="n">${i + 1}</td><td class="hwc">${dShort(e.date)}</td>`
      + `<td><span class="hwc">${esc(e.text)}</span>${e.beleg ? `<span class="bl">Beleg ${esc(e.beleg)}</span>` : ''}${tag}</td>`
      + `<td class="m hwc">${e.ein ? money(e.ein) : ''}</td><td class="m hwc">${e.aus ? money(e.aus) : ''}</td>`
      + `<td class="m hwc${sal < 0 ? ' neg' : ''}">${money(sal)}</td></tr>`;
  });
  const empty = Math.max(3, 18 - list.length);
  for (let i = 0; i < empty; i++) h += '<tr class="x"><td class="n"></td><td></td><td></td><td></td><td></td><td></td></tr>';
  $('#rows').innerHTML = h;

  $('#sEin').textContent = S.start ? money(ein) : '';
  $('#sAus').textContent = S.start ? money(aus) : '';
  $('#sSal').textContent = S.start ? money(sal) : '';
  $('#sSal').classList.toggle('neg', sal < 0);

  const w = $('#warn');
  w.hidden = !firstNeg;
  if (firstNeg) w.textContent = `Kassastand wird am ${dLong(firstNeg)} negativ. Eine Kassa kann nicht unter null fallen, bitte Buchungen oder Anfangsbestand prüfen.`;

  const notes = $('#notes');
  if (document.activeElement !== notes) notes.value = S.notes[view] || '';

  if (S.start) { let n = 1, y = S.start; while (y < view) { y = ymAdd(y, 1); n++; } $('#pg').textContent = 'Seite ' + n; }
  else $('#pg').textContent = '';
}

function turn(k) {
  const n = ymAdd(view, k);
  if (k < 0 && S.start && n < S.start) return;
  view = n;
  const p = $('#page');
  p.classList.add('turn');
  render();
  setTimeout(() => p.classList.remove('turn'), 120);
}

/* ---------- Bedienung ---------- */

$('#prev').addEventListener('click', () => turn(-1));
$('#next').addEventListener('click', () => turn(1));
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') || /INPUT|TEXTAREA/.test(e.target.tagName)) return;
  if (e.key === 'ArrowLeft') turn(-1);
  if (e.key === 'ArrowRight') turn(1);
});
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

// Neue Buchung
function openNew() {
  if (!S.start) { openSet(true); return; }
  const t = today();
  $('#eDat').value = ymOf(t) === view ? t : view + '-01';
  $('#eDat').min = S.start + '-01';
  $('#eBet').value = ''; $('#eTxt').value = ''; $('#eBel').value = ''; $('#eErr').textContent = '';
  $('#dE').showModal();
  $('#eBet').focus();
}
$('#add').addEventListener('click', openNew);
$('#fE').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const d = $('#eDat').value, b = parseMoney($('#eBet').value), t = $('#eTxt').value.trim(), art = $('#fE').art.value;
  let err = '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) err = 'Bitte ein Datum wählen.';
  else if (ymOf(d) < S.start) err = 'Das Datum liegt vor dem ersten Monat des Kassenbuchs.';
  else if (!(b > 0)) err = 'Bitte einen Betrag größer 0 eingeben, z. B. 12,50.';
  else if (!t) err = 'Bitte eine Bezeichnung eingeben.';
  if (err) { $('#eErr').textContent = err; return; }
  const e = { id: newId(), date: d, text: t, beleg: $('#eBel').value.trim(), ein: art === 'ein' ? b : 0, aus: art === 'aus' ? b : 0, created: Date.now(), device: DEVICE };
  view = ymOf(d);
  $('#dE').close();
  addOp({ t: 'add', e });
});

// Details und Storno
let cur = null, armed = false;
$('#rows').addEventListener('click', (ev) => {
  const tr = ev.target.closest('tr');
  if (!tr) return;
  if (tr.classList.contains('x')) { openNew(); return; }
  if (!tr.dataset.id) return;
  cur = S.entries.find((x) => x.id === tr.dataset.id);
  if (!cur) return;
  const ref = cur.stornoOf && S.entries.find((x) => x.id === cur.stornoOf);
  const done = S.entries.some((x) => x.stornoOf === cur.id);
  $('#sTit').textContent = cur.text;
  const rows = [
    ['Datum', dLong(cur.date)],
    ['Art', cur.ein ? 'Einnahme' : 'Ausgabe'],
    ['Betrag', money(cur.ein || cur.aus) + ' €'],
    ['Beleg-Nr.', cur.beleg || '—'],
    ['Erfasst am', new Date(cur.created).toLocaleString('de-AT') + (cur.device ? ` (${cur.device})` : '')],
  ];
  $('#sDl').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
  $('#sInfo').textContent = cur.stornoOf
    ? `Gegenbuchung zu „${ref ? ref.text : '?'}“ vom ${ref ? dLong(ref.date) : '?'}.`
    : done ? 'Diese Buchung wurde bereits storniert.' : 'Stornieren legt eine Gegenbuchung mit heutigem Datum an. Das Original bleibt stehen.';
  const s = $('#sSto');
  s.hidden = !!cur.stornoOf || done;
  s.textContent = 'Stornieren';
  armed = false;
  $('#dS').showModal();
});
$('#sSto').addEventListener('click', () => {
  if (!armed) { armed = true; $('#sSto').textContent = 'Wirklich stornieren?'; return; }
  let d = today();
  if (d < cur.date) d = cur.date;
  const e = { id: newId(), date: d, text: 'Storno: ' + cur.text, beleg: cur.beleg || '', ein: cur.aus, aus: cur.ein, stornoOf: cur.id, created: Date.now(), device: DEVICE };
  view = ymOf(d);
  $('#dS').close();
  addOp({ t: 'storno', e });
});

// Einstellungen
function openSet(first) {
  const has = S.entries.length > 0;
  $('#cFirma').value = S.firma || '';
  $('#cStart').value = S.start || ymOf(today());
  $('#cBet').value = S.start ? money(S.betrag).replace('−', '-') : '';
  $('#cStart').disabled = has;
  $('#cBet').disabled = has;
  $('#cLock').textContent = has
    ? 'Erster Monat und Anfangsbestand sind fix, sobald Buchungen erfasst sind.'
    : first ? 'Einmal einrichten: Ab welchem Monat führst du das Kassenbuch, und wie viel Bargeld liegt zu Beginn in der Kassa?' : '';
  $('#cErr').textContent = '';
  $('#cConn').textContent = repo ? `Gespeichert in ${repo.owner}/${repo.repo}, Datei ${PATH}` : '';
  if (!$('#dC').open) $('#dC').showModal();
}
for (const id of ['#set', '#hFirma', '#hZeit']) $(id).addEventListener('click', () => openSet(!S.start));
$('#fC').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const op = { t: 'set', firma: $('#cFirma').value.trim() };
  if (!S.entries.length) {
    const st = $('#cStart').value, raw = $('#cBet').value.trim(), b = raw ? parseMoney(raw) : 0;
    if (!/^\d{4}-\d{2}$/.test(st)) { $('#cErr').textContent = 'Bitte den ersten Monat wählen.'; return; }
    if (isNaN(b)) { $('#cErr').textContent = 'Anfangsbestand bitte als Betrag eingeben, z. B. 250,00.'; return; }
    op.start = st; op.betrag = b;
    if (view < st) view = st;
  }
  $('#dC').close();
  addOp(op);
});
$('#cOff').addEventListener('click', () => {
  if (pending.length) { $('#cErr').textContent = 'Es warten noch Änderungen auf die Speicherung. Erst wieder verbinden lassen, dann trennen.'; return; }
  store.del('cfg'); store.del('remote'); store.set('noshare', true);
  repo = null; remote = null;
  $('#dC').close();
  needSetup('');
});

// Notizen
$('#notes').addEventListener('change', () => {
  const v = $('#notes').value.trim();
  if ((S.notes[view] || '') === v) return;
  addOp({ t: 'note', ym: view, text: v });
});

// CSV
$('#csv').addEventListener('click', () => {
  const q = (s) => { s = String(s); return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const list = sorted().filter((e) => ymOf(e.date) === view);
  let sal = S.start ? vortrag(view) : 0;
  const lines = ['Nr;Datum;Bezeichnung;Beleg;Einnahmen;Ausgaben;Saldo;Erfasst', ';;Vortrag;;;;' + money(sal) + ';'];
  list.forEach((e, i) => {
    sal += e.ein - e.aus;
    lines.push([i + 1, dLong(e.date), q(e.text), q(e.beleg || ''), e.ein ? money(e.ein) : '', e.aus ? money(e.aus) : '', money(sal), new Date(e.created).toLocaleString('de-AT')].join(';'));
  });
  const txt = lines.join('\r\n').replace(/−/g, '-');
  try {
    const url = URL.createObjectURL(new Blob(['﻿' + txt], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = `Kassenbuch_${view}.csv`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    status('CSV für ' + ymName(view) + ' erstellt');
  } catch {
    $('#xTxt').value = txt; $('#dX').showModal(); $('#xTxt').select();
  }
});

$('#print').addEventListener('click', () => window.print());

/* ---------- Verbindung ---------- */

function needSetup(message) {
  $('#app').hidden = true;
  $('#setup').hidden = false;
  const np = store.get('cfg', null, 'np.');
  if (np && np.owner) $('#setup-owner').value = np.owner;
  $('#setup-hint').textContent = np && np.token && store.get('noshare', false)
    ? 'Token leer lassen, um den Token vom Notepad auf diesem Gerät zu verwenden.' : '';
  $('#setup-error').textContent = message || '';
}

$('#setup-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const np = store.get('cfg', null, 'np.');
  const cfg = {
    owner: $('#setup-owner').value.trim(),
    repo: $('#setup-repo').value.trim(),
    token: $('#setup-token').value.trim() || (np && np.token) || '',
  };
  if (!cfg.owner || !cfg.repo || !cfg.token) { $('#setup-error').textContent = 'Bitte Konto, Repo und Token eintragen.'; return; }
  const btn = $('#setup-submit');
  btn.disabled = true; btn.textContent = 'Wird verbunden …';
  $('#setup-error').textContent = '';
  const r = new Repo(cfg);
  try {
    await r.init();
    store.set('cfg', cfg);
    store.del('noshare');
    $('#setup-token').value = '';
    connect(r);
  } catch (e) {
    $('#setup-error').textContent = errorText(e);
  } finally {
    btn.disabled = false; btn.textContent = 'Verbinden';
  }
});

function connect(r) {
  repo = r;
  $('#setup').hidden = true;
  $('#app').hidden = false;
  $('#history').href = `https://github.com/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}/commits/${encodeURIComponent(r.branch)}/${PATH}`;
  recompute();
  sync();
}

async function start() {
  let cfg = store.get('cfg', null);
  // Am selben Gerät kann das Kassenbuch die Verbindung vom Notepad mitbenutzen
  if (!cfg && !store.get('noshare', false)) {
    const np = store.get('cfg', null, 'np.');
    if (np && np.token) cfg = np;
  }
  if (!cfg || !cfg.token) return needSetup('');
  const r = new Repo(cfg);
  repo = r;
  $('#setup').hidden = true;
  $('#app').hidden = false;
  recompute();
  try {
    await r.init();
  } catch (e) {
    if (e.status === 401 || e.status === 404) return needSetup(errorText(e));
    status(errorText(e) + ' Du siehst den zuletzt geladenen Stand.', true);
    return;
  }
  connect(r);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
window.addEventListener('online', () => sync());
setInterval(() => { if (!document.hidden && !document.querySelector('dialog[open]')) sync(); }, 60000);
window.addEventListener('beforeunload', (ev) => { if (pending.length) { ev.preventDefault(); ev.returnValue = ''; } });

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

start();
