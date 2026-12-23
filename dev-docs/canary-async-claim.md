# Canary runbook: x402 async paid-pin-claim (`X402_ASYNC_CLAIM`)

**Status (2026-12-23):** Canary **PASSED** on the cb01 sepolia test instance (all 9 criteria). The default is now **on**; rollback remains `X402_ASYNC_CLAIM=false`.

This runbook covers the production canary for **Option B: fund sync, claim
async** on the x402 paid pin-claim flow (`POST /ipfs/generatePinClaim`).

The async path is controlled by `X402_ASYNC_CLAIM` (server default **on**;
set `false` to restore the sync path). This runbook was the gate for flipping
the default on: run it on a test deployment, record the results, and only then
change the default in a follow-up PR.

Out of scope here:

- Lowering the nginx proxy timeout (stays 600 s until the 202 path is proven
  stable).
- Multi-instance coordination (the claim runner's `inFlight` map and the
  funding lock are in-process; pm2 runs a single instance).

## What the async path does

```
POST /ipfs/generatePinClaim (PAYMENT-SIGNATURE)
  -> x402 middleware verify (pre-handler)
  -> validate -> quote check -> reserve payment
  -> BCH funding tx broadcast (paymentTxid)
  -> settlement ledger: verify -> claim_pending (payment consumed)
  -> HTTP 202 { success:true, claimPending:true, cid, paymentTxid, x402:{...} }
  -> @x402/express buffers 202, settles USDC, flushes 202 + PAYMENT-RESPONSE
  -> background runner: pin claim broadcast + retries
  -> settlement ledger: claim_pending -> settled (claimTxid) | failed (failurePhase:'claim')
```

Key invariant: the **202 is only produced after the BCH funding tx exists and
`claim_pending` has been persisted**. The x402 middleware settles USDC for any
2xx and does not settle for any status >= 400, so every error before the 202
returns 4xx/422 and no USDC settles.

Related endpoints:

- `GET /ipfs/claim-status/:cid` — read-only ledger lookup:
  `{ status: 'pending'|'settled'|'failed', cid, paymentTxid, claimTxid?, error? }`,
  `404` when there is no funded claim record for the CID.
- Re-POSTing `POST /ipfs/generatePinClaim` for a CID that is `claim_pending`,
  settled-within-TTL, or claim-failed returns **200** with
  `claimPending: true` (plus `paymentTxid`, `claimTxid` if settled, or
  `claimFailed: true` on a claim-phase failure) and **does not charge again**.

## Prerequisites

- A **test** deployment of the stager (`STAGER_URL`, no trailing slash), with:
  - `ENABLE_BCH_PAYMENTS=true`, `PIN_SERVICE_URL` reachable,
  - a funded `wallet.json` for BCH claim fees,
  - Mongo reachable (`MONGO_URL`; ledger collection is `x402settlements`),
  - x402 facilitator configured for the target network.
- Use **Base Sepolia** (`X402_NETWORK=eip155:84532`) to avoid spending real
  USDC. The canary asserts against real BCH sats either way (a few hundred
  sats per claim).
- A paying client wallet key in the environment only (`EVM_PRIVATE_KEY`, never
  committed). See `examples/x402-pin-client.mjs`.
- Shell helpers used below:

  ```bash
  export STAGER_URL=https://<test-stager-host>
  export X402_NETWORK=eip155:84532
  export EVM_PRIVATE_KEY=0x...   # env only, never commit
  ```

- Log access to the stager process (`pm2 logs <name>` or the docker logs).
- Mongo shell access for the ledger verification step.
- Note: `npm run canary:x402` (`scripts/canary-x402-pin.mjs`) asserts HTTP
  **200** + `claimTxid` and is therefore the **sync-parity** check (flag off).
  For the async (202) steps below, use the reference client
  `node examples/x402-pin-client.mjs`, which prints the final HTTP status and
  body and treats any 2xx (including 202) as success.

## Step 0 — Baseline with the flag OFF (sync parity)

Deploy (or restart) the test instance with `X402_ASYNC_CLAIM` unset or `false`.

1. Startup log must show `[async claim: off]` on the x402 middleware line:

   ```
   x402 v2 middleware enabled for /ipfs; dynamic council pricing in USDC ... [async claim: off]
   ```

2. Run the existing e2e canary against it:

   ```bash
   npm run canary:x402
   ```

   Expected: exit code 0; paid retry returns **200** with `PAYMENT-RESPONSE`,
   `paymentTxid`, and `claimTxid` (no `claimPending` in the body).

