// Vercel Serverless Function
// POST /api/route
// body: { origin: {lat, lng}, destination: {lat, lng} }
//
// Calls Google Maps Platform Routes API (current v2, computeRoutes) with
// travelMode TRANSIT and departureTime = now, so results reflect real,
// currently-running trains/buses rather than a generic daytime schedule.
// If no transit route is currently available (e.g. late at night), this
// returns { available: false } — it deliberately does NOT make a second
// API call for a walking fallback. This app is for comparing options
// before deciding where to go, not for turn-by-turn navigation; once a
// choice is made, the frontend hands off to Apple Maps for that. So one
// store lookup == at most one Google Routes API call.
//
// Billing: this request uses no Pro / Enterprise features (no traffic-aware
// routing, no waypoints, no tolls, no location modifiers), so it is billed
// as "Compute Routes Essentials". The response fields requested below do not
// change that.
//
// The Google Maps API key lives only in the Vercel environment variable
// GOOGLE_MAPS_API_KEY and is never sent to the browser.

const ROUTES_ENDPOINT = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const UPSTREAM_TIMEOUT_MS = 10000;

const FIELD_MASK = [
  'routes.duration',
  'routes.travelAdvisory.transitFare',
  'routes.legs.steps.travelMode',
  'routes.legs.steps.staticDuration',
  'routes.legs.steps.transitDetails'
].join(',');

// Optional: set the Vercel environment variable ALLOWED_ORIGIN to your
// GitHub Pages address (e.g. https://your-name.github.io), or several
// separated by commas, to refuse calls from any other web page before
// Google is contacted. Not set = allow any origin (same as before).
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGIN || '*')
  .split(',')
  .map(function (v) { return v.trim().replace(/\/+$/, ''); })
  .filter(Boolean);
const ALLOW_ANY_ORIGIN = ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.indexOf('*') !== -1;

function originAllowed(origin) {
  if (ALLOW_ANY_ORIGIN) return true;
  return !!origin && ALLOWED_ORIGINS.indexOf(String(origin).replace(/\/+$/, '')) !== -1;
}

