# Skill: Pin a file to PSFFPP via x402 (USDC on Base)

**Price in one line:** from **one cent per file**; **two cents per MB** above half a megabyte.

**TL;DR:** `POST /ipfs/upload` (multipart `file`) → `{cid}` → `POST /ipfs/generatePinClaim`
`{cid, filename}` → 402 (pay terms in `PAYMENT-REQUIRED` header) → retry with
`PAYMENT-SIGNATURE` → **202 `claimPending: true`** → poll `GET /ipfs/claim-status/<cid>`
until `settled` → `claimTxid`. No account, no API key — only a Base wallet with USDC.

Pin a file to the PSF File Pinning Protocol network with a single x402-paid HTTP flow.
Every payment returns a receipt that anyone can verify on a BCH explorer, without
asking us.

## Endpoint

- **Base URL:** `https://file-hosting.cashstack.nl`
- **x402 manifest:** `GET /.well-known/x402` — **manifest = discovery and `payTo`;
  the 402 = the amount.** Never hardcode the price; read `accepts[0].amount` from the
  402 of *your* request.
- **Paid route:** `POST /ipfs/generatePinClaim` (JSON: `{ "cid": "...", "filename": "..." }`)
- **Free route:** `POST /ipfs/upload` (multipart, field `file`) → `{ "success": true, "cid": "..." }`
- **Receipt status:** `GET /ipfs/claim-status/<cid>` — x402-ledger pins only. A pin made through the **BCH rail** (the CLI / psffpp library, paid in sats) has no record here: `404` means "no x402 ledger record for this CID", not "this pin does not exist" — check a BCH explorer for a BCH-rail claim.
- **Network:** `eip155:8453` (Base mainnet), asset = native USDC, scheme `exact`
  — **use `accepts[0].asset` verbatim** (compare case-insensitively).
- **Max file size:** 100 MB · **Quote validity (`maxTimeoutSeconds`):** 600 s
- **Latency (measured 2026-12-23):** quote responds in **~4 s warm, ~9 s cold** (first
  request after an instance restart); a small upload returns in **< 1 s**; the paid 202
  can take tens of seconds on a cold instance while the BCH funding tx broadcasts.
- **`filename`** is required (non-empty string, not validated beyond presence) — it is
  **written into the pin-claim transaction on BCH and is permanently public**. Use a
  neutral label or the content hash — never an internal path or a client name.

## ⚠️ Read this first: uploading publishes the file

**`POST /ipfs/upload` publishes the bytes BEFORE any payment.** The moment upload
returns a CID, the file is retrievable (`GET https://file-hosting.cashstack.nl/ipfs/download/<cid>` same-host, free
and unauthenticated; or the alternate consumer instance `GET https://free-bch.fullstack.cash/ipfs/download/<cid>`; plus any IPFS
gateway). Payment buys **pinning** (durable replication + on-chain claim), not
confidentiality. **Uploads are irreversible**: content-addressed and cached by
gateways — deleting your copy does not unpublish it. Never upload secrets, keys, or
private documents. There is no private-storage option on this endpoint.

## What this cannot give you

- **Confidentiality** — uploads are public the instant they return a CID.
- **Private pinning** — there is no private/encrypted storage tier.
- **"Forever"** — a pin claim commits to **at least one year** of storage per claim
  (per protocol); renew to extend. The **claim transaction** persists on-chain and can
  be verified at any time, but the *storage commitment* is yearly.
- **Large files** — 100 MB hard cap per upload.
- **Instant claim on cold starts** — the first pin claim of a new instance can take
  minutes while the IPFS network warms up; payment and claim-status still work.
- **A receipt is not proof of availability** — see the verification section.

## Pricing (USDC)

**BCH side — the protocol fee (PS010 §3), pro-rated by bytes with a flat minimum payment.** This is what the
stager pays the pin service (council-set `satsPerMb`; 5,700 sats/MB at the
2026-12-23 epoch):

```
sats = max( ceil(bytes / 1e6 * satsPerMb), 4000 )
```

That 4,000-sat minimum payment binds for every file at or below 701,754 bytes
(4,000 × 1e6 / 5,700 at 5,700 sats/MB).