3. `GET /ipfs/claim-status/<the-cid>` returns `200` with
   `{ "status": "settled", "cid": "...", "paymentTxid": "...", "claimTxid": "..." }`.
   The timing log line has non-zero `claim` and `settle` phases.

This proves the flag-off path is byte-for-byte the existing sync behavior.

## Step 1 — Enable `X402_ASYNC_CLAIM=true` on the test instance

Restart the test instance with:

```bash
X402_ASYNC_CLAIM=true
```

Optional tuning (defaults are fine for the canary):

- `X402_ASYNC_CLAIM_START_DELAY_MS=1500` — delay before the background claim
  starts, giving `processSettlement()` time to finish (`0` disables).
- `X402_PENDING_CLAIM_DEDUPE_TTL_MS` — single pending-claim TTL (dedupe +
  crash-recovery window), default 2 h.
- `X402_CLAIM_RETRY_ATTEMPTS` / `_BASE_DELAY_MS` / `_MULTIPLIER` /
  `_MAX_DELAY_MS` — background claim retry envelope (default 3 attempts,
  5 s / 15 s backoff).

Checks after restart:

1. Startup log shows `[async claim: on]`.
2. Unknown CID returns 404 (no payment header needed):

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' \
     "$STAGER_URL/ipfs/claim-status/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"
   # expect: 404
   ```

## Step 2 — Paid pin returns 202 + `claimPending` + `PAYMENT-RESPONSE`

Upload a fresh file to get a CID that is not pinned yet:

```bash
CID=$(curl -s -X POST -F "file=@/tmp/canary-async-claim.txt" \
  "$STAGER_URL/ipfs/upload" | jq -r .cid)
echo "$CID"
```

Then make the paid request with the reference client:

```bash
X402_DEMO_CID="$CID" X402_DEMO_FILENAME=canary-async-claim.txt \
  node examples/x402-pin-client.mjs
```

Expected:

- Final HTTP status is **202** (not 200, not 402 after payment).
- Response body has `success: true`, `claimPending: true`, `cid`, `paymentTxid`
  (64-hex), `x402: { payer, scheme, network, reference, facilitator, ... }`,
  and **no `claimTxid`**.
- `PAYMENT-RESPONSE` settlement header was present (the client prints the
  decoded settlement with `success: true` and a `transaction`).
- Latency is roughly the validate + fund time (~17–20 s on prod), i.e. no
  ~40 s claim wait inside the request.
- Server log has the handler timing line with `claim=0 settle=0 ok=true`:

  ```
  [x402] generatePinClaim timing cid=<cid> paymentTxid=<txid> ok=true failedPhase=none validate=<ms> fund=<ms> claim=0 settle=0 total=<ms>
  ```

## Step 3 — Poll `GET /ipfs/claim-status/:cid` until settled

Immediately after the 202, poll:

```bash
curl -s "$STAGER_URL/ipfs/claim-status/$CID" | jq
```

Expected progression:

1. First read(s): `{ "status": "pending", "cid": "...", "paymentTxid": "<same txid as the 202>" }`
   (no `claimTxid`).
2. Within ~20–60 s:

   ```bash
   for i in $(seq 1 30); do
     body=$(curl -s "$STAGER_URL/ipfs/claim-status/$CID")
     echo "$body" | jq -c .
     [ "$(echo "$body" | jq -r .status)" = "settled" ] && break
     sleep 5
   done
   ```

   Final state `{ "status": "settled", "cid": "...", "paymentTxid": "...", "claimTxid": "<64-hex>" }`.

3. Server log has the background claim timing line:

   ```
   [x402] async claim timing cid=<cid> reference=<ref> paymentTxid=<txid> claimTxid=<txid> total=<ms> ok=true
   ```

4. Independent confirmation at the pin-service (optional but recommended): the
   new `claimTxid` shows `dataPinned: true, validClaim: true` in the
   pin-service `pin-status` for the CID.

## Step 4 — Re-POST dedupe echo (no second charge)

Re-POST the same `{ cid, filename }` **without** a payment header:

```bash
curl -s -i -H "Content-Type: application/json" -X POST \
  -d "{\"cid\":\"$CID\",\"filename\":\"canary-async-claim.txt\"}" \
  "$STAGER_URL/ipfs/generatePinClaim"
