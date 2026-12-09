(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const SVGNS = 'http://www.w3.org/2000/svg';

  /* Activity colours: walking is the brand yellow; the rest are chosen to stay distinct from it on a dark surface. */
  const MODES = [
    { key: 'walking', name: 'Walking', color: '#d0ee14' },
    { key: 'running', name: 'Running', color: '#ff7a45' },
    { key: 'cycling', name: 'Cycling', color: '#2dd4bf' },
    { key: 'vehicle', name: 'Vehicle / other', color: '#8b90a8' },
  ];
  const MODE = Object.fromEntries(MODES.map(m => [m.key, m]));
  const bucket = mode => (MODE[mode] ? mode : 'vehicle');
  const STOP_COLOR = '#b388ff';
  // The walked route fades from blue at the start through green to the brand yellow at the end.
  const TRAIL = ['#3fa9ff', '#35d07f', '#d0ee14'];
  const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const trailAt = f => {
    const x = Math.min(1, Math.max(0, f)) * (TRAIL.length - 1), i = Math.min(TRAIL.length - 2, Math.floor(x)), t = x - i;
    const a = hex(TRAIL[i]), b = hex(TRAIL[i + 1]);
    return 'rgb(' + a.map((v, k) => Math.round(v + (b[k] - v) * t)).join(',') + ')';
  };
  const TRAIL_CSS = 'linear-gradient(90deg,' + TRAIL.join(',') + ')';
  const ACCENT = '#d0ee14';
  const DAY_MS = 86400000;

  /* ---------- storage (IndexedDB, stays on this device) ---------- */
  // The database keeps its original name ("walkabout") so data imported before the
  // rename to Footloose is still found. Do not rename it without a migration.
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
  let byDate = new Map();
  let notes = new Map();    // stop.start -> name
  let selected = null;      // date string
  let footOnly = true;
  let rangeDays = 14;       // dashboard range, 0 = all
  let tableView = false;
  let view = 'walks';       // 'walks' | 'dash'

  const visibleModes = () => (footOnly ? MODES.filter(m => m.key === 'walking' || m.key === 'running') : MODES);
  const isVisible = mode => visibleModes().some(m => m.key === bucket(mode));

  /* ---------- formatting ---------- */
  const km = m => (m / 1000).toFixed(m < 10000 ? 2 : 1);
  const kmv = v => v.toFixed(v < 10 ? 2 : 1);
  const hm = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dur = ms => {
    const m = Math.round(ms / 60000);
    return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0');
  };
  const dateOf = s => new Date(s + 'T12:00:00');
  const prettyDate = s => dateOf(s).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const shortDate = s => dateOf(s).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const addDays = (s, n) => { const d = dateOf(s); d.setDate(d.getDate() + n); return Walk.dayKey(d.getTime()); };
  const weekStart = s => addDays(s, -((dateOf(s).getDay() + 6) % 7));

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    Object.assign(e, props || {});
    for (const k of kids) e.append(k);
    return e;
  }
  function sv(tag, attrs, parent) {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.append(e);
    return e;
  }

  /* ---------- data helpers ---------- */
  // km per visible mode for a day
  function parts(day) {
    const p = { walking: 0, running: 0, cycling: 0, vehicle: 0 };
    if (!day) return p;
    for (const s of day.segments) if (isVisible(s.mode)) p[bucket(s.mode)] += s.distance / 1000;
    return p;
  }
  const sumParts = p => p.walking + p.running + p.cycling + p.vehicle;
  const distKm = day => sumParts(parts(day));

  function windowKeys() {
    if (!days.length) return [];
    const last = days[days.length - 1].date;
    const first = rangeDays ? addDays(last, -(rangeDays - 1)) : days[0].date;
    const out = [];
    for (let k = first; k <= last; k = addDays(k, 1)) out.push(k);
    return out;
  }

  /* ---------- tooltip ---------- */
  const tipEl = $('tip');
  function showTip(e, title, rows) {
    tipEl.replaceChildren(el('div', { className: 't', textContent: title }));
    for (const r of rows) {
      const row = el('div', { className: 'r' });
      if (r.c) { const k = el('i'); k.style.background = r.c; row.append(k); }
      row.append(el('span', { textContent: r.l }), el('em', { textContent: r.v }));
      tipEl.append(row);
    }
    tipEl.hidden = false;
    const pad = 14, w = tipEl.offsetWidth, h = tipEl.offsetHeight;
    let x = e.clientX + pad, y = e.clientY + pad;
    if (x + w > innerWidth - 8) x = e.clientX - w - pad;
    if (y + h > innerHeight - 8) y = e.clientY - h - pad;
    tipEl.style.left = Math.max(8, x) + 'px';
    tipEl.style.top = Math.max(8, y) + 'px';
  }
  const hideTip = () => { tipEl.hidden = true; };

  /* ---------- chart primitives ---------- */
  function niceScale(max) {
    if (!(max > 0)) return { max: 1, step: 0.25 };
    const raw = max / 4, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map(f => f * mag).find(s => s >= raw);
    return { max: step * Math.ceil(max / step - 1e-9), step };
  }
  const tickLabel = v => String(Number(v.toFixed(1)));

  // top-rounded (4px) bar, square at the baseline
  function barPath(x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h));
    return `M${x},${y + h}V${y + r}${r ? `A${r},${r} 0 0 1 ${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}` : `H${x + w}`}V${y + h}Z`;
  }

  function frame(box, H, m) {
    box.replaceChildren();
    const W = Math.max(box.clientWidth, 200);
    const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, height: H }, box);
    return { svg, W, H, l: m.l, t: m.t, iw: W - m.l - m.r, ih: H - m.t - m.b };
  }

  function axisY(f, scale) {
    for (let v = 0; v <= scale.max + 1e-9; v += scale.step) {
      const y = f.t + f.ih - (v / scale.max) * f.ih;
      sv('line', { x1: f.l, x2: f.l + f.iw, y1: y, y2: y, class: v === 0 ? 'axis' : 'grid' }, f.svg);
      sv('text', { x: f.l - 6, y: y + 3.5, 'text-anchor': 'end' }, f.svg).textContent = tickLabel(v);
    }
    sv('text', { x: f.l - 6, y: f.t - 10, 'text-anchor': 'end' }, f.svg).textContent = 'km';
  }

  /* Stacked columns by mode. items: [{key, parts, tipTitle, label}]. Height follows the box. */
  function stackedColumns(box, items, o) {
    const H = Math.max(120, box.clientHeight);
    const f = frame(box, H, { l: 36, r: 8, t: 24, b: 22 });
    const mods = visibleModes();
    const totals = items.map(it => mods.reduce((s, m) => s + it.parts[m.key], 0));
    const lineVals = o.line || [];
    const scale = niceScale(Math.max(0, ...totals, ...lineVals.filter(v => v != null)));
    f.svg.setAttribute('role', 'img');
    f.svg.setAttribute('aria-label', o.aria);
    axisY(f, scale);
    const n = items.length;
    if (!n) return;
    const slot = f.iw / n;
    const bw = Math.max(1, Math.min(24, slot > 4 ? slot - 2 : slot * 0.7));
    const yOf = v => f.t + f.ih - (v / scale.max) * f.ih;
    const base = f.t + f.ih;

    const maxI = totals.indexOf(Math.max(...totals));
    const every = Math.max(1, Math.ceil(54 / slot));
    items.forEach((it, i) => {
      const x = f.l + slot * i + (slot - bw) / 2;
      const g = sv('g', { class: 'bar' }, f.svg);
      let cum = 0, lastIdx = -1;
      mods.forEach((m, k) => { if (it.parts[m.key] > 0) lastIdx = k; });
      mods.forEach((m, k) => {
        const v = it.parts[m.key];
        if (!(v > 0)) return;
        const hpx = (v / scale.max) * f.ih;
        const bottom = base - (cum / scale.max) * f.ih;
        const gap = cum > 0 ? 2 : 0;
        const h = hpx - gap;
        cum += v;
        if (h < 0.5) return;
        sv('path', { d: barPath(x, bottom - gap - h, bw, h, k === lastIdx ? 4 : 0), fill: m.color }, g);
      });
      if (i % every === 0 || i === n - 1 && every === 1) {
        sv('text', { x: x + bw / 2, y: H - 6, 'text-anchor': 'middle' }, f.svg).textContent = it.label;
      }
      if (i === maxI && totals[i] > 0 && slot >= 18) {
        sv('text', { x: x + bw / 2, y: yOf(totals[i]) - 5, 'text-anchor': 'middle', class: 'val' }, f.svg).textContent = kmv(totals[i]);
      }
      if (it.key === o.selectedKey) {
        const top = totals[i] > 0 ? yOf(totals[i]) - 2 : base + 2;
        sv('rect', { x: x - 2, y: top, width: bw + 4, height: totals[i] > 0 ? base - top + 2 : 3, rx: 4, class: 'sel-ring' }, f.svg);
      }
      const hit = sv('rect', { x: f.l + slot * i, y: f.t, width: slot, height: f.ih + 22, class: 'hit' }, f.svg);
      hit.onpointermove = e => {
        g.classList.add('hl');
        const rows = mods.filter(m => it.parts[m.key] > 0).map(m => ({ c: m.color, l: m.name, v: kmv(it.parts[m.key]) + ' km' }));
        if (rows.length !== 1) rows.push({ l: 'Total', v: kmv(totals[i]) + ' km' });
        showTip(e, it.tipTitle, rows);
      };
      hit.onpointerleave = () => { g.classList.remove('hl'); hideTip(); };
      if (o.onClick) hit.onclick = () => o.onClick(it.key);
    });

    if (lineVals.length) {
      const pts = lineVals.map((v, i) => (v == null ? null : [f.l + slot * i + slot / 2, yOf(v)])).filter(Boolean);
      if (pts.length > 1) {
        const d = 'M' + pts.map(p => p.map(c => c.toFixed(1)).join(',')).join('L');
        // dark casing so the white line stays readable over the yellow bars
        sv('path', { d, fill: 'none', stroke: '#0b0b0e', 'stroke-width': 4.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', opacity: 0.75, 'pointer-events': 'none' }, f.svg);
        sv('path', { d, fill: 'none', stroke: '#fff', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'pointer-events': 'none' }, f.svg);
      }
    }
  }

  /* ---------- dashboard: tiles ---------- */
  function tile(cls, label, value, unit, sub, subCls) {
    const t = el('div', { className: 'tile ' + cls },
      el('div', { className: 'lbl', textContent: label }),
      el('div', { className: 'val' }, value, unit ? el('small', { textContent: unit }) : ''));
    if (sub) t.append(el('div', { className: 'dlt ' + (subCls || ''), textContent: sub }));
    return t;
  }

  function sparkline(vals) {
    const W = 300, H = 38;
    const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    if (vals.length < 2) return svg;
    const max = Math.max(0.001, ...vals);
    const pts = vals.map((v, i) => [(i / (vals.length - 1)) * W, H - 3 - (v / max) * (H - 8)]);
    const line = 'M' + pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('L');
    sv('path', { d: line + `L${W},${H}L0,${H}Z`, fill: ACCENT, opacity: 0.14 }, svg);
    sv('path', { d: line, fill: 'none', stroke: ACCENT, 'stroke-width': 2, 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' }, svg);
    return svg;
  }

  function renderTiles() {
    const box = $('tiles');
    box.replaceChildren();
    if (!days.length) return;
    const keys = windowKeys();
    const vals = keys.map(k => distKm(byDate.get(k)));
    const total = vals.reduce((a, b) => a + b, 0);
    const active = vals.filter(v => v > 0);

    let delta = '', dcls = '';
    if (rangeDays) {
      const prev = keys.reduce((s, k) => s + distKm(byDate.get(addDays(k, -rangeDays))), 0);
      if (prev > 0) {
        const pct = Math.round(((total - prev) / prev) * 100);
        delta = (pct >= 0 ? '▲ ' : '▼ ') + Math.abs(pct) + '% vs previous ' + rangeDays + ' days';
        dcls = pct >= 0 ? 'up' : 'down';
      }
    }
    const hero = tile('hero', rangeDays ? `Last ${rangeDays} days` : 'All time', kmv(total), 'km', delta, dcls);
    hero.append(sparkline(vals));
    box.append(hero);

    box.append(tile('', 'Average per active day', active.length ? kmv(total / active.length) : '0', 'km', active.length + ' of ' + keys.length + ' days active'));
    let best = 0, bestKey = null;
    keys.forEach((k, i) => { if (vals[i] > best) { best = vals[i]; bestKey = k; } });
    box.append(tile('', 'Longest day', kmv(best), 'km', bestKey ? shortDate(bestKey) : 'No distance in range'));
    const all = days.reduce((s, d) => s + distKm(d), 0);
    box.append(tile('', 'All imported data', kmv(all), 'km', days.length + (days.length === 1 ? ' day' : ' days')));
  }

  /* ---------- dashboard: daily chart ---------- */
  function renderDaily() {
    const keys = windowKeys();
    const mods = visibleModes();
    $('dailySub').textContent = keys.length ? `${shortDate(keys[0])} – ${shortDate(keys[keys.length - 1])} · click a day to open it` : '';
    const lg = $('dailyLegend');
    lg.replaceChildren();
    for (const m of mods) { const i = el('i'); i.style.background = m.key === 'walking' ? TRAIL_CSS : m.color; lg.append(el('span', {}, i, m.name)); }
    const ln = el('i', { className: 'ln' }); ln.style.background = '#fff';
    lg.append(el('span', {}, ln, '7-day average'));

    // 7-day rolling mean (uses days before the window start too)
    const line = keys.map(k => {
      let s = 0;
      for (let j = 0; j < 7; j++) s += distKm(byDate.get(addDays(k, -j)));
      return s / 7;
    });
    const items = keys.map(k => ({ key: k, parts: parts(byDate.get(k)), tipTitle: prettyDate(k), label: shortDate(k) }));

    $('daily').hidden = tableView;
    $('dailyTable').hidden = !tableView;
    if (tableView) { renderDailyTable(keys, mods); return; }
    stackedColumns($('daily'), items, {
      selectedKey: selected, line,
      onClick: k => { if (byDate.has(k)) { select(k); setView('walks'); } },
      aria: 'Stacked column chart of distance per day in kilometres, with a 7-day average line.',
    });
  }

  function renderDailyTable(keys, mods) {
    const box = $('dailyTable');
    box.replaceChildren();
    const table = el('table');
    const head = el('tr', {}, el('th', { textContent: 'Date' }));
    mods.forEach(m => head.append(el('th', { textContent: m.name + ' km' })));
    head.append(el('th', { textContent: 'Total km' }));
    table.append(el('thead', {}, head));
    const body = el('tbody');
    for (const k of [...keys].reverse()) {
      const p = parts(byDate.get(k));
      const tr = el('tr', {}, el('td', { textContent: prettyDate(k) }));
      mods.forEach(m => tr.append(el('td', { textContent: p[m.key] ? kmv(p[m.key]) : '–' })));
      tr.append(el('td', { textContent: sumParts(p) ? kmv(sumParts(p)) : '–' }));
      body.append(tr);
    }
    table.append(body);
    box.append(table);
  }

  /* ---------- dashboard: weekly + weekday + mix ---------- */
  function renderWeekly() {
    const keys = windowKeys();
    if (!keys.length) { $('weekly').replaceChildren(); return; }
    const last = weekStart(keys[keys.length - 1]);
    let first = weekStart(keys[0]);
    while ((dateOf(last) - dateOf(first)) / (7 * DAY_MS) < 7) first = addDays(first, -7);
    const items = [];
    for (let w = first; w <= last; w = addDays(w, 7)) {
      const p = { walking: 0, running: 0, cycling: 0, vehicle: 0 };
      for (let j = 0; j < 7; j++) {
        const dp = parts(byDate.get(addDays(w, j)));
        for (const k in p) p[k] += dp[k];
      }
      items.push({ key: w, parts: p, tipTitle: 'Week of ' + shortDate(w), label: shortDate(w) });
    }
    stackedColumns($('weekly'), items, { aria: 'Column chart of total kilometres per week.' });
  }

  function renderWeekday() {
    const keys = windowKeys();
    const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const sums = names.map(() => ({ walking: 0, running: 0, cycling: 0, vehicle: 0 }));
    const counts = names.map(() => 0);
    for (const k of keys) {
      const wd = (dateOf(k).getDay() + 6) % 7;
      counts[wd]++;
      const p = parts(byDate.get(k));
      for (const m in p) sums[wd][m] += p[m];
    }
    const items = names.map((n, i) => {
      const p = {};
      for (const m in sums[i]) p[m] = counts[i] ? sums[i][m] / counts[i] : 0;
      return { key: i, parts: p, tipTitle: n + ' average (' + counts[i] + (counts[i] === 1 ? ' day' : ' days') + ')', label: n };
    });
    stackedColumns($('weekday'), items, { aria: 'Column chart of average kilometres per weekday.' });
  }

  function renderMix() {
    const box = $('mix');
    box.replaceChildren();
    const keys = windowKeys();
    const mods = visibleModes();
    const tot = {};
    mods.forEach(m => { tot[m.key] = 0; });
    for (const k of keys) { const p = parts(byDate.get(k)); mods.forEach(m => { tot[m.key] += p[m.key]; }); }
    const sum = mods.reduce((s, m) => s + tot[m.key], 0);
    if (!sum) { box.append(el('p', { className: 'sub', textContent: 'No distance in this range.' })); return; }
    const bar = el('div', { className: 'mixbar', role: 'img', ariaLabel: 'Share of distance by activity' });
    mods.forEach(m => {
      if (!tot[m.key]) return;
      const seg = el('div'); seg.style.flex = String(tot[m.key]); seg.style.background = m.color;
      seg.onpointermove = e => showTip(e, m.name, [{ c: m.color, l: Math.round((tot[m.key] / sum) * 100) + '%', v: kmv(tot[m.key]) + ' km' }]);
      seg.onpointerleave = hideTip;
      bar.append(seg);
    });
    box.append(bar);
    mods.forEach(m => {
      const i = el('i'); i.style.background = m.color;
      box.append(el('div', { className: 'mixrow' }, i, m.name,
        el('span', { textContent: Math.round((tot[m.key] / sum) * 100) + '%' }),
        el('b', { textContent: kmv(tot[m.key]) + ' km' })));
    });
  }

  const renderCharts = () => { renderTiles(); renderDaily(); renderWeekly(); renderWeekday(); renderMix(); };

  /* ---------- walks: calendar heatmap (single-hue sequential, dark -> bright yellow) ---------- */
  const RAMP = ['#1f1f26', '#38400a', '#6b7a0d', '#a6bd10', '#e1f65a'];
  function renderCal() {
    const box = $('cal');
    if (!days.length) { box.replaceChildren(); return; }
    const weeks = 26;
    const lastWeek = weekStart(days[days.length - 1].date);
    const firstWeek = addDays(lastWeek, -7 * (weeks - 1));
    const left = 30, top = 18;
    const W = Math.max(box.clientWidth, 260);
    const cell = Math.max(8, Math.min(22, (W - left) / weeks));
    const H = top + cell * 7 + 4;
    const f = frame(box, H, { l: left, r: 0, t: top, b: 0 });
    f.svg.setAttribute('role', 'img');
    f.svg.setAttribute('aria-label', 'Calendar heatmap of daily distance for the last 26 weeks.');
    let max = 0;
    for (let w = 0; w < weeks; w++) for (let d = 0; d < 7; d++) max = Math.max(max, distKm(byDate.get(addDays(firstWeek, w * 7 + d))));
    const level = v => (v <= 0 ? 0 : v < max * 0.25 ? 1 : v < max * 0.5 ? 2 : v < max * 0.75 ? 3 : 4);
    ['Mon', 'Wed', 'Fri'].forEach((n, i) => sv('text', { x: left - 6, y: top + cell * (i * 2) + cell * 0.7, 'text-anchor': 'end' }, f.svg).textContent = n);
    let lastMonth = -1;
    for (let w = 0; w < weeks; w++) {
      const wk = addDays(firstWeek, w * 7);
      const mo = dateOf(wk).getMonth();
      if (mo !== lastMonth && (w === 0 || dateOf(wk).getDate() <= 7)) {
        sv('text', { x: left + w * cell, y: 10 }, f.svg).textContent = dateOf(wk).toLocaleDateString([], { month: 'short' });
        lastMonth = mo;
      }
      for (let d = 0; d < 7; d++) {
        const key = addDays(wk, d);
        const v = distKm(byDate.get(key));
        const r = sv('rect', { x: left + w * cell + 1, y: top + d * cell + 1, width: cell - 2, height: cell - 2, rx: 3, fill: RAMP[level(v)], class: 'cell' }, f.svg);
        if (key === selected) { r.setAttribute('stroke', '#fff'); r.setAttribute('stroke-width', 2); }
        r.onpointermove = e => showTip(e, prettyDate(key), [{ l: byDate.has(key) ? 'Distance' : 'No data', v: kmv(v) + ' km' }]);
        r.onpointerleave = hideTip;
        r.onclick = () => byDate.has(key) && select(key);
      }
    }
  }

  /* ---------- walks: days list ---------- */
  function renderDays() {
    const ul = $('days');
    ul.replaceChildren();
    $('dayCount').textContent = days.length + (days.length === 1 ? ' day' : ' days');
    if (!days.length) { ul.append(el('li', { className: 'none', textContent: 'Nothing imported yet.' })); return; }
    const max = Math.max(0.001, ...days.map(distKm));
    for (const d of [...days].reverse()) {
      const v = distKm(d);
      const meter = el('div', { className: 'meter' }); meter.style.width = Math.max(2, (v / max) * 100) + '%';
      const li = el('li', { tabIndex: 0 },
        el('div', { className: 'd' }, prettyDate(d.date),
          el('small', { textContent: d.stops.length + (d.stops.length === 1 ? ' stop' : ' stops') }), meter),
        el('b', { textContent: kmv(v) + ' km' }));
      if (d.date === selected) li.className = 'sel';
      li.dataset.date = d.date;
      li.onclick = () => select(d.date);
      li.onkeydown = e => { if (e.target === li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(d.date); } };
      ul.append(li);
    }
    const sel = ul.querySelector('li.sel');
    if (sel) {
      const r = sel.getBoundingClientRect(), u = ul.getBoundingClientRect();
      if (r.top < u.top || r.bottom > u.bottom) ul.scrollTop += r.top - u.top - u.height / 2 + r.height / 2;
    }
  }

  /* ---------- walks: selected day (map + stops) ---------- */
  let map, mapLayer, stopMarkers = [];

  function ensureMap() {
    if (map) return;
    map = L.map('map').setView([0, 20], 2);
    // OSM tiles, darkened with a CSS filter (see .leaflet-tile-pane in style.css)
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    mapLayer = L.layerGroup().addTo(map);
  }

  function stopLabel(st) { return notes.get(st.start) || st.name || 'Stop'; }

  function stopPopup(stop) {
    const wrap = el('div', { className: 'stop-pop' });
    const input = el('input', { type: 'text', placeholder: 'Name / what you ate…', value: notes.get(stop.start) || stop.name || '' });
    const save = el('button', { type: 'button', textContent: 'Save' });
    save.onclick = async () => {
      const name = input.value.trim();
      await tx('notes', 'readwrite', s => (name ? s.put({ k: stop.start, name }) : s.delete(stop.start)));
      name ? notes.set(stop.start, name) : notes.delete(stop.start);
      save.textContent = 'Saved';
      renderStops();
    };
    wrap.append(el('b', { textContent: 'Stopped ' + dur(stop.end - stop.start) }), el('br'),
      el('small', { textContent: hm(stop.start) + ' – ' + hm(stop.end) }), input, save);
    return wrap;
  }

  function renderStops() {
    const ul = $('dayStops');
    ul.replaceChildren();
    const day = byDate.get(selected);
    if (!day) return;
    if (!day.stops.length) { ul.append(el('li', { className: 'none', textContent: 'No stops this day' })); return; }
    day.stops.forEach((st, i) => {
      const go = () => { const m = stopMarkers[i]; if (m) { map.setView(m.getLatLng(), Math.max(map.getZoom(), 16)); m.openPopup(); } };
      const li = el('li', { tabIndex: 0 }, el('i'), el('div', {},
        el('b', { textContent: stopLabel(st) }),
        el('small', { textContent: hm(st.start) + ' – ' + hm(st.end) + ' · ' + dur(st.end - st.start) })));
      li.onclick = go;
      li.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } };
      ul.append(li);
    });
  }

  function drawMap() {
    ensureMap();
    mapLayer.clearLayers();
    stopMarkers = [];
    const day = byDate.get(selected);
    const lg = $('mapLegend');
    lg.replaceChildren();
    $('mapNote').hidden = true;
    if (!day) return;

    const present = new Set(day.segments.map(s => bucket(s.mode)));
    for (const m of MODES) if (present.has(m.key)) { const i = el('i'); i.style.background = m.color; lg.append(el('span', {}, i, m.name)); }
    const si = el('i'); si.style.background = STOP_COLOR; lg.append(el('span', {}, si, 'Stop'));

    const bounds = [];
    let first = null, last = null;
    // walking segments share one gradient that runs along the day's walked distance
    const walkTotal = day.segments.reduce((a, x) => a + (bucket(x.mode) === 'walking' && isVisible(x.mode) ? x.distance : 0), 0);
    let walked = 0;
    for (const s of day.segments) {
      if (s.pts.length < 2) continue;
      const vis = isVisible(s.mode), mode = bucket(s.mode), color = MODE[mode].color;
      const tip = `${MODE[mode].name} · ${km(s.distance)} km · ${hm(s.start)}–${hm(s.end)}`;
      if (vis) {
        L.polyline(s.pts, { color, weight: 12, opacity: 0.16, interactive: false }).addTo(mapLayer);
        if (!first || s.start < first.t) first = { t: s.start, p: s.pts[0] };
        if (!last || s.end > last.t) last = { t: s.end, p: s.pts[s.pts.length - 1] };
      }
      if (vis && mode === 'walking' && walkTotal > 0) {
        // Leaflet has no gradient stroke, so draw short pieces, each in its own colour
        const per = s.distance / (s.pts.length - 1);
        for (let k = 1; k < s.pts.length; k++) {
          const f = Math.min(1, (walked + per * (k - 0.5)) / walkTotal);
          L.polyline([s.pts[k - 1], s.pts[k]], { color: trailAt(f), weight: 5, opacity: 1, lineCap: 'round', lineJoin: 'round' })
            .bindTooltip(tip, { sticky: true }).addTo(mapLayer);
        }
        walked += s.distance;
      } else {
        L.polyline(s.pts, { color, weight: vis ? 5 : 2, opacity: vis ? 0.95 : 0.5, dashArray: vis ? null : '4 6', lineCap: 'round', lineJoin: 'round' })
          .bindTooltip(tip, { sticky: true }).addTo(mapLayer);
      }
      bounds.push(...s.pts);
    }
    if (first) L.circleMarker(first.p, { radius: 7, color: '#fff', weight: 2, fillColor: '#35d07f', fillOpacity: 1 }).bindTooltip('Start ' + hm(first.t)).addTo(mapLayer);
    if (last) L.circleMarker(last.p, { radius: 7, color: '#14141c', weight: 2, fillColor: '#fff', fillOpacity: 1 }).bindTooltip('End ' + hm(last.t)).addTo(mapLayer);
    for (const st of day.stops) {
      const m = L.circleMarker([st.lat, st.lng], { radius: 8, color: '#fff', weight: 2, fillColor: STOP_COLOR, fillOpacity: 0.95 })
        .bindPopup(() => stopPopup(st)).addTo(mapLayer);
      stopMarkers.push(m);
      bounds.push([st.lat, st.lng]);
    }
    if (bounds.length) map.fitBounds(bounds, { padding: [50, 50], maxZoom: 17 });
    else $('mapNote').hidden = false;
  }

  function renderDayPane() {
    const day = byDate.get(selected);
    const idx = days.findIndex(d => d.date === selected);
    $('prevDay').disabled = idx <= 0;
    $('nextDay').disabled = idx < 0 || idx >= days.length - 1;
    $('dayTitle').textContent = day ? prettyDate(day.date) : '–';
    const stats = $('dayStats');
    stats.replaceChildren();
    if (day) {
      const moving = day.segments.filter(s => isVisible(s.mode)).reduce((s, x) => s + (x.end - x.start), 0);
      const stopsTxt = day.stops.length + (day.stops.length === 1 ? ' stop' : ' stops');
      stats.append(
        el('div', { className: 'dist' }, el('b', { textContent: kmv(distKm(day)) }), el('span', { textContent: 'km' })),
        el('div', { className: 'subtext', textContent: (moving ? dur(moving) : '–') + ' moving · ' + stopsTxt })
      );
    }
    drawMap();
    renderStops();
  }

  function stepDay(dir) {
    const idx = days.findIndex(d => d.date === selected) + dir;
    if (idx >= 0 && idx < days.length) select(days[idx].date);
  }

  /* ---------- orchestration ---------- */
  function select(date) {
    selected = date;
    if (view === 'walks') { renderCal(); renderDays(); renderDayPane(); }
    else renderDaily();
  }

  function renderAll() {
    const has = days.length > 0;
    $('empty').hidden = has;
    $('viewWalks').hidden = !has || view !== 'walks';
    $('viewDash').hidden = !has || view !== 'dash';
    byDate = new Map(days.map(d => [d.date, d]));
    if (!byDate.has(selected)) selected = has ? days[days.length - 1].date : null;
    if (!has) { if (mapLayer) mapLayer.clearLayers(); return; }
    if (view === 'walks') {
      ensureMap();
      map.invalidateSize();
      renderCal(); renderDays(); renderDayPane();
    } else {
      renderCharts();
    }
  }

  function setView(v) {
    view = v;
    document.querySelectorAll('#tabs button').forEach(b => {
      if (b.dataset.v === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    if (location.hash !== '#' + v) history.replaceState(null, '', '#' + v);
    hideTip();
    renderAll();
  }

  /* ---------- status toast ---------- */
  let toastTimer = 0;
  function say(text, err) {
    const m = $('msg');
    m.textContent = text; m.className = err ? 'err' : '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { m.textContent = ''; m.className = ''; }, err ? 14000 : 6000);
  }

  /* ---------- backup + import ---------- */
  // Older backups were written as "walkabout-backup"; both are accepted.
  const BACKUP_MARKS = ['{"app":"footloose-backup"', '{"app":"walkabout-backup"'];

  function downloadBackup() {
    if (!days.length) { say('Nothing to back up yet.', true); return; }
    const payload = {
      app: 'footloose-backup', version: 1, saved: new Date().toISOString(),
      days, notes: [...notes].map(([k, name]) => ({ k, name })),
    };
    // "app" is the first key, so restore can recognise the file from its first characters.
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload)], { type: 'application/json' }));
    const a = el('a', { href: url, download: 'footloose-backup-' + Walk.dayKey(Date.now()) + '.json' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    say(`Backup saved: ${days.length} day${days.length === 1 ? '' : 's'}, ${notes.size} note${notes.size === 1 ? '' : 's'}.`);
  }

  async function restoreBackup(text, touched) {
    const b = JSON.parse(text);
    if (!Array.isArray(b.days)) throw new Error('This backup file looks damaged.');
    const ns = Array.isArray(b.notes) ? b.notes : [];
    await tx('days', 'readwrite', s => { b.days.forEach(d => s.put(d)); });
    await tx('notes', 'readwrite', s => { ns.forEach(n => s.put(n)); });
    ns.forEach(n => notes.set(n.k, n.name));
    b.days.forEach(d => touched.add(d.date));
  }

  async function importFiles(files) {
    let nFiles = 0;
    const touched = new Set();
    for (const f of files) {
      try {
        say('Reading ' + f.name + '…');
        const text = await f.text();
        if (BACKUP_MARKS.some(m => text.startsWith(m))) await restoreBackup(text, touched);
        else {
          const parsed = Walk.parseFile(text, f.name);
          // merge into any day already stored; replacing would wipe an earlier file for the same day
          await tx('days', 'readwrite', s => {
            parsed.forEach(d => { const g = s.get(d.date); g.onsuccess = () => s.put(Walk.mergeDay(g.result, d)); });
          });
          parsed.forEach(d => touched.add(d.date));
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
    const added = touched.size;
    say(added ? `Imported ${added} day${added === 1 ? '' : 's'} from ${nFiles} file${nFiles === 1 ? '' : 's'}.` : 'No walks or stops found in that file.');
  }

  /* ---------- wiring ---------- */
  async function init() {
    db = await openDb();
    days = await tx('days', 'readonly', s => s.getAll());
    days.sort((a, b) => (a.date < b.date ? -1 : 1));
    (await tx('notes', 'readonly', s => s.getAll())).forEach(n => notes.set(n.k, n.name));

    $('file').onchange = e => { importFiles([...e.target.files]); e.target.value = ''; };

    // drop files anywhere on the page
    const drop = $('drop');
    let dragDepth = 0;
    const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    addEventListener('dragenter', e => { if (hasFiles(e)) { e.preventDefault(); dragDepth++; drop.classList.add('over'); } });
    addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
    addEventListener('dragleave', e => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; drop.classList.remove('over'); } });
    addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth = 0; drop.classList.remove('over'); importFiles([...e.dataTransfer.files]); });

    $('foot').onchange = e => { footOnly = e.target.checked; renderAll(); };
    $('tabs').onclick = e => { const b = e.target.closest('button[data-v]'); if (b) setView(b.dataset.v); };
    addEventListener('hashchange', () => { const v = location.hash === '#dash' ? 'dash' : 'walks'; if (v !== view) setView(v); });

    $('range').onclick = e => {
      const b = e.target.closest('button[data-r]');
      if (!b) return;
      rangeDays = +b.dataset.r;
      [...$('range').children].forEach(c => c.classList.toggle('on', c === b));
      renderCharts();
    };
    $('tblToggle').onclick = e => {
      tableView = !tableView;
      e.currentTarget.setAttribute('aria-pressed', tableView);
      e.currentTarget.textContent = tableView ? 'Chart' : 'Table';
      renderDaily();
    };

    const more = $('more');
    $('backup').onclick = () => { more.open = false; downloadBackup(); };
    $('clear').onclick = async () => {
      more.open = false;
      if (!confirm('Delete all imported walks and notes from this browser?\n\nDownload a backup first if you want to keep them.')) return;
      await tx('days', 'readwrite', s => s.clear());
      await tx('notes', 'readwrite', s => s.clear());
      days = []; notes = new Map(); selected = null;
      renderAll(); say('Cleared.');
    };
    addEventListener('pointerdown', e => { if (more.open && !more.contains(e.target)) more.open = false; });

    $('prevDay').onclick = () => stepDay(-1);
    $('nextDay').onclick = () => stepDay(1);
    addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (more.open) more.open = false;
        else if (map) map.closePopup();
        return;
      }
      if (view !== 'walks' || !days.length) return;
      const t = e.target;
      if (t.closest && t.closest('input, textarea, select, summary, .leaflet-container')) return;
      if (e.key === 'ArrowLeft') stepDay(-1);
      if (e.key === 'ArrowRight') stepDay(1);
    });

    // keep charts and the map matched to the available space
    const sizes = new WeakMap();
    let raf = 0;
    const ro = new ResizeObserver(entries => {
      let changed = false;
      for (const en of entries) {
        const w = Math.round(en.contentRect.width), h = Math.round(en.contentRect.height), p = sizes.get(en.target);
        if (!p || p.w !== w || p.h !== h) { sizes.set(en.target, { w, h }); changed = true; }
      }
      if (!changed || !days.length) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (view === 'dash') renderCharts();
        else { renderCal(); if (map) map.invalidateSize(); }
      });
    });
    ro.observe($('viewDash')); ro.observe($('rail')); ro.observe($('mapWrap'));

    view = location.hash === '#dash' ? 'dash' : 'walks';
    setView(view);
  }

  init().catch(e => say('Could not start: ' + e.message, true));
})();