**USDC (x402) price — $0.02 per MB, pro-rated by bytes**, with a 0.01 USDC minimum
charge and a floor at the PS010 BCH cost (× 1.1 spot buffer) so the service never
charges below what the pin costs:

```
usdc   = max( (bytes / 1,000,000) * 0.02, 0.01, (sats / 1e8) * BCH_USD * 1.1 )
amount = usdc rounded UP to 6 decimals (USDC atomic units)
```

| bytes | PS010 sats (BCH side) | **quoted USDC** | pin cost @ $182.6/BCH | charge ÷ cost |
|---|---|---|---|---|
| 44 | 4,000 | **0.01** (minimum) | 0.007304 | 1.37× (minimum binds) |
| 500,000 | 4,000 | **0.01** | 0.007304 | 1.37× |
| 500,001 | 4,000 | **0.010001** | 0.007304 | 1.37× |
| 1,000,000 | 5,700 | **0.02** | 0.010408 | 1.92× |
| 1,000,001 | 5,701 | **0.020001** | 0.010410 | 1.92× |
| 1,200,000 | 6,840 | **0.024** | 0.012490 | 1.92× |
| 5,000,000 | 28,500 | **0.10** | 0.052041 | 1.92× |
| 10,000,000 | 57,000 | **0.20** | 0.104082 | 1.92× |

_Quoted USDC amounts measured on production 2026-12-23 at deployed commit `3cc841b9df74`
(two independent runs, two hosts, identical atomic amounts). The PS010 sats column and
the pin-cost/ratio columns reflect the flat 4,000-sat minimum payment (psffpp 1.6.0);
the quoted USDC column is unchanged. Re-measure after any pricing change._

**What you pay vs what the pin costs (disclosed, not discovered):** **we charge about
1.92× what the pin costs at and above ~0.7 MB, and ~1.37× on small files where the
$0.01 USDC minimum applies.** The PS010 BCH fee is a flat 4,000-sat minimum payment
for every file at or below 701,754 bytes, so a small pin costs ~$0.0073 at $182.6/BCH and
the $0.01 minimum is ~1.37× that — the price of a call, not of the bytes. At today's
BCH rate the pin is about half of what you pay on larger files; small-file quotes
start lifting above the $0.01 minimum once the 4,000-sat cost cover (× 1.1 buffer)
reaches $0.01, i.e. at BCH ≈ $227 (4,000 sats / 1.1), while larger quotes stay under
the $0.02/MB meter until BCH ≈ $319. (The pin is the PS010
`requiredSatsBCH` fee; the cost floor is the USDC equivalent of the PS010 sats × 1.1
spot buffer, applied automatically.) Exact integer arithmetic:
`usdcPerMbAtomic = round(X402_USDC_PER_MB × 1e6)`;
`amountAtomic = max(10000, ceil(bytes × usdcPerMbAtomic / 1e6))` — at the default
`X402_USDC_PER_MB=0.02` (20000 atomic/MB) this is `ceil(bytes / 50)`. The setting can
change; the formula is the general rule.

There is **no pricing cliff** — the charge is continuous in bytes. BCH/USD moves only
matter if the PS010 cost cover rises above the $0.02/MB meter (at spot ≈ $182.6 it
does not).

**At exactly half a megabyte (500,000 B) the USDC meter and the 0.01 USDC minimum
coincide (10,000 atomic) — neither binds.** First size where the USDC meter actually
binds: 500,001 B. On the BCH side the quote is a flat 4,000 sats for every size at or
below 701,754 B, and meters at 5,700 sats/MB above it; the USDC quote does not change when
the floor engages because the 4,000-sat cost cover (~$0.008 at $182.6) is still below
the $0.01 minimum.

**The empty-body probe returns the minimum charge.** `POST /ipfs/generatePinClaim`
with `{}` has no CID/size to price, so it answers 402 with the floor quote — **0.01
USDC (10000 atomic)** under this pricing. Always read the 402 for *your* request.

## The flow

