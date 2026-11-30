# Carte Sucrée – Routes API backend

This tiny project has one job: call Google Maps Platform's Routes API on
behalf of the Carte Sucrée frontend, so the Google API key never appears in
the browser.

**Read the "Cost and safety" section below before deploying.** This app
calls a paid Google API. Several safeguards are built in on the frontend,
but none of them are a substitute for setting a real budget alert in
Google Cloud.

## Deploy to Vercel

1. Create a new (empty) GitHub repository, e.g. `carte-sucree-backend`.
2. Upload these files (`api/route.js`, `package.json`) to it, keeping the
   `api/route.js` path exactly as-is — Vercel automatically turns any file
   under `/api` into a serverless function.
3. Go to https://vercel.com, sign in with GitHub, click "Add New… → Project",
   and import the repository you just created.
4. Before or after the first deploy, open **Project Settings →
   Environment Variables** and add:
   - Key: `GOOGLE_MAPS_API_KEY`
   - Value: your Google Maps Platform API key
   Redeploy if you add this after the first deploy, so it takes effect.
5. Vercel gives you a URL like `https://carte-sucree-backend.vercel.app`.
   Your endpoint is `https://carte-sucree-backend.vercel.app/api/route`.
6. Put that URL into `TRANSIT_BACKEND_URL` near the top of Carte Sucrée's
   `index.html`. Until you do, the frontend will show "経路検索サービスが
   設定されていません" instead of calling anything.
7. Optional: once you know your GitHub Pages address, add a second
   environment variable `ALLOWED_ORIGIN` = `https://<your-name>.github.io`
   (no trailing slash; several can be separated by commas) and redeploy.
   Calls coming from any other web page are then refused **before** Google
   is contacted. Leave it unset to allow any origin. Note this cannot stop
   someone calling the URL from a script that fakes the Origin header —
   the Google Cloud quota below is the real hard limit.

Whenever `api/route.js` changes, upload the new file to the GitHub
repository; Vercel redeploys automatically.

## Google Cloud setup

1. In Google Cloud Console, open the project tied to your API key.
2. APIs & Services → Library → search "Routes API" → Enable.
3. Attach a billing account (required even for free-tier usage).
4. Credentials → edit your API key → **API restrictions** → restrict it to
   "Routes API" only. This limits what a leaked key could be used for.
   (Application restrictions such as HTTP referrer don't apply here, since
   the key is only ever called server-to-server from Vercel, not from a
   browser.)
