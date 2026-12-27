# User Journey Analytics: Authorization, Consent, and Privacy Policy

This document defines the personal-vs-aggregate analytics boundary,
authorization matrix, minimum cohort suppression rules, field minimization,
consent handling, retention, auditing, and rate limiting for
`/api/analytics/journey` (`[PROD-AUDIT BE-031]`, `#631`).

## Data classification and data flow

| Data class | Examples | Storage & retention | Allowed readers |
| --- | --- | --- | --- |
| **Personal self-scoped journey** | Authenticated caller's own sanitized page visits and actions | `UserJourneyEvent` collection; 90-day TTL (`expireAfterSeconds: 7776000`) | Owning authenticated user (`GET /api/analytics/journey`) or 2FA-verified admin (`GET /api/analytics/journey/admin/all`) |
| **Aggregate population analytics** | Cross-user summary counts, transition flow patterns, page visit stats | Derived on demand via MongoDB aggregation over `UserJourneyEvent` | 2FA-verified `admin` only (`GET /summary`, `GET /patterns`, `GET /page-stats`) |
| **Excluded / minimized identifiers** | Raw query strings (`?token=...`), dynamic path IDs (ObjectIds, UUIDs, emails, numeric IDs), `ipHash`, `userAgent`, sensitive metadata keys | Stripped before persistence and excluded from API projections | Never exposed on analytics endpoints |

## Authorization matrix

All `/api/analytics/journey/*` routes require `protect` (valid Bearer JWT).

| Endpoint | Anonymous | `student` | `mentor` | `admin` (no 2FA) | `admin` (2FA verified) | Rate limiter | Audited |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `GET /api/analytics/journey` | `401` | `200` (self only; `userId` query ignored) | `200` (self only) | `200` (self only) | `200` (self only) | `generousLimiter` | No |
| `POST /api/analytics/journey/events` | `401` | `201` (self; honors opt-out) | `201` (self; honors opt-out) | `201` (self; honors opt-out) | `201` (self; honors opt-out) | `generousLimiter` | No |
| `GET /api/analytics/journey/summary` | `401` | `403` | `403` | `403` | `200` (cohort-checked) | `adminLimiter` | Yes (`analytics.journey.accessed`) |
| `GET /api/analytics/journey/patterns` | `401` | `403` | `403` | `403` | `200` (cohort-checked) | `adminLimiter` | Yes (`analytics.journey.accessed`) |
| `GET /api/analytics/journey/page-stats` | `401` | `403` | `403` | `403` | `200` (cohort-checked) | `adminLimiter` | Yes (`analytics.journey.accessed`) |
| `GET /api/analytics/journey/admin/all` | `401` | `403` | `403` | `403` | `200` (sanitized events) | `adminLimiter` | Yes (`analytics.journey.accessed`) |

## Anti-re-identification controls

1. **Minimum cohort threshold (`JOURNEY_MIN_COHORT_SIZE`, floor `5`, default `5`)**:
   - Cohort size is `uniqueUsers` when authenticated users are present (preventing a single user with multiple sessions from bypassing suppression), falling back to `uniqueSessions` only when all events are anonymous.
   - `GET /summary` suppresses totals (`suppressed: true`, `reason: "cohort_below_minimum_threshold"`) whenever the cohort is `< 5`.
   - `GET /patterns` and `GET /page-stats` omit any transition or page whose cohort is `< 5`.
2. **Bounded date windows (`JOURNEY_MAX_DATE_RANGE_DAYS`, max `90` days)**:
   - Invalid dates, `startDate > endDate`, or windows exceeding `90` days are rejected with `400` (`INVALID_DATE_RANGE` / `DATE_RANGE_EXCEEDED`).
3. **Path and metadata minimization**:
   - `sanitizeAnalyticsPage()` strips query strings/fragments and normalizes ObjectIds, UUIDs, numeric IDs, and email segments to `/:id` or `/:redacted`.
   - `sanitizeEventMetadata()` drops keys matching credential, token, session, email, phone, IP, or query patterns.

## Consent and retention

- Clients sending `DNT: 1` or `x-analytics-consent: denied` are not recorded by `trackPageVisit` or `POST /api/analytics/journey/events`.
- Stored journey documents expire automatically after 90 days via the MongoDB TTL index on `UserJourneyEvent.createdAt`.
- Aggregate admin access writes an `AuditLog` entry (`ANALYTICS_JOURNEY_ACCESSED`) and structured `analytics_journey_access` log event containing only allowlisted metadata (`role`, `endpoint`, `scope`, `suppressed`, `resultCount`, `dateRangeDays`).