1. **Stage the file** — `POST /ipfs/upload` (multipart `file`) → `{ cid }`.
   (Reminder: this publishes the bytes; see the warning above.)
2. **Ask for the pin claim without paying** — `POST /ipfs/generatePinClaim` with JSON
   `{ cid, filename }` → **HTTP 402**. The payment terms are base64 JSON in the
   **`PAYMENT-REQUIRED` response header**; the **body is empty (`{}`)** — don't debug
   the body. Decode `accepts[0]` and build the EIP-3009 `transferWithAuthorization`
   payment: the EIP-712 domain comes from `accepts[0].extra` (`name`, `version` —
   currently `USD Coin` v2). Passing the wrong domain makes the facilitator reject
   with `missing_eip712_domain`.
3. **Retry the same POST with the `PAYMENT-SIGNATURE` header** (base64-encoded
   payment payload). Two response shapes exist:
   - **HTTP 200** (sync path): `{ success: true, paymentTxid, claimTxid, settlement: {...} }`
   - **HTTP 202** (async path, the default): `{ success: true, claimPending: true, cid, paymentTxid }`
     — the USDC settlement happens with this response; the BCH pin claim continues
     in the background. Poll `GET /ipfs/claim-status/<cid>` until `status` is
     `settled` (typically ~10–60 s) and read `claimTxid`. **`settled` means the
     claim transaction has been broadcast (accepted by the network) — it may still be
     unconfirmed when you read it — and it does not
     mean the bytes are pinned.** Check an explorer or `txData` for confirmations,
     and confirm availability with the fetch below (and `dataPinned` in pin-status)
     — see the three-check section. BCH blocks average 10 minutes, but a block can
     run long — on 2026-12-23 two independent claims both confirmed in the same block
     after a 37-minute gap, ~33 minutes after broadcast. If a claim stays `pending`
     for 30–40 minutes, that is usually the chain, not your fee; keep polling
     `pin_status` rather than re-pinning.
4. **Verify the receipt** — see the worked example below.

### Which chain is which (don't mix them up)

- **`paymentTxid`** = a **BCH transaction** — the funding payment to the pool
  (600 sats to the pool + 2,000-sat PSF donation + change). BCH explorer.
- **`claimTxid`** = a **BCH transaction** — the PSFFPP pin claim (OP_RETURN embeds
  `paymentTxid` + CID; spends the pool payment output). BCH explorer.
- **USDC settlement tx** = a **Base (EVM) transaction hash (`0x…`)** — returned in the
  `PAYMENT-RESPONSE` header (`settlement.transaction`). Base explorer.
- **`x402.reference`** (`0x…` nonce) = the x402 payment reference, not a tx hash.

### Real example responses (production, 2026-12-23)

_(captured under the pre-2026-12-23-evening pricing: whole-MB billing, so a small file quoted 0.011267. Under the current $0.02/MB pro-rata pricing a small file quotes 0.01 USDC = 10000 atomic.)_

402 `PAYMENT-REQUIRED` (decoded, trimmed):

```json
{
  "x402Version": 2,
  "accepts": [{
    "scheme": "exact",
    "network": "eip155:8453",
    "amount": "11267",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x91Cc0C97dfe1F719fEe475f678aEaF0f20686aC4",
    "maxTimeoutSeconds": 600,
    "extra": { "name": "USD Coin", "version": "2" }
  }]
}
```

202 (after `PAYMENT-SIGNATURE`):

```json
{
  "success": true,
  "claimPending": true,
  "cid": "bafkreifiztp5z7a3e3kyxh62agjdovcayqrync2fz3zjnaht6eivwku4au",
  "paymentTxid": "377dc990a26cdaf9360cbee8ed4b2a45dad3e77528ef68f893ffbad35a5ca63f",
  "x402": { "payer": "0x0586…3aA0", "facilitator": "cdp", "amountAtomic": "11267", "amountUsdc": 0.011267 }
}
```

`GET /ipfs/claim-status/<cid>` once settled (broadcast — the claim may still be
unconfirmed when you read this):

