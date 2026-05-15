// ============================================================
//  Rate-per-Mile Automation — ApiClient.gs
//  Zoho Bigin OAuth, API helpers, Google Maps Distance Matrix
//  All credentials stored in Script Properties (never in code)
// ============================================================

/** Bigin API base — Canadian data center */
const ACCOUNTS = 'https://accounts.zohocloud.ca';
const API_BASE  = 'https://www.zohoapis.ca/bigin/v1';

// ─── ZOHO OAUTH ─────────────────────────────────────────────

/**
 * Get a valid Zoho access token.
 * Cached in CacheService for ~58 minutes to avoid redundant OAuth calls.
 *
 * Script Properties required:
 *   Z_REFRESH_TOKEN, Z_CLIENT_ID, Z_CLIENT_SECRET
 */
function getAccessToken_() {
  const cache  = CacheService.getScriptCache();
  const cached = cache.get('Z_ACCESS');
  if (cached) return cached;

  const p    = PropertiesService.getScriptProperties();
  const resp = UrlFetchApp.fetch(`${ACCOUNTS}/oauth/v2/token`, {
    method:  'post',
    payload: {
      grant_type:    'refresh_token',
      refresh_token: p.getProperty('Z_REFRESH_TOKEN'),
      client_id:     p.getProperty('Z_CLIENT_ID'),
      client_secret: p.getProperty('Z_CLIENT_SECRET'),
    },
    muteHttpExceptions: true,
  });

  const txt = resp.getContentText();
  let j;
  try   { j = JSON.parse(txt); }
  catch (e) { throw new Error(`OAuth JSON parse failed: ${txt}`); }
  if (!j.access_token) throw new Error(`OAuth failed: ${txt}`);

  cache.put('Z_ACCESS', j.access_token, 3480); // cache for 58 min
  return j.access_token;
}

// ─── HTTP CLIENT WITH RETRY/BACKOFF ─────────────────────────

/**
 * Fetch wrapper with automatic retry and exponential backoff.
 * Handles Zoho rate limiting (429) gracefully.
 */
function zohoRequest_(url, params, retries = 3) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, params));
      const code = resp.getResponseCode();
      const body = resp.getContentText();

      if (code < 400) return resp;

      // Rate limited — back off exponentially (0.5s, 2s, 4.5s...)
      if (code === 429 || (code === 403 && /too many requests/i.test(body))) {
        Utilities.sleep(500 * (i + 1) * (i + 1));
        lastErr = `rate limited ${code}: ${body.slice(0, 200)}`;
        continue;
      }

      throw new Error(`HTTP ${code}: ${body.slice(0, 400)}`);
    } catch (e) {
      lastErr = String(e);
      Utilities.sleep(300 * (i + 1));
    }
  }
  throw new Error(`zohoRequest_ failed after ${retries} retries: ${lastErr}`);
}

// ─── BIGIN DEAL CRUD ────────────────────────────────────────

/** Fetch a single deal by ID */
function getDeal_(id, token) {
  const url  = `${API_BASE}/Deals/${id}`;
  const resp = zohoRequest_(url, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
  const j    = JSON.parse(resp.getContentText());
  if (!j.data || !j.data[0]) throw new Error('Deal not found: ' + id);
  return j.data[0];
}

/**
 * PATCH a deal with updated fields.
 * Only sends non-undefined values.
 */
function updateDeal_(id, patch, token) {
  Object.keys(patch).forEach(k => patch[k] === undefined && delete patch[k]);

  const resp = zohoRequest_(`${API_BASE}/Deals`, {
    method:      'patch',
    contentType: 'application/json',
    headers:     { Authorization: `Zoho-oauthtoken ${token}` },
    payload:     JSON.stringify({ data: [Object.assign({ id }, patch)] }),
  });

  const j  = JSON.parse(resp.getContentText());
  const st = j?.data?.[0]?.status;
  if (st !== 'success') throw new Error('PATCH failed: ' + resp.getContentText());
  return true;
}

// ─── GOOGLE MAPS DISTANCE MATRIX ────────────────────────────

/**
 * Calculate driving distance in miles between two cities.
 * Ferries excluded (avoid=ferries) for accurate road distance.
 *
 * Script Properties required: GOOGLE_MAPS_KEY
 *
 * Returns: { ok: true, miles: 432.5 }
 *      or: { ok: false, reason: 'ZERO_RESULTS' }
 */
function computeMiles_(pickup, delivery) {
  const key = PropertiesService.getScriptProperties().getProperty('GOOGLE_MAPS_KEY');
  const url  = `https://maps.googleapis.com/maps/api/distancematrix/json` +
               `?units=imperial&mode=driving&avoid=ferries` +
               `&origins=${encodeURIComponent(pickup)}` +
               `&destinations=${encodeURIComponent(delivery)}` +
               `&key=${key}`;

  const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const j    = JSON.parse(resp.getContentText());
  const el   = j?.rows?.[0]?.elements?.[0];

  if (!el || el.status !== 'OK') {
    return { ok: false, reason: el?.status || 'NO_ROUTE' };
  }

  const miles = +(el.distance.value / 1609.344).toFixed(2); // meters → miles
  return { ok: true, miles };
}

// ─── CORE PROCESSING LOGIC ──────────────────────────────────

/**
 * Process a single deal:
 * 1. Fetch deal from Bigin
 * 2. Skip if not FTL or missing addresses
 * 3. Calculate driving distance via Google Maps
 * 4. Calculate rate-per-mile = Amount / miles
 * 5. PATCH Distance_Miles and Rate_per_mile back to Bigin
 */
function processDeal_(dealId, token) {
  const d = getDeal_(dealId, token);

  if (String(d.Load_Type || '').trim().toUpperCase() !== 'FTL') {
    return { skipped: true, reason: 'NOT_FTL', id: dealId };
  }

  const pickup   = String(d.Pickup_City   || '').trim();
  const delivery = String(d.Delivery_City || '').trim();
  const amount   = Number(d.Amount || 0);

  if (!pickup || !delivery) {
    return { ok: false, reason: 'ADDR_MISSING', id: dealId };
  }

  const geo = computeMiles_(pickup, delivery);
  if (!geo.ok) return { ok: false, reason: geo.reason, id: dealId };

  const miles = geo.miles;
  const rpm   = (amount > 0 && miles > 0) ? +(amount / miles).toFixed(2) : null;

  const patch = { Distance_Miles: miles };
  if (rpm !== null) patch.Rate_per_mile = String(rpm);

  updateDeal_(dealId, patch, token);
  return { ok: true, id: dealId, miles, rpm };
}

// ─── MANUAL TEST ────────────────────────────────────────────

/** Run manually in Apps Script editor to test a specific deal */
function testDealById() {
  const DEAL_ID = 'YOUR_DEAL_ID_HERE'; // replace before running
  const token   = getAccessToken_();
  const res     = processDeal_(DEAL_ID, token);
  Logger.log('Result: %s', JSON.stringify(res));
}