5. *(Optional — not used for this app by the owner's choice.)* A Routes API
   quota (APIs & Services → Routes API → Quotas & System Limits) would be a
   limit enforced by Google itself. For one person's use the app's own daily
   cap (150/day ≈ 4,650/month at most) already stays under half of the
   10,000/month free tier, so it was left unset.
6. **Set a budget alert**: Billing → Budgets & alerts → Create budget.
   Even a ¥100–¥500/month budget with email alerts at 50%/90%/100% gives you
   an early warning. Note that a budget alert only notifies — it does not
   stop usage.

## Cost and safety

### Why this needs care

Google Maps Platform's Routes API is a **paid API**. As of the March 2025
pricing change, there is no longer a blanket $200/month credit — instead,
each API has its own monthly free-usage cap (Routes API's "Compute Routes
Essentials" tier currently includes 10,000 free requests/month), and usage
beyond that is billed per request. For personal, occasional use, staying
inside the free tier is realistic, but it is not automatic — it depends on
how often the app is actually opened and how well the safeguards below are
working.

### Requests per single "近くのお店" refresh

- The frontend asks about **every store shown in the 「近くのお店」 list**:
  the selected prefectures (only the current prefecture by default) after
  the other filters. With the registered data that is e.g. 26 for Aichi,
  44 for Aichi + Gifu + Shizuoka.
- Each listed store is **one request to this Vercel backend**, and each
  backend request makes **exactly 1 call to Google's Routes API** (TRANSIT).
  There is **no automatic fallback call** (e.g. for walking directions).
- Adding a prefecture or changing a filter only asks about stores that newly
  appear in the list and have no fresh result yet.

### How caching reduces this further

- Results are cached in the browser (`realTransitCache`) for **7 minutes**
  (`TRANSIT_CACHE_TTL_MS`). Switching filters or modes within that window
  reuses the cached result. After 7 minutes a result is shown as stale and
  is asked again **only** when you press 「近くのお店」 (or enter a location) —
  never because of a mode switch or a filter change.
- Answers are also kept in `localStorage` (`carte_sucree_transit_cache_v1`),
  so reopening the page (e.g. from the iOS shortcut) within 7 minutes at the
  same spot asks nothing new.
- A **new geolocation fix does not automatically clear the cache** unless
  you've moved more than **300m** (`POSITION_CHANGE_THRESHOLD_KM`) from
  where the cache was last built. Small GPS jitter, or just reopening the
  page in the same spot, will not trigger new billable requests.
- A request that fails (`error` status) is **never retried automatically**.
  It only gets another chance once the cache is cleared by a genuine
  location change, or the 7-minute TTL expires.
- There is no polling or auto-refresh of route searches anywhere in the
  app — requests only happen in response to you opening the app, pressing
  the location button, or a filter change that adds stores to the list. The app does
  refresh the displayed arrival times and opening badges once a minute,
  but that is a local recalculation with **no network requests**. A result
  older than 7 minutes is shown as "Googleの結果が古くなりました" until you
  press 「近くのお店」.
- A request that gets no answer within 15 seconds is given up and treated
  as an error (no retry). An answer that arrives after you have moved
  (cache cleared) is discarded rather than shown for the new position.

### Daily request cap (client-side only)

- The frontend counts, in `localStorage`, how many requests **Google actually
  answered** today (`DAILY_API_LIMIT = 150` in `index.html`). Failures —
  backend not set up, network error, timeout, error reply — are not counted.
- Requests still in flight hold a place under the cap, so a list of 44
  stores can never push the day's total past 150.
- Once the cap is reached the app stops calling the backend for the rest of
  the day and shows the straight-line estimate instead.
- Nothing about usage is shown normally. The app also keeps a monthly count
  (`MONTHLY_FREE_LIMIT = 10000`, months in US Pacific time like Google's free
  tier). Only after it passes 80% (8,000) does a short note appear under
  「近くのお店」; × closes it, and it comes back only if the month reaches
  10,000.
- Worst case for one device used to the cap every day: 150 × 31 ≈ 4,650
  requests/month, under half of the 10,000/month free tier. The cap is per
  browser (it can be cleared, and does not cover other people's devices).

### Billing tier of each request

Each request uses travelMode TRANSIT with none of the Pro / Enterprise
features (traffic-aware routing, 11+ waypoints, waypoint optimisation,
location modifiers, tolls, two-wheeler or large-vehicle routing), so it is
billed as **Compute Routes Essentials**. The response fields requested
(duration, transit fare, step travel mode / duration / transit details) are
not among the SKU triggers.

### When Google can't answer

If the backend is not set up, a request fails, the daily cap is reached, or
a store is not in the list, public transit falls back to the same local
straight-line estimate as the first version of the app (16 km/h average),
shown with 「約」 (e.g. 「約25分 / 15:43着」). This is calculated on the phone
and never makes a request. The detail sheet says why the estimate is shown.
"No transit route right now" (Google answered, but nothing runs) is shown as
a message, not as an estimate.

## Testing the endpoint directly

```bash
curl -X POST https://carte-sucree-backend.vercel.app/api/route \
  -H 'Content-Type: application/json' \
  -d '{"origin":{"lat":35.1815,"lng":136.9066},"destination":{"lat":35.1237,"lng":136.8832}}'
```

A working response looks like:

```json
{"available":true,"durationSeconds":1500,"arrivalTime":"2026-11-27T08:37:00.000Z",
 "fare":{"currencyCode":"JPY","amount":240},
 "departureTime":"2026-11-27T08:12:00.000Z","leaveBy":"2026-11-27T08:07:00.000Z",
 "departureStop":"栄","lines":["東山線","名城線"],"transfers":1}
```

`arrivalTime` is taken from the timetable (last train/bus arrival plus the
walk after it). `departureTime` / `leaveBy` / `departureStop` / `lines` /
`transfers` are optional; the frontend works with or without them. When
walking is faster than any train or bus, the answer has `"walkOnly":true`.

or, when no transit is currently running:

```json
{"available":false}
```