```json
{
  "status": "settled",
  "cid": "bafkreifiztp5z7a3e3kyxh62agjdovcayqrync2fz3zjnaht6eivwku4au",
  "paymentTxid": "377dc990a26cdaf9360cbee8ed4b2a45dad3e77528ef68f893ffbad35a5ca63f",
  "claimTxid": "0b0cb3f1be1147933deee62630df47cf08f82263a6cbbd7565a5a5c0e3b58f25"
}
```

### Verifying the receipt — worked example (the product argument)

Take the claim above (`0b0cb3f1be1147933deee62630df47cf08f82263a6cbbd7565a5a5c0e3b58f25`):

1. Fetch the tx without an explorer:
   `POST https://free-bch.fullstack.cash/bch/txData` with JSON `{"txids":["<txid>"]}`
   → 200; `txData[0].vout[].scriptPubKey.hex` carries the raw OP_RETURN.
   (Note the **plural** `txids` — a singular `txid` returns 422.)
2. Decode the OP_RETURN (nulldata) output — it is exactly four pushes:
   `0x00510000` (4-byte protocol marker) · `377dc990…5ca63f` (32-byte paymentTxid) ·
   `bafkreifiztp5…ivwku4au` (CID, text) · `prod-canary.txt` (filename, text —
   **permanently public**). That is the deterministic proof that *this payment* bought
   *this pin*.
3. Confirm the claim transaction **spends the pool payment output** of `paymentTxid`
   (proof-of-burn): the funds are committed, not reversible.
4. Anyone can do steps 1–3 — no account, no API call to us, no permission.

**What a receipt does NOT prove:** that the bytes are retrievable *right now*. The
receipt proves the **claim and its term**. Three separate checks:

- **Claim for term** — the claim tx above (on-chain, permanent record).
- **Fetch for availability** — `GET https://file-hosting.cashstack.nl/ipfs/download/<cid>`
  (same host — a free, unauthenticated thin proxy that streams from the first storage tier
  holding the CID; optional `/<name>` suffix for the attachment filename; no payment header
  required) or the alternate consumer instance `GET https://free-bch.fullstack.cash/ipfs/download/<cid>`,
  or any IPFS gateway, returns the bytes. A clean `404` means no tier could serve the CID.
  This proves retrievability
  from *that* endpoint, not durability — the staging node can serve the bytes before any
  pin exists.
- **sha256 for integrity** — hash the fetched bytes and compare with the sha256 of what
  you uploaded; equal = the same bytes.

**Claim settled is not the same as available — the pin has two stages.** The claim
transaction can be on-chain (`claim-status: settled`, `claimTxid` mined) while the pin
service is still downloading the bytes: `pin-status` reports `dataPinned: false` with
`downloadTries` and `nextRetryAt`. The clean path is typically **a few minutes** (2026-12-23,
39 B: `dataPinned: true` ~4 min after upload, `downloadTries: 0`); if the first download
fails, add a **~10-minute backoff** (the same day another 39 B pin took 18 minutes from
`settled` to `dataPinned`, `downloadTries: 1`).

**Fetchability and pin state are separate observations.** The consumer can serve the bytes
from the staging node *before* any pin exists, and the same endpoint can hang (0 bytes, no
404) *after* the claim has settled. So a successful fetch does not prove a pin, and a
hanging fetch does not prove its absence. Only `dataPinned: true` in the pin record — or
`availability.data_pinned` from the MCP tool — proves the pin; a fetch proves retrievability
from *that* endpoint, not durability. Give fetches a timeout, check `dataPinned` before
fetching, and retry after `nextRetryAt` rather than re-pinning. (The MCP package exposes the
same fields in snake_case: `data_pinned` / `download_tries` / `next_retry_at` /
`valid_claim`; `valid_claim: null` means not evaluated yet — only `false` means rejected.)

## Failure and recovery semantics (idempotency)

- **No charge before you sign.** Any **4xx** returned *before* you send
  `PAYMENT-SIGNATURE` (402 unpaid quote, 409 unstaged) means no payment was taken —
  retry safely.