function setCors(req, res) {
  if (ALLOW_ANY_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else {
    const origin = req.headers && req.headers.origin;
    if (originAllowed(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function isValidPoint(p) {
  return !!p &&
    typeof p.lat === 'number' && typeof p.lng === 'number' &&
    isFinite(p.lat) && isFinite(p.lng) &&
    Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
}

function parseDurationSeconds(value) {
  const n = parseFloat(String(value || '').replace(/s$/, ''));
  return isFinite(n) ? n : 0;
}

async function callRoutes(apiKey, origin, destination, departureTimeIso) {
  const body = {
    origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lng } } },
    destination: { location: { latLng: { latitude: destination.lat, longitude: destination.lng } } },
    travelMode: 'TRANSIT',
    departureTime: departureTimeIso,
    languageCode: 'ja'
  };

  const resp = await fetch(ROUTES_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': FIELD_MASK
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
  });

  if (!resp.ok) {
    // Log server-side for debugging; don't leak details to the client.
    const text = await resp.text().catch(function () { return ''; });
    console.error('Routes API error', resp.status, text);
    const err = new Error('routes_api_error');
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  if (!data.routes || data.routes.length === 0) return null;
  return data.routes[0];
}

// Turns the Routes API answer into what the app shows. The arrival time is
// taken from the timetable (arrival of the last train/bus + the walk after
// it) when available, because the route's plain duration does not
// necessarily include the wait for the first departure.
function summarizeTransitRoute(route, requestMs) {
  const durationSeconds = Math.round(parseDurationSeconds(route.duration));
  const steps = [];
  (route.legs || []).forEach(function (leg) {
    (leg.steps || []).forEach(function (step) { steps.push(step); });
  });

  const transitIdx = [];
  steps.forEach(function (step, i) {
    if (step.transitDetails && step.transitDetails.stopDetails) transitIdx.push(i);
  });

  const result = {
    available: true,
    durationSeconds: durationSeconds,
    arrivalTime: new Date(requestMs + durationSeconds * 1000).toISOString(),
    fare: null
  };

  const tf = route.travelAdvisory && route.travelAdvisory.transitFare;
  if (tf && tf.currencyCode) {
    result.fare = { currencyCode: tf.currencyCode, amount: Number(tf.units || 0) + (Number(tf.nanos || 0) / 1e9) };
  }

  if (transitIdx.length === 0) {
    // Walking is faster than any train/bus here.
    result.walkOnly = true;
    return result;
  }

  const first = steps[transitIdx[0]].transitDetails;
  const last = steps[transitIdx[transitIdx.length - 1]].transitDetails;

  const lastArrivalMs = Date.parse(last.stopDetails.arrivalTime);
  if (isFinite(lastArrivalMs)) {
    let walkAfter = 0;
    for (let i = transitIdx[transitIdx.length - 1] + 1; i < steps.length; i++) {
      walkAfter += parseDurationSeconds(steps[i].staticDuration);
    }
    const scheduledArrival = lastArrivalMs + walkAfter * 1000;
    if (scheduledArrival >= requestMs) result.arrivalTime = new Date(scheduledArrival).toISOString();
  }

  const firstDepartureMs = Date.parse(first.stopDetails.departureTime);
  if (isFinite(firstDepartureMs)) {
    result.departureTime = new Date(firstDepartureMs).toISOString();
    let walkBefore = 0;
    for (let i = 0; i < transitIdx[0]; i++) walkBefore += parseDurationSeconds(steps[i].staticDuration);
    result.leaveBy = new Date(Math.max(requestMs, firstDepartureMs - walkBefore * 1000)).toISOString();
  }
  if (first.stopDetails.departureStop && first.stopDetails.departureStop.name) {
    result.departureStop = first.stopDetails.departureStop.name;
  }

  result.lines = transitIdx.map(function (i) {
    const line = steps[i].transitDetails.transitLine || {};
    return line.nameShort || line.name || '';
  }).filter(Boolean);
  result.transfers = transitIdx.length - 1;
  return result;
}

module.exports = async function handler(req, res) {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }
  if (!originAllowed(req.headers && req.headers.origin)) {
    res.status(403).json({ error: 'origin_not_allowed' });
    return;
  }

  // A Google API key only ever contains A-Z, a-z, 0-9, "_" and "-". Anything
  // else (a full-width space or an invisible character picked up while
  // copying, quotes, line breaks) would make the request fail before it
  // reaches Google, so it is dropped here.
  const rawKey = String(process.env.GOOGLE_MAPS_API_KEY || '');
  const apiKey = rawKey.replace(/[^A-Za-z0-9_\-]/g, '');
  if (apiKey.length !== rawKey.length) {
    console.warn('GOOGLE_MAPS_API_KEY: removed ' + (rawKey.length - apiKey.length) + ' unexpected character(s)');
  }
  if (!apiKey) {
    res.status(500).json({ error: 'server_misconfigured' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = null; }
  }

  const origin = body && body.origin;
  const destination = body && body.destination;

  // Reject bad input before Google is ever contacted.
  if (!isValidPoint(origin) || !isValidPoint(destination)) {
    res.status(400).json({ error: 'invalid_request' });
    return;
  }

  const requestMs = Date.now();

  try {
    const route = await callRoutes(apiKey, origin, destination, new Date(requestMs).toISOString());

    if (route && route.duration) {
      res.status(200).json(summarizeTransitRoute(route, requestMs));
      return;
    }

    // No transit route currently running (e.g. late night). One store == at
    // most one Routes API call, so no walking fallback is requested.
    res.status(200).json({ available: false });
  } catch (err) {
    // Say what went wrong, but never write the key into the logs.
    const detail = err ? [err.status, err.name, err.message, err.cause && (err.cause.code || err.cause.message)]
      .filter(function (v) { return v !== undefined && v !== null && v !== ''; })
      .map(function (v) { return String(v).split(apiKey).join('[key]').replace(/AIza[0-9A-Za-z_\-]{8,}/g, '[key]'); })
      .join(' | ') : 'unknown';
    console.error('route handler error', detail);
    res.status(502).json({ error: 'upstream_failed' });
  }
};

// Exposed for local testing only.
module.exports.summarizeTransitRoute = summarizeTransitRoute;
