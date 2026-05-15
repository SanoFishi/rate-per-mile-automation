// ============================================================
//  Rate-per-Mile Automation — SyncFTL.gs
//  Scheduled sync: finds recently modified FTL deals with
//  missing Distance_Miles or Rate_per_mile and fills them in
//  automatically via Google Maps Distance Matrix API.
//
//  Trigger: every 5 minutes (time-based)
// ============================================================

/** Processing window and safety settings */
const WINDOW_MINUTES      = 5;           // process deals modified in last 5 min
const SAFETY_BUFFER_MS    = 60 * 1000;   // 60s buffer to avoid missing edge cases
const MAX_UPDATES_PER_RUN = 30;          // max deals updated per run
const SLEEP_BETWEEN_CALLS_MS = 200;      // throttle between Google Maps requests

/**
 * Fetch recent deals from Bigin (paginated, sorted by Modified_Time desc)
 */
function fetchRecentDealsList_(perPage, maxPages, token) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const url = `${API_BASE}/Deals?sort_by=Modified_Time&sort_order=desc&per_page=${perPage}&page=${page}`;
    const resp = zohoRequest_(url, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
    const j    = JSON.parse(resp.getContentText() || '{}');
    const rows = j.data || [];
    all.push.apply(all, rows);
    if (rows.length < perPage) break; // no more pages
  }
  return all;
}

/**
 * Main sync function — hang on a 5-minute trigger.
 *
 * Logic:
 * 1. Load deals modified since last successful run (with safety buffer)
 * 2. Filter to FTL deals with missing Distance_Miles or Rate_per_mile
 * 3. For each: call Google Maps to get driving distance (no ferries)
 * 4. Calculate rate-per-mile = Amount / miles
 * 5. PATCH both values back into the Bigin deal
 * 6. Save checkpoint timestamp for next run
 */
function syncFTLMissingFields() {
  // Prevent parallel runs (e.g. if trigger fires while previous is still running)
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(500)) {
    Logger.log('Skip: another run already in progress');
    return;
  }

  try {
    const props  = PropertiesService.getScriptProperties();
    const nowMs  = Date.now();

    // Resume from last checkpoint or fall back to now - 5 min
    const prevMsRaw    = Number(props.getProperty('LAST_SUCCESS_MS') || 0);
    const defaultStart = nowMs - WINDOW_MINUTES * 60 * 1000;
    const sinceMs      = Math.max(prevMsRaw || 0, defaultStart) - SAFETY_BUFFER_MS;

    const token = getAccessToken_();
    const deals = fetchRecentDealsList_(200, 4, token);
    if (!deals.length) { Logger.log('SYNC deals=0'); return; }

    const isEmpty = v => v === null || v === undefined || v === '' || Number(v) === 0;
    const isFTL   = v => String(v || '').trim().toUpperCase() === 'FTL';

    // Filter: modified after checkpoint + FTL only + missing fields + has addresses
    const fresh = deals.filter(d => {
      const modMs = Date.parse(d.Modified_Time || d.Created_Time || '');
      if (!modMs || modMs < sinceMs) return false;
      const needsUpdate = isEmpty(d.Rate_per_mile) || isEmpty(d.Distance_Miles);
      const hasAddresses = String(d.Pickup_City || '').trim() && String(d.Delivery_City || '').trim();
      return isFTL(d.Load_Type) && needsUpdate && hasAddresses;
    });

    // Sort newest first, cap at MAX_UPDATES_PER_RUN
    fresh.sort((a, b) => Date.parse(b.Modified_Time || 0) - Date.parse(a.Modified_Time || 0));
    const candidates = fresh.slice(0, MAX_UPDATES_PER_RUN);

    Logger.log(`SYNC since=${new Date(sinceMs).toISOString()} candidates=${candidates.length}`);

    let done = 0;
    let newestProcessedMs = prevMsRaw || 0;

    candidates.forEach(d => {
      const thisMs = Date.parse(d.Modified_Time || d.Created_Time || '');
      try {
        const pickup   = String(d.Pickup_City  || '').trim();
        const delivery = String(d.Delivery_City || '').trim();
        const amount   = Number(d.Amount || 0);

        // Get driving distance via Google Maps (ferries excluded)
        const geo = computeMiles_(pickup, delivery);
        if (!geo.ok) {
          Logger.log(`skip ${d.id} maps=${geo.reason}`);
          return;
        }

        const miles = geo.miles;
        const rpm   = (amount > 0 && miles > 0) ? +(amount / miles).toFixed(2) : null;

        const patch = { Distance_Miles: miles };
        if (rpm !== null) patch.Rate_per_mile = String(rpm);

        updateDeal_(d.id, patch, token);
        done++;

        if (thisMs > newestProcessedMs) newestProcessedMs = thisMs;
        Logger.log(`OK ${d.id} -> miles=${miles} rpm=${rpm}`);

        // Throttle to avoid hitting Google Maps rate limits
        Utilities.sleep(SLEEP_BETWEEN_CALLS_MS);

      } catch (e) {
        Logger.log(`ERR ${d?.id || '?'} :: ${e}`);
      }
    });

    // Save checkpoint for next run (with small forward buffer)
    if (done > 0) {
      props.setProperty('LAST_SUCCESS_MS', String(newestProcessedMs + 5000));
    }

    Logger.log(`SYNC done=${done}/${candidates.length}`);

  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}
