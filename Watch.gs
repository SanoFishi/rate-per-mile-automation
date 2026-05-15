// ============================================================
//  Rate-per-Mile Automation — Watch.gs
//  Real-time webhook listener for Bigin CRM.
//  Subscribes to Deals.create and Deals.edit events.
//  When a deal is created or modified → instantly calculates
//  distance and rate-per-mile without waiting for the 5-min sync.
// ============================================================

/**
 * Subscribe to Bigin webhook notifications.
 * Creates a 23-hour channel for Deals.create and Deals.edit events.
 * Stores channel ID and expiry in Script Properties.
 *
 * Run ONCE manually after deploying the Web App.
 */
function subscribeWatch_() {
  const token     = getAccessToken_();
  const notifyUrl = ScriptApp.getService().getUrl();

  if (!notifyUrl) {
    throw new Error('Web App not deployed. Deploy as web app first to get an /exec URL.');
  }

  const channelId = Date.now();
  const expiryIso = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();

  const body = {
    watch: [{
      channel_id:     channelId,
      channel_expiry: expiryIso,
      notify_url:     notifyUrl,
      events:         ['Deals.create', 'Deals.edit'],
    }],
  };

  const resp = zohoRequest_(`${API_BASE}/actions/watch`, {
    method:      'post',
    contentType: 'application/json',
    headers:     { Authorization: `Zoho-oauthtoken ${token}` },
    payload:     JSON.stringify(body),
  });

  const j   = JSON.parse(resp.getContentText());
  const evt = j?.watch?.[0];
  if (!evt || evt.code !== 'SUCCESS') {
    throw new Error(`Subscribe failed: ${resp.getContentText()}`);
  }

  const props = PropertiesService.getScriptProperties();
  props.setProperty('WATCH_CHANNEL_ID', String(evt.details.events?.[0]?.channel_id || channelId));
  props.setProperty('WATCH_EXPIRY',     evt.details.events?.[0]?.channel_expiry || expiryIso);
  props.setProperty('WATCH_NOTIFY_URL', notifyUrl);

  Logger.log('Subscribed: channel=%s expiry=%s',
    props.getProperty('WATCH_CHANNEL_ID'),
    props.getProperty('WATCH_EXPIRY')
  );
  return { ok: true };
}

/**
 * Renew an existing webhook channel for another 23 hours.
 * Called automatically by ensureRenewWatchDaily().
 */
function renewWatch_() {
  const props        = PropertiesService.getScriptProperties();
  const channelIdStr = props.getProperty('WATCH_CHANNEL_ID');
  if (!channelIdStr) throw new Error('WATCH_CHANNEL_ID missing. Run subscribeWatch_() first.');

  const token     = getAccessToken_();
  const newExpiry = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();

  const resp = zohoRequest_(`${API_BASE}/actions/watch`, {
    method:      'put',
    contentType: 'application/json',
    headers:     { Authorization: `Zoho-oauthtoken ${token}` },
    payload:     JSON.stringify({ watch: [{ channel_id: Number(channelIdStr), channel_expiry: newExpiry }] }),
  });

  const j   = JSON.parse(resp.getContentText());
  const row = j?.watch?.[0];
  if (!row || row.code !== 'SUCCESS') throw new Error(`Renew failed: ${resp.getContentText()}`);

  props.setProperty('WATCH_EXPIRY', row.details.events?.[0]?.channel_expiry || newExpiry);
  Logger.log('Renewed: channel=%s expiry=%s', channelIdStr, props.getProperty('WATCH_EXPIRY'));
  return { ok: true };
}

/**
 * Daily maintenance trigger.
 * If channel is missing or expires in < 6 hours → re-subscribe or renew.
 * Hang this on a daily time-based trigger.
 */
function ensureRenewWatchDaily() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(500)) {
    Logger.log('ensureRenewWatchDaily: skip (lock)');
    return;
  }
  try {
    const props        = PropertiesService.getScriptProperties();
    const channelIdStr = props.getProperty('WATCH_CHANNEL_ID');
    const expIso       = props.getProperty('WATCH_EXPIRY');
    const expMs        = expIso ? Date.parse(expIso) : 0;

    // Re-subscribe if channel is missing or expires in < 6 hours
    if (!channelIdStr || !expMs || (expMs - Date.now()) < 6 * 60 * 60 * 1000) {
      try   { subscribeWatch_(); }
      catch (e) { try { renewWatch_(); } catch (e2) { throw e; } }
      return;
    }
    renewWatch_();
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

/**
 * Webhook receiver — called by Bigin on every Deals.create or Deals.edit event.
 * Instantly processes the affected deal without waiting for the 5-min sync.
 *
 * This is the Web App's doPost() entry point.
 */
function doPost(e) {
  try {
    const token   = getAccessToken_();
    const bodyTxt = e.postData?.contents || '{}';
    const body    = JSON.parse(bodyTxt);

    // Extract deal ID from various Bigin webhook payload formats
    const id =
      body?.data?.[0]?.id       ||
      body?.events?.[0]?.resource_id ||
      body?.events?.[0]?.id     ||
      body?.resource_id         ||
      body?.id;

    if (!id) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: false, reason: 'NO_ID', raw: bodyTxt }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const res = processDeal_(id, token);

    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, id, res }))
      .setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