- **A 5xx or connection error *after* you send `PAYMENT-SIGNATURE` does NOT prove no
  charge.** Check `GET /ipfs/claim-status/<cid>` first, then the payer balance, before
  retrying. (Observed 12-22: 504s at 132 s while the payment side had already moved.)
  A replay-rejection 402 means a *prior* payment for that reference exists.
  Once the signature is sent, a fast 502 and a timeout are indistinguishable from the
  client — either can hide a settlement at the facilitator. Treat both as "state
  unknown": check `claim-status`, never re-pin blindly.
- **409 `CID_NOT_STAGED` means: upload first.** The service quotes the bytes it
  actually holds. Body: `{ success: false, status: 409, code: "CID_NOT_STAGED",
  message: "CID … is not staged (size unknown) — POST /ipfs/upload first, then request
  a quote. No payment taken." }` — do **not** retry blindly; upload then re-quote.
- **Retrying a paid request for the same CID never double-charges.** Re-POST
  `{cid, filename}` **without** a payment header while a claim is pending/settled
  (within the dedupe TTL, ~2 h): you get **200** with `claimPending: true` and the
  existing `paymentTxid`/`claimTxid` echoed — no new payment, no new 402.
- **After a paid 202/200, never re-send the payment on a connection error.**
  If your client gets `ECONNRESET`/timeout **after** sending `PAYMENT-SIGNATURE`: do not
  re-pay. Query `GET /ipfs/claim-status/<cid>` first; if the record exists it will be
  `pending` or `settled` and the claim continues in the background. If there is a record
  with a `paymentTxid` but `status: "failed"` (claim-phase failure), re-POST
  `{cid, filename}` without payment — the ledger keeps `paymentTxid` and never
  re-charges; the claim is retried from the stored payment. If claim-status returns
  404 (no record), the payment never landed — the safe retry is a fresh 402 → sign → POST.
- **Replayed payment references are rejected** (402) — one payment reference = one
  settlement; the unique-reference ledger index enforces it.
- **Expiry and renewal:** one pin claim = **at least one year** of storage. After that,
  renew by issuing a **new paid pin claim for the same CID** (same flow: 402 → sign →
  POST). Claims remain verifiable on-chain; the storage commitment is per-year.
  There is no auto-renewal and no subscription — you renew explicitly.
- **Idempotency expectations for retries:** POST is idempotent per (cid, payment
  reference). Retrying the paid POST with the same `PAYMENT-SIGNATURE` is safe until
  the reference settles; after settlement the ledger rejects a replay. Retrying the
  unpaid quote POST is free and always returns a fresh 402.

## Rate behaviour

Measured at verifier volume: 10 rapid `POST /ipfs/generatePinClaim` → 10 × 402;
10 rapid `GET /.well-known/x402` → 10 × 200. **No 429s at that volume.** If you do see
a 429, back off exponentially (start 1 s, double, cap 30 s) — do not retry in a tight
loop.

## Gotchas

- The 402 terms live in the `PAYMENT-REQUIRED` **header** (base64 JSON); the body is
  `{}`. If a proxy duplicates the header (two identical lines), decode the **first** one.
- `amount` is in USDC atomic units (6 decimals): `10000` = 0.01 USDC.
- The stager pays the BCH side from its own wallet — you never need BCH.
- USDC price is $0.02 per MB pro-rated by bytes (44 B → 0.01 minimum; 1 MB → 0.02).
  The PS010 cost-cover floor only binds if BCH/USD rises far enough that the pin cost
  exceeds $0.02/MB. The quote in the 402 is authoritative.
- Probe recipe (directory/monitoring use): `POST /ipfs/generatePinClaim` with an
  **empty JSON body** returns 402 with full payment metadata without staging anything.
  A valid body with an unstaged CID returns **409** (deliberate — see above). The
  route is POST-only (HEAD/GET → 405). `resource.url` in the 402 is expected to be
  `https://…` in production (fix pending next deploy; report `http://` if you see it).

## Reference client

Full working client (manifest → 402 → sign → retry → receipts) is in the
`ipfs-file-stager` repo: `examples/x402-pin-client.mjs`, plus an end-to-end canary
`npm run canary:x402`. The reference client fails closed: it never treats a non-2xx
as success.
