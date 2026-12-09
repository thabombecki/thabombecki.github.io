/* Walkabout core: parsing + distance/stop logic. No DOM, so it can be tested in node. */
(function (root) {
  'use strict';

  const R = 6371000;
  const rad = d => (d * Math.PI) / 180;

  function hav(lat1, lng1, lat2, lng2) {
    const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  const D = (a, b) => hav(a.lat, a.lng, b.lat, b.lng);

  // Tunables. These are what make raw GPS distance agree with Google's.
  const DEFAULTS = {
    maxAcc: 30,            // m   drop fixes reporting worse accuracy than this
    maxSpeed: 15,          // m/s drop fixes implying an impossible jump
    gapMs: 10 * 60e3,      // a silence longer than this splits the track
    stopRadius: 40,        // m   staying within this radius...
    stopMs: 5 * 60e3,      // ...for this long = a stop
    smoothHalf: 2,         // moving-average half-window, in fixes (0 = off)
    minStep: 10,           // m   ignore movement smaller than this (GPS jitter)
    minSegment: 30,        // m   discard trivially short segments
    vehicleSpeed: 5,       // m/s average above this = not walking
  };

  /* ---------- raw GPS points -> segments + stops ---------- */

  function processPoints(raw, opts) {
    const o = Object.assign({}, DEFAULTS, opts);
    const pts = raw
      .filter(p => isFinite(p.lat) && isFinite(p.lng) && isFinite(p.t))
      .sort((a, b) => a.t - b.t);

    // 1. clean: bad accuracy, duplicates, teleporting fixes
    const clean = [];
    for (const p of pts) {
      if (p.acc != null && p.acc > o.maxAcc) continue;
      const last = clean[clean.length - 1];
      if (last) {
        const dt = (p.t - last.t) / 1000;
        if (dt <= 0) continue;
        if (p.t - last.t < o.gapMs && D(last, p) / dt > o.maxSpeed) continue;
      }
      clean.push(p);
    }

    // 2. split into runs wherever recording went quiet
    const runs = [];
    let run = [];
    for (const p of clean) {
      if (run.length && p.t - run[run.length - 1].t > o.gapMs) { runs.push(run); run = []; }
      run.push(p);
    }
    if (run.length) runs.push(run);

    // 3. find stops, measure the moving bits between them
    const segments = [], stops = [];
    for (const r of runs) {
      let cur = [], i = 0;
      const n = r.length;
      const flush = () => { const s = makeSegment(cur, o); if (s) segments.push(s); cur = []; };
      while (i < n) {
        let j = i;
        while (j + 1 < n && D(r[i], r[j + 1]) < o.stopRadius) j++;
        if (r[j].t - r[i].t >= o.stopMs) {
          cur.push(r[i]); flush();
          stops.push(makeStop(r.slice(i, j + 1)));
          cur = [r[j]]; i = j + 1;
        } else { cur.push(r[i]); i++; }
      }
      flush();
    }
    return { segments, stops };
  }

  // Moving average over +/- `half` neighbours; endpoints stay put. Cuts GPS jitter,
  // which otherwise inflates distance (zig-zag between noisy fixes).
  function smooth(pts, half) {
    if (half < 1 || pts.length < 3) return pts;
    return pts.map((p, k) => {
      if (k === 0 || k === pts.length - 1) return p;
      const a = Math.max(0, k - half), b = Math.min(pts.length - 1, k + half);
      let lat = 0, lng = 0;
      for (let q = a; q <= b; q++) { lat += pts[q].lat; lng += pts[q].lng; }
      const n = b - a + 1;
      return { lat: lat / n, lng: lng / n, t: p.t };
    });
  }

  function makeSegment(raw, o) {
    if (raw.length < 2) return null;
    const pts = smooth(raw, o.smoothHalf);
    const kept = [pts[0]];
    let d = 0;
    for (let k = 1; k < pts.length; k++) {
      const last = kept[kept.length - 1];
      const dd = D(last, pts[k]);
      if (dd >= o.minStep || (k === pts.length - 1 && dd > 0)) { d += dd; kept.push(pts[k]); }
    }
    if (d < o.minSegment) return null;
    const first = pts[0], end = pts[pts.length - 1];
    const dur = (end.t - first.t) / 1000;
    const speed = dur > 0 ? d / dur : 0;
    return {
      mode: speed >= o.vehicleSpeed ? 'vehicle' : 'walking',
      start: first.t, end: end.t, distance: d,
      pts: kept.map(p => [p.lat, p.lng]),
    };
  }

  function makeStop(pts) {
    const lat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
    const lng = pts.reduce((s, p) => s + p.lng, 0) / pts.length;
    return { lat, lng, start: pts[0].t, end: pts[pts.length - 1].t, name: '' };
  }

  /* ---------- GPX ---------- */

  function parseGpx(text) {
    const pts = [];
    const re = /<trkpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/trkpt>)/g;
    let m;
    while ((m = re.exec(text))) {
      const lat = parseFloat((/\blat\s*=\s*["']([^"']+)["']/.exec(m[1]) || [])[1]);
      const lng = parseFloat((/\blon\s*=\s*["']([^"']+)["']/.exec(m[1]) || [])[1]);
      const tm = /<time>\s*([^<\s]+)\s*<\/time>/.exec(m[2] || '');
      pts.push({ lat, lng, t: tm ? Date.parse(tm[1]) : NaN, acc: null });
    }
    return pts;
  }

  /* ---------- Google Maps Timeline (Android on-device export) ---------- */

  function toLL(x) {
    if (!x) return null;
    if (typeof x === 'object') {
      if (x.latLng) return toLL(x.latLng);
      if (x.latitudeE7 != null) return [x.latitudeE7 / 1e7, x.longitudeE7 / 1e7];
      if (x.lat != null) return [x.lat, x.lng];
      return null;
    }
    const parts = String(x).replace(/^geo:/, '').replace(/°/g, '').split(',');
    const lat = parseFloat(parts[0]), lng = parseFloat(parts[1]);
    return isFinite(lat) && isFinite(lng) ? [lat, lng] : null;
  }

  function normMode(type) {
    const s = String(type || '').toLowerCase().replace(/_/g, ' ');
    if (s === 'walking' || s === 'on foot' || s === 'hiking') return 'walking';
    if (s === 'running') return 'running';
    if (s === 'cycling' || s === 'biking' || s === 'on bicycle') return 'cycling';
    if (/vehicle|bus|car|driving|motorcycl|train|subway|tram|ferry|flying|boat/.test(s)) return 'vehicle';
    return 'other';
  }
  const isFoot = mode => mode === 'walking' || mode === 'running';

  function pathLen(pts) {
    let d = 0;
    for (let i = 1; i < pts.length; i++) d += hav(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    return d;
  }

  function parseTimeline(json, opts) {
    const o = Object.assign({}, DEFAULTS, opts);
    const recs = Array.isArray(json) ? json : json && json.semanticSegments;
    if (!recs) throw new Error('This JSON is not a recognised Timeline export.');

    const paths = [], acts = [], stops = [];
    for (const r of recs) {
      const t0 = Date.parse(r.startTime), t1 = Date.parse(r.endTime);
      if (Array.isArray(r.timelinePath)) {
        for (const p of r.timelinePath) {
          const ll = toLL(p.point);
          const t = p.time ? Date.parse(p.time) : t0 + (+p.durationMinutesOffsetFromStartTime || 0) * 60000;
          if (ll && isFinite(t)) paths.push({ t, lat: ll[0], lng: ll[1] });
        }
      }
      if (r.visit) {
        const tc = r.visit.topCandidate || {};
        const ll = toLL(tc.placeLocation);
        if (ll && t1 - t0 >= o.stopMs) {
          const sem = String(tc.semanticType || '');
          stops.push({
            lat: ll[0], lng: ll[1], start: t0, end: t1,
            name: /^(HOME|WORK)$/i.test(sem) ? sem[0] + sem.slice(1).toLowerCase() : '',
          });
        }
      }
      if (r.activity && isFinite(t0) && isFinite(t1)) acts.push({ r, t0, t1 });
    }
    paths.sort((a, b) => a.t - b.t);

    const lowerBound = t => {
      let lo = 0, hi = paths.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (paths[mid].t < t) lo = mid + 1; else hi = mid; }
      return lo;
    };

    const segments = [];
    for (const { r, t0, t1 } of acts) {
      const a = r.activity;
      const pts = [];
      for (let k = lowerBound(t0); k < paths.length && paths[k].t <= t1; k++) pts.push([paths[k].lat, paths[k].lng]);
      if (pts.length < 2) {
        const s = toLL(a.start), e = toLL(a.end);
        pts.length = 0;
        if (s) pts.push(s);
        if (e) pts.push(e);
      }
      let d = parseFloat(a.distanceMeters);
      if (!isFinite(d)) d = pathLen(pts);
      segments.push({ mode: normMode((a.topCandidate || {}).type), start: t0, end: t1, distance: d, pts });
    }
    return { segments, stops };
  }

  /* ---------- grouping + stats ---------- */

  function dayKey(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function groupByDay(segments, stops, source) {
    const days = new Map();
    const get = k => { if (!days.has(k)) days.set(k, { date: k, segments: [], stops: [], source }); return days.get(k); };
    for (const s of segments) get(dayKey(s.start)).segments.push(s);
    for (const s of stops) get(dayKey(s.start)).stops.push(s);
    const out = [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
    for (const d of out) {
      d.segments.sort((a, b) => a.start - b.start);
      d.stops.sort((a, b) => a.start - b.start);
    }
    return out;
  }

  // Merge an imported day into the one already stored. Anything already stored that
  // overlaps in time with something in the new file is replaced by the new file's version
  // (re-importing a file, or a file that grew during the day, never double counts).
  // Anything that does not overlap is kept, so two files for one day both survive.
  function mergeDay(old, inc) {
    if (!old) return inc;
    const fresh = [...inc.segments, ...inc.stops];
    const clash = x => fresh.some(f => x.start < f.end && f.start < x.end);
    const segments = old.segments.filter(x => !clash(x)).concat(inc.segments).sort((a, b) => a.start - b.start);
    const stops = old.stops.filter(x => !clash(x)).concat(inc.stops).sort((a, b) => a.start - b.start);
    return { date: inc.date, segments, stops, source: inc.source };
  }

  function dayDistance(day, footOnly) {
    return day.segments.reduce((s, x) => s + (!footOnly || isFoot(x.mode) ? x.distance : 0), 0);
  }

  function parseFile(text, name) {
    let r, source;
    if (/\.gpx$/i.test(name || '') || text.trimStart().startsWith('<')) {
      source = 'gpx';
      r = processPoints(parseGpx(text));
    } else {
      const json = JSON.parse(text);
      if (json && json.timelineObjects) {
        throw new Error('This is the old Takeout "Semantic Location History" format. Use the on-device export from the phone (Settings > Location > Timeline > Export).');
      }
      source = 'timeline';
      r = parseTimeline(json);
    }
    return groupByDay(r.segments, r.stops, source);
  }

  const api = { DEFAULTS, hav, processPoints, parseGpx, parseTimeline, parseFile, groupByDay, mergeDay, dayKey, dayDistance, isFoot, normMode };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Walk = api;
})(typeof self !== 'undefined' ? self : this);
