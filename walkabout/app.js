(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const COLORS = { walking: '#1f6feb', running: '#e8590c', cycling: '#2f9e44', vehicle: '#9aa1a6', other: '#9aa1a6' };

  /* ---------- storage (IndexedDB, stays on this device) ---------- */
  let db;
  const openDb = () => new Promise((res, rej) => {
    const q = indexedDB.open('walkabout', 1);
    q.onupgradeneeded = () => {
      q.result.createObjectStore('days', { keyPath: 'date' });
      q.result.createObjectStore('notes', { keyPath: 'k' });
    };
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
  const tx = (store, mode, fn) => new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => res(r && r.result);
    t.onerror = () => rej(t.error);
  });

  /* ---------- state ---------- */
  let days = [];            // sorted ascending
  let notes = new Map();    // stop.start -> name
  let selected = null;      // date string
  let footOnly = true;

  /* ---------- map ---------- */
  const map = L.map('map').setView([0, 20], 2);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
  }).addTo(map);
  const layer = L.layerGroup().addTo(map);

  /* ---------- formatting ---------- */
  const km = m => (m / 1000).toFixed(m < 10000 ? 2 : 1);
  const hm = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dur = ms => {
    const m = Math.round(ms / 60000);
    return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0');
  };
  const prettyDate = s => new Date(s + 'T12:00:00').toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const dist = d => Walk.dayDistance(d, footOnly);

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    Object.assign(e, props || {});
    for (const k of kids) e.append(k);
    return e;
  }

  /* ---------- rendering ---------- */
  function renderTotals() {
    const box = $('totals');
    box.replaceChildren();
    const now = new Date();
    const mondayOffset = (now.getDay() + 6) % 7;
    const weekStart = Walk.dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - mondayOffset).getTime());
    const monthStart = Walk.dayKey(new Date(now.getFullYear(), now.getMonth(), 1).getTime());
    const sum = f => days.filter(f).reduce((s, d) => s + dist(d), 0);
    const active = days.filter(d => dist(d) > 0);
    const all = sum(() => true);
    const cards = [
      ['This week', sum(d => d.date >= weekStart)],
      ['This month', sum(d => d.date >= monthStart)],
      ['All time', all],
      ['Avg / active day', active.length ? all / active.length : 0],
    ];
    for (const [label, m] of cards) box.append(el('div', { className: 'card' }, el('b', { textContent: km(m) + ' km' }), el('span', { textContent: label })));
  }

  function renderChart() {
    const box = $('chart');
    box.replaceChildren();
    if (!days.length) return;
    const last = days[days.length - 1].date;
    const byDate = new Map(days.map(d => [d.date, d]));
    const list = [];
    const base = new Date(last + 'T12:00:00');
    for (let i = 13; i >= 0; i--) {
      const dt = new Date(base); dt.setDate(base.getDate() - i);
      const key = Walk.dayKey(dt.getTime());
      list.push([key, byDate.has(key) ? dist(byDate.get(key)) : 0]);
    }
    const max = Math.max(1, ...list.map(x => x[1]));
    for (const [key, m] of list) {
      const bar = el('div', { title: prettyDate(key) + ': ' + km(m) + ' km' });
      bar.style.height = Math.max(2, (m / max) * 100) + '%';
      if (!m) bar.className = 'empty';
      if (key === selected) bar.classList.add('sel');
      bar.onclick = () => byDate.has(key) && select(key);
      box.append(bar);
    }
  }

  function renderDays() {
    const ul = $('days');
    ul.replaceChildren();
    if (!days.length) { ul.append(el('li', { className: 'none', textContent: 'Nothing imported yet.' })); return; }
    for (const d of [...days].reverse()) {
      const li = el('li', {},
        el('span', {}, prettyDate(d.date), el('br'), el('small', { textContent: d.stops.length + (d.stops.length === 1 ? ' stop' : ' stops') })),
        el('b', { textContent: km(dist(d)) + ' km' }));
      if (d.date === selected) li.className = 'sel';
      li.onclick = () => select(d.date);
      ul.append(li);
    }
  }

  function stopPopup(stop) {
    const wrap = el('div', { className: 'stop-pop' });
    const input = el('input', { type: 'text', placeholder: 'Name / what you ate…', value: notes.get(stop.start) || stop.name || '' });
    const save = el('button', { type: 'button', textContent: 'Save' });
    save.onclick = async () => {
      const name = input.value.trim();
      await tx('notes', 'readwrite', s => (name ? s.put({ k: stop.start, name }) : s.delete(stop.start)));
      name ? notes.set(stop.start, name) : notes.delete(stop.start);
      save.textContent = 'Saved';
    };
    wrap.append(el('b', { textContent: 'Stopped ' + dur(stop.end - stop.start) }), el('br'),
      el('small', { textContent: hm(stop.start) + ' – ' + hm(stop.end) }), input, save);
    return wrap;
  }

  function drawDay() {
    layer.clearLayers();
    const day = days.find(d => d.date === selected);
    if (!day) return;
    const bounds = [];
    for (const s of day.segments) {
      if (s.pts.length < 2) continue;
      const foot = Walk.isFoot(s.mode);
      const dim = footOnly && !foot;
      L.polyline(s.pts, {
        color: COLORS[s.mode] || COLORS.other, weight: dim ? 2 : 5, opacity: dim ? 0.5 : 0.9, dashArray: dim ? '4 6' : null,
      }).bindTooltip(`${s.mode} · ${km(s.distance)} km · ${hm(s.start)}–${hm(s.end)}`, { sticky: true }).addTo(layer);
      bounds.push(...s.pts);
    }
    for (const st of day.stops) {
      L.circleMarker([st.lat, st.lng], { radius: 8, color: '#c2255c', fillColor: '#f06595', fillOpacity: 0.9, weight: 2 })
        .bindPopup(() => stopPopup(st)).addTo(layer);
      bounds.push([st.lat, st.lng]);
    }
    if (bounds.length) map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17 });
  }

  function select(date) {
    selected = date;
    renderDays(); renderChart(); drawDay();
  }

  function renderAll() {
    if (!days.some(d => d.date === selected)) selected = days.length ? days[days.length - 1].date : null;
    renderTotals(); renderChart(); renderDays(); drawDay();
  }

  /* ---------- import ---------- */
  function say(text, err) { const m = $('msg'); m.textContent = text; m.className = err ? 'err' : ''; }

  const BACKUP_MARK = '{"app":"walkabout-backup"';

  function downloadBackup() {
    if (!days.length) { say('Nothing to back up yet.', true); return; }
    const payload = {
      app: 'walkabout-backup', version: 1, saved: new Date().toISOString(),
      days, notes: [...notes].map(([k, name]) => ({ k, name })),
    };
    // "app" is the first key, so restore can recognise the file from its first characters.
    const text = JSON.stringify(payload);
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = el('a', { href: url, download: 'walkabout-backup-' + Walk.dayKey(Date.now()) + '.json' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    say(`Backup saved: ${days.length} day${days.length === 1 ? '' : 's'}, ${notes.size} note${notes.size === 1 ? '' : 's'}.`);
  }

  async function restoreBackup(text) {
    const b = JSON.parse(text);
    if (!Array.isArray(b.days)) throw new Error('This backup file looks damaged.');
    const ns = Array.isArray(b.notes) ? b.notes : [];
    await tx('days', 'readwrite', s => { b.days.forEach(d => s.put(d)); });
    await tx('notes', 'readwrite', s => { ns.forEach(n => s.put(n)); });
    ns.forEach(n => notes.set(n.k, n.name));
    return b.days.length;
  }

  async function importFiles(files) {
    let added = 0, nFiles = 0;
    for (const f of files) {
      try {
        say('Reading ' + f.name + '…');
        const text = await f.text();
        if (text.startsWith(BACKUP_MARK)) added += await restoreBackup(text);
        else {
          const parsed = Walk.parseFile(text, f.name);
          await tx('days', 'readwrite', s => { parsed.forEach(d => s.put(d)); });
          added += parsed.length;
        }
        nFiles++;
      } catch (e) {
        say(f.name + ': ' + e.message, true);
        return;
      }
    }
    days = await tx('days', 'readonly', s => s.getAll());
    days.sort((a, b) => (a.date < b.date ? -1 : 1));
    renderAll();
    say(added ? `Imported ${added} day${added === 1 ? '' : 's'} from ${nFiles} file${nFiles === 1 ? '' : 's'}.` : 'No walks or stops found in that file.');
  }

  /* ---------- wiring ---------- */
  async function init() {
    db = await openDb();
    days = await tx('days', 'readonly', s => s.getAll());
    days.sort((a, b) => (a.date < b.date ? -1 : 1));
    (await tx('notes', 'readonly', s => s.getAll())).forEach(n => notes.set(n.k, n.name));

    $('file').onchange = e => { importFiles([...e.target.files]); e.target.value = ''; };
    const drop = $('drop');
    ['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', e => importFiles([...e.dataTransfer.files]));

    $('foot').onchange = e => { footOnly = e.target.checked; renderAll(); };
    $('backup').onclick = downloadBackup;
    $('clear').onclick = async () => {
      if (!confirm('Delete all imported walks and notes from this browser?\n\nDownload a backup first if you want to keep them.')) return;
      await tx('days', 'readwrite', s => s.clear());
      await tx('notes', 'readwrite', s => s.clear());
      days = []; notes = new Map(); selected = null;
      renderAll(); say('Cleared.');
    };
    renderAll();
  }

  init().catch(e => say('Could not start: ' + e.message, true));
})();
