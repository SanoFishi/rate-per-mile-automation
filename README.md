# Rate-per-Mile Automation

Automatic distance and rate-per-mile calculation for FTL freight deals in **Zoho Bigin CRM** — powered by Google Maps Distance Matrix API.

Built for a Canadian trucking company's sales team to eliminate manual calculations and ensure every deal always has accurate distance and profitability metrics.

---

## What It Does

When a sales rep enters a new FTL (Full Truckload) deal in Bigin with a pickup city, delivery city, and rate amount — the system automatically:

1. Detects the new/updated deal (via webhook or scheduled sync)
2. Calls Google Maps Distance Matrix API to calculate exact driving distance in miles (ferries excluded)
3. Calculates **rate-per-mile** = Amount ÷ Distance
4. Patches both `Distance_Miles` and `Rate_per_mile` fields back into the CRM deal

Sales reps see the metrics populated within seconds — no manual calculation needed.

---

## Architecture

```
Bigin CRM (deal created/edited)
         │
         ├── Webhook (instant) ──────────────────────────────┐
         │   Deals.create / Deals.edit events                │
         │   doPost() in Watch.gs                            │
         │                                                   ▼
         └── Scheduled sync (every 5 min) ──► syncFTLMissingFields()
                 Catches anything missed by webhook          │
                                                             │
                                              ┌──────────────┴───────────┐
                                              │   processDeal_()         │
                                              │   ApiClient.gs           │
                                              │                          │
                                              │  getDeal_(id)            │
                                              │      ↓                   │
                                              │  computeMiles_()         │
                                              │  Google Maps API         │
                                              │      ↓                   │
                                              │  rate = amount / miles   │
                                              │      ↓                   │
                                              │  updateDeal_(patch)      │
                                              │  PATCH → Bigin CRM       │
                                              └──────────────────────────┘
```

---

## Files

| File | Description |
|------|-------------|
| `ApiClient.gs` | Zoho OAuth (cached), retry/backoff HTTP client, Google Maps integration, deal CRUD |
| `SyncFTL.gs` | Scheduled 5-min sync — finds and fills missing fields in recent FTL deals |
| `Watch.gs` | Real-time webhook listener — processes deals instantly on create/edit |

---

## Tech Stack

- **Platform:** Google Apps Script (serverless)
- **CRM:** Zoho Bigin (Canadian DC) via REST API v1
- **Maps:** Google Maps Distance Matrix API
- **Auth:** Zoho OAuth 2.0 with refresh token + CacheService (58-min token cache)
- **Reliability:** Exponential backoff, LockService for race condition prevention, webhook auto-renewal

---

## Key Engineering Details

### Dual processing strategy
Webhooks handle real-time processing (sub-second response), while the 5-minute scheduled sync acts as a safety net for anything the webhook might miss (network hiccups, server restarts).

### Race condition prevention
`LockService.getScriptLock()` prevents parallel executions when multiple triggers fire simultaneously.

### Token caching
Zoho access tokens are cached in `CacheService` for 58 minutes, reducing OAuth round-trips from potentially hundreds per hour to one.

### Retry with exponential backoff
All Zoho API calls retry up to 3 times with increasing delays (0.5s → 2s → 4.5s) on rate limits or transient errors.

### Webhook channel auto-renewal
Bigin webhook channels expire after 24 hours. `ensureRenewWatchDaily()` runs on a daily trigger and renews the channel if it expires within 6 hours.

### Checkpoint-based sync
The scheduled sync stores the timestamp of the last successfully processed deal. Each run starts from that checkpoint (with a 60-second safety buffer), ensuring no deals are missed or double-processed.

---

## Setup

### Script Properties (Extensions → Apps Script → Project Settings)

| Key | Value |
|-----|-------|
| `Z_REFRESH_TOKEN` | Zoho OAuth refresh token |
| `Z_CLIENT_ID` | Zoho API client ID |
| `Z_CLIENT_SECRET` | Zoho API client secret |
| `GOOGLE_MAPS_KEY` | Google Maps API key (Distance Matrix enabled) |

### Deploy
1. Paste all `.gs` files into Apps Script
2. Set Script Properties above
3. Deploy as **Web App** (Execute as: Me, Access: Anyone)
4. Run `subscribeWatch_()` once to register the Bigin webhook
5. Set up triggers:
   - `syncFTLMissingFields` → every 5 minutes
   - `ensureRenewWatchDaily` → once per day

---

## Business Impact

- Eliminated manual distance lookup and rate calculation for the entire sales team
- Rate-per-mile visible on every FTL deal within seconds of creation
- Zero configuration required from sales reps — fully automatic