```

Run this twice if useful: once while the claim is still `pending` and once
after it is `settled` (both are valid; the TTL is 2 h by default).

Expected:

- HTTP **200**, **no** `PAYMENT-REQUIRED` / `PAYMENT-RESPONSE` headers
  (the dedupe middleware runs before the x402 gate).
- Body carries `claimPending: true` (with `paymentTxid`, plus `claimTxid` when
  the ledger record is `settled`) or `alreadyPinned: true` + `claimTxid` when
  the pin-service already reports a valid claim.
- **No** new BCH funding tx and **no** new USDC settlement. Confirm by checking
  the stager wallet's transaction history / the ledger `events` array: still a
  single funding tx and a single settlement for that payment reference.

## Step 5 — Kill/restart to exercise boot recovery

This exercises `X402ClaimRunner.recoverPending()`: a `claim_pending` record
left over from a dead process is resumed with the **stored `paymentTxid`**
(never re-funded), or adopted if a claim already exists.

1. Upload a fresh file, get a new `CID2`, and start a paid request
   (`X402_DEMO_CID=$CID2 ... node examples/x402-pin-client.mjs`).
2. As soon as the **202** is returned (while the background claim is still in
   flight — the default start delay is 1.5 s, so watch the log for the 202 and
   kill immediately), kill the stager process:
   - pm2: `pm2 stop <name>` (or `kill -9 <pid>` to simulate a crash),
   - docker: `docker compose stop` / `docker kill <container>`.
3. Before restarting, note the `paymentTxid` from the 202 body and the ledger
   record:

   ```bash
   curl -s "$STAGER_URL/ipfs/claim-status/$CID2" | jq
   # if down, check Mongo directly (see Step 6): expect status "claim_pending"
   ```

4. Restart the stager. Expect a recovery log line:

   ```
   [x402] async claim recovery resuming cid=<CID2> reference=<ref> paymentTxid=<txid>
   ```

   (or `async claim adopted existing claim ...` if the claim was already
   broadcast before the kill).
5. Poll `GET /ipfs/claim-status/$CID2` until `settled`. The `paymentTxid` must
   be **identical** to the one from the 202, and `claimTxid` must be new.
6. On chain, confirm the stager wallet has only **one** funding tx for that
   payment (boot recovery must not re-fund). A second claim tx is possible in
   the narrow crash-between-broadcast-and-markSettled window if adoption
   cannot see the claim yet; that is a known, documented risk (fees only, no
   double USDC), not a canary failure unless it happens without a crash.

Also check recovery expiry behavior (optional, non-destructive): a
`claim_pending` record older than the pending-claim TTL is *not* re-claimed;
recovery logs `async claim recovery expired ...` and marks it
`status: 'failed'` with `failurePhase: 'claim'` and
`lastError: 'pending claim expired across restart'`.

## Step 6 — Verify ledger states

Ledger collection is `x402settlements` (Mongoose model `x402Settlement`).
Inspect the records for the canary CIDs:

```js
// mongosh "$MONGO_URL"
db.x402settlements.find(
  { cid: { $in: ["<CID>", "<CID2>"] } },
  { reference: 1, status: 1, consumed: 1, cid: 1, paymentTxid: 1,
    claimTxid: 1, failurePhase: 1, lastError: 1, claimPendingAt: 1,
    settledAt: 1, consumedAt: 1, events: 1 }
).sort({ createdAt: -1 }).pretty()
```

Expected for each successful canary payment:

- `status`: `settled`.
- `consumed`: `true`, `consumedAt` set.
- `paymentTxid`: matches the 202 body.
- `claimTxid`: matches `GET /ipfs/claim-status/:cid` and the pin-service.
- `claimPendingAt`: set (audit of when the pending state was entered).
- `settledAt`: set.
- `failurePhase`: `null`, `lastError`: `null`.
- `events` array includes `verify`, `claim_pending`, and `settled` entries in
  that order (with the funding `paymentTxid` on `claim_pending` and the
  `claimTxid` on `settled`).
- Exactly **one** record per payment reference (the unique `reference` index
  enforces replay protection).

Also confirm no record was created by the unpaid re-POST in Step 4 (same
single record, no new `reference`).

### Optional — forced claim-failure path

Only on a disposable test deployment (it deliberately fails a funded claim):

1. Set `X402_CLAIM_RETRY_ATTEMPTS=1` and, if possible, force the pin-claim
   call to fail (e.g. point `PIN_SERVICE_URL` at an invalid/unreachable host
   after upload, or break claim broadcast in the test env).
2. Paid pin returns 202 (funding tx broadcast, USDC settles) and the background
   claim exhausts. Expect the loud log:
   `[x402] async claim exhausted cid=... reference=... paymentTxid=...`
3. `GET /ipfs/claim-status/:cid` returns
   `{ status: "failed", cid, paymentTxid, error: "<message only>" }`.
4. Ledger record: `status: 'failed'`, `consumed: true` (kept), `consumedAt`
   preserved, `failurePhase: 'claim'`, `paymentTxid` preserved, `lastError` set.
5. Re-POST `{cid, filename}` without payment: 200 with
   `claimPending: true` and `claimFailed: true` — **no second USDC charge**.
   (Reserve/check guards reject reuse of a `failed` record with
   `consumed: true` / `failurePhase: 'claim'`.)
6. Operator recovery: re-run `POST /ipfs/createPinClaim` with the stored
   `paymentTxid` to publish the claim; `claim-status` then reports `settled`.

## Rollback

The flag is the only switch. If anything fails:

1. Restart the stager with `X402_ASYNC_CLAIM=false` (the default is now on, so
   the env var must be set explicitly).
2. Confirm startup log shows `[async claim: off]`.
3. Re-run `npm run canary:x402` to confirm the sync 200 path (with `claimTxid`)
   works again.

Notes on rollback:

- Flipping the flag off is safe and immediate: the sync path and its ledger
  semantics are unchanged, and flag-off never writes new `claim_pending`
  records.
- Existing `claim_pending` records are **not** recovered while the flag is off
  (`recoverPending()` only runs when the async flag is on). If you roll back
  with a `claim_pending` record outstanding, either re-enable the flag once to
  let recovery finish it, or resolve it manually with `POST /ipfs/createPinClaim`
  using the stored `paymentTxid`.
- No data migration or schema rollback is needed; the new ledger fields/status
  are additive.
- If the rollback is due to the settle-at-202 path, keep the nginx proxy
  timeout at 600 s (do not lower it) until the issue is fixed and the canary
  re-run passes.

## Pass / fail criteria

The canary **passes** only if all of the following hold:

1. **Flag-off parity (Step 0)**: `[async claim: off]`, `npm run canary:x402`
   exits 0, paid retry is 200 with `paymentTxid` + `claimTxid`, no `claimPending`.
2. **202 shape (Step 2)**: paid pin returns 202 with `claimPending: true`,
   `cid`, `paymentTxid` (64-hex), `x402`, and a `PAYMENT-RESPONSE` settlement
   header; no `claimTxid` in the 202 body; timing log shows `claim=0 settle=0`.
3. **Settlement ordering**: USDC settles only on the 202 (funding tx already
   broadcast). An unpaid or failing request (4xx/422) never settles USDC and is
   never recorded as `claim_pending`.
4. **Poll to settled (Step 3)**: `GET /ipfs/claim-status/:cid` transitions
   `pending` -> `settled` within the expected window, with the same
   `paymentTxid` and a valid `claimTxid`; pin-service `pin-status` confirms
   `dataPinned: true, validClaim: true`.
5. **Dedupe (Step 4)**: re-POST without payment returns 200
   `claimPending`/`alreadyPinned` with no `PAYMENT-*` headers, and no second
   BCH funding tx or USDC charge.
6. **Boot recovery (Step 5)**: after a kill during the pending window, restart
   logs `[x402] async claim recovery resuming ...`, reuses the stored
   `paymentTxid` (no re-fund), and settles with a `claimTxid`.
7. **Ledger consistency (Step 6)**: every canary payment has one record,
   `status: 'settled'`, `consumed: true`, `claimPendingAt`/`settledAt` set,
   `events` order `verify` -> `claim_pending` -> `settled`, and no stray
   records from unpaid re-POSTs.
8. **Rollback works**: flipping the flag off restores the sync 200 path and
   stops the async behavior.
9. No unexpected errors in the stager logs (especially no
   `async claim exhausted`, `async claim broadcast but markSettled failed`, or
   `async claim recovery failed` lines) during the happy-path steps.

The canary **fails** (do not flip the default) if any of the above is missing
or if any of these occurs on the happy path:

- 202 without `PAYMENT-RESPONSE`, or USDC settled on a 4xx/422 response.
- 202 before a `paymentTxid` exists, or a `claim_pending`/`settled` ledger
  record missing its `paymentTxid`.
- `claim-status` stuck at `pending` past the pending-claim TTL, or reporting
  `settled` without a `claimTxid`.
- Re-POST charging a second time or returning a 402 for an already-pending /
  already-pinned CID.
- Boot recovery broadcasting a second funding tx for the same payment, or
  failing to resume a non-expired `claim_pending` record.
- Flag-off deployment producing a different sync response than before
  (missing `claimTxid`, different status code, or new `claimPending` field).
