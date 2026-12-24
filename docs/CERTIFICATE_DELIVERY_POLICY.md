# Certificate Private Delivery, Sharing, and Revocation Policy (`PROD-AUDIT BE-101`)

## 1. Access Model & Enumeration Resistance
- **Public Verification (`GET /api/certificates/:id`)**: Returns only minimal verification metadata (`valid`, `status`, `id`, `course`, `completed_at`, `version`, and `stellar_tx` while active). Never exposes learner email, avatar, or PDF bytes.
- **Private PDF Delivery (`GET /api/certificates/:id/download`)**:
  - Certificate identifiers use 128-bit cryptographic entropy (`cert_<32-hex>`).
  - PDF downloads require either an authenticated **owner**, **course issuer (`course.createdBy`)**, or **admin**, OR a cryptographically signed, short-lived HMAC-SHA256 share token (`?token=` or `X-Certificate-Token`).
  - Unauthorized session or invalid-token probes receive a uniform `404` (`"Certificate not found or access denied"`) to prevent identifier enumeration.

## 2. Short-Lived Revocable Share Tokens
- Issued via `POST /api/certificates/:id/share-token` by owner, issuer, or admin.
- Bounded TTL (`30s`–`900s`, default `300s`) and single-use replay protection (`jti` nonce consumption) by default.
- Cryptographically bound to `certificateId`, `version`, and `shareTokenVersion`.
- Calling `POST /api/certificates/:id/revoke-tokens` increments `shareTokenVersion`, immediately invalidating all outstanding share links without revoking the underlying certificate.

## 3. Lifecycle Status, Revocation, and Retention
- Certificates carry `status` (`active` | `revoked` | `superseded`) and monotonic `version`.
- `POST /api/certificates/:id/revoke` (issuer or admin) transitions `status` to `revoked`, records `revokedAt` and `revocationReason`, increments `version` and `shareTokenVersion`, and purges the in-memory PDF LRU cache.
- Revoked/superseded certificates return `410 Gone` on PDF download and `valid: false` on public verification while retaining audit rows in `auditlogs` (`certificate.download.success`, `certificate.download.denied`, `certificate.token.issued`, `certificate.revoked`).

## 4. Data Minimization & Resource Bounds
- Download lookups (`getCertificateForDownload`) never populate `User` (`email` / `avatar`) and project only approved certificate fields plus `course.createdBy`.
- Text fields are sanitized (control characters stripped, accidental email patterns redacted, and lengths clamped) prior to `pdfkit` rendering.
- PDF output is capped at `512 KB`, cached in a bounded 64-entry versioned LRU cache, and protected by a per-actor/IP sliding-window rate limit (`10` downloads / `60s`, `429` + `Retry-After`).
