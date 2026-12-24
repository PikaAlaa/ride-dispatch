// Rider client. Talks only to /api (nginx forwards that to the dispatch server).
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const RADIUS_KM = 5;
  let places = [];
  let trip = null;

  async function api(path, options) {
    const res = await fetch('/api' + path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Request failed (' + res.status + ')');
    return body;
  }

  const say = (text) => { $('msg').textContent = text || ''; };
  const show = (id, on) => $(id).classList.toggle('hidden', !on);
  const point = (sel) => {
    const p = places[Number($(sel).value)];
    return { lng: p.lng, lat: p.lat };
  };

  async function loadPlaces() {
    places = (await api('/search?q=')).results;
    for (const sel of ['pickup', 'dropoff']) {
      places.forEach((p, i) => {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = p.name;
        $(sel).appendChild(o);
      });
    }
    $('dropoff').value = '2';
  }

  async function refreshDrivers() {
    if (!places.length) return;
    const me = point('pickup');
    try {
      const data = await api('/drivers/nearby?lng=' + me.lng + '&lat=' + me.lat + '&radius_km=' + RADIUS_KM);
      $('d-count').textContent = String(data.count);
      const g = $('drivers');
      g.replaceChildren();
      const list = $('d-list');
      list.replaceChildren();
      const kmPerLng = 111.32 * Math.cos((me.lat * Math.PI) / 180);
      for (const d of data.drivers) {
        const x = 160 + ((d.lng - me.lng) * kmPerLng / RADIUS_KM) * 150;
        const y = 160 - ((d.lat - me.lat) * 110.57 / RADIUS_KM) * 150;
        const c = document.createElementNS(SVG, 'circle');
        c.setAttribute('cx', x.toFixed(1));
        c.setAttribute('cy', y.toFixed(1));
        c.setAttribute('r', '5');
        c.setAttribute('class', 'car');
        g.appendChild(c);
        const li = document.createElement('li');
        const a = document.createElement('span');
        a.textContent = d.id;
        const b = document.createElement('span');
        b.textContent = d.distance_km.toFixed(2) + ' km';
        li.append(a, b);
        list.appendChild(li);
      }
    } catch (e) {
      $('d-count').textContent = '–';
    }
  }

  async function refreshHealth() {
    try {
      const h = await api('/health');
      $('f-status').textContent = h.status;
      $('f-status').className = 'ok';
      $('f-region').textContent = h.region;
      $('f-version').textContent = h.version;
    } catch (e) {
      $('f-status').textContent = 'unavailable';
      $('f-status').className = 'bad';
    }
  }

  async function estimate() {
    say('');
    try {
      const q = await api('/rides/estimate', {
        method: 'POST',
        body: JSON.stringify({ pickup: point('pickup'), dropoff: point('dropoff') }),
      });
      $('q-fare').textContent = q.fare_egp;
      $('q-surge').textContent = q.surge + 'x';
      $('q-km').textContent = q.distance_km;
      $('q-min').textContent = q.duration_min;
      $('q-source').textContent = q.route_source;
      show('quote', true);
    } catch (e) { say(e.message); }
  }

  async function request() {
    say('');
    try {
      trip = await api('/rides/request', {
        method: 'POST',
        body: JSON.stringify({
          rider_id: 'rider-web',
          rider_phone: $('phone').value,
          pickup: point('pickup'),
          dropoff: point('dropoff'),
        }),
      });
      $('t-driver').textContent = trip.driver_id + ' (' + trip.driver_distance_km + ' km away)';
      $('t-dphone').textContent = trip.driver_phone_masked;
      $('t-rphone').textContent = trip.rider_phone_masked;
      $('t-fare').textContent = trip.fare_egp;
      show('trip', true);
      show('receipt', false);
      $('btn-request').disabled = true;
    } catch (e) { say(e.message); }
  }

  async function complete() {
    if (!trip) return;
    say('');
    try {
      await api('/rides/' + trip.id + '/complete', { method: 'POST' });
      show('trip', false);
      show('receipt', true);
      show('r-body', false);
      $('r-status').textContent = 'Trip completed. Payment queued…';
      pollReceipt(trip.id, 0);
      $('btn-request').disabled = false;
    } catch (e) { say(e.message); }
  }

  async function pollReceipt(id, tries) {
    try {
      const r = await api('/rides/' + id + '/receipt');
      $('r-status').textContent = 'Paid · ' + r.receipt_no +
        (r.encryption && r.encryption !== 'none' ? ' · decrypted with ' + r.encryption : '');
      $('r-body').textContent = JSON.stringify(r.body, null, 2);
      show('r-body', true);
    } catch (e) {
      if (tries < 30) setTimeout(() => pollReceipt(id, tries + 1), 1000);
      else $('r-status').textContent = 'Receipt is delayed — the trip is still completed.';
    }
  }

  $('btn-estimate').addEventListener('click', estimate);
  $('btn-request').addEventListener('click', request);
  $('btn-complete').addEventListener('click', complete);
  $('pickup').addEventListener('change', refreshDrivers);

  loadPlaces().then(refreshDrivers).catch((e) => say(e.message));
  refreshHealth();
  setInterval(refreshDrivers, 4000);
  setInterval(refreshHealth, 15000);
})();
