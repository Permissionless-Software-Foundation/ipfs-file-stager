# Failure modes — field notes

What has actually gone wrong in production, how it looks from a client, and what to do
about it. Written after 2026-12-23, when a day of real paid pins produced the failure
modes below. `skill.md` is the contract; this file is the experience.

## 1. A paid call can return "unknown"

**Symptom:** the paid `POST /ipfs/generatePinClaim` returns a 5xx (e.g. 504 after ~130 s,
or a fast 502) or the connection drops/resets *after* the `PAYMENT-SIGNATURE` header was
sent.

**Why it is ambiguous:** once the signature is sent, "the server rejected it" and "we
never heard back" are indistinguishable — either can hide a settlement at the
facilitator. A 502 in particular can sit in front of a payment that settled.

**Do:** treat both as *state unknown*. Call `GET /ipfs/claim-status/<cid>` (then the payer
balance if you want) before retrying. Never re-POST the payment on a connection error.
The ledger is idempotent per (cid, payment reference): re-POSTing `{cid, filename}`
*without* a payment header returns the existing `paymentTxid`/`claimTxid` (dedupe TTL
~2 h), and a replay of a settled payment reference is rejected with 402.

**In the MCP server:** `pin_file` returns `payment_state: "unknown"` with the `cid` and a
"call pin_status before retrying; do not pin again" note instead of throwing.

## 2. A claim can be `pending` for 30–40 minutes

**Symptom:** `claim-status` answers `pending` for a long time after the payment settled.

**Why:** BCH blocks average 10 minutes but a block can run long. On 2026-12-23 blocks came
19:00:22, 19:20:07 and 19:57:31 UTC — a 37-minute gap — and two independent claims both
confirmed in that last block, ~33 minutes after broadcast. It was the chain, not the fee.

**Do:** keep polling `claim-status` / `pin_status`; do not re-pin. The claim transaction
continues in the background regardless of whether the client is still watching. The MCP
server polls for ~3 minutes (`PSFFPP_POLL_TRIES × PSFFPP_POLL_MS`) and then returns the
last state it saw — the `claim_pending_reason` says so.

## 3. `settled` is not `dataPinned` — the pin has two stages

**Symptom:** `claim-status` says `settled` with a `claimTxid`, but a fetch of the bytes
hangs (0 bytes, not a 404).

**Why:** the claim transaction being on-chain only proves the *claim*. The pin service
then **downloads the bytes** in a second stage. Two 2026-12-23 runs bound the timing: the
clean path was **~4 minutes** (`dataPinned: true` ~4 min after upload, `downloadTries: 0`);
when the first download failed it was **18 minutes** from `settled` (20:46:12Z) to
`dataPinned: true` (21:04:53Z) with a ~10-minute backoff (`downloadTries: 1`,
`nextRetryAt` 10 min later).

**And it cuts both ways — fetchability and pin state are separate observations.** The
consumer can serve the bytes from the staging node **before any pin exists** (observed at
T+~2 min on the 1.22.2 run while the pin record still said nothing), and the same endpoint
can **hang with 0 bytes after a claim has settled** (the 1.22.1 run). So a successful fetch
does not prove a pin, and a hanging fetch does not prove its absence.

**Do:** check `pin-status` (`dataPinned`, `downloadTries`, `nextRetryAt`, `fileSize`) before
fetching, give the fetch a timeout while the download is pending, and wait for `nextRetryAt`
rather than re-pinning. Only `dataPinned: true` proves the pin; a fetch proves
retrievability from *that* endpoint, not durability.

## 4. A 404 can mean "that route isn't here"

**Symptom:** `GET https://file-hosting.cashstack.nl/ipfs/download/<cid>` → 404 "Not Found"
even for a pinned CID.

**Why:** the x402 stager does not serve `/ipfs/download/<cid>`; that route lives on the
consumer instance (`https://free-bch.fullstack.cash/ipfs/download/<cid>`, 200) and on IPFS
gateways. A 404 on the wrong host says nothing about the pin. Check `claim-status` and
`pin-status` before concluding anything about a CID.

## 5. Upload wedge (helia `addFile`)

**Symptom:** `POST /ipfs/upload` hangs — request body fully sent, **zero bytes back**, for
minutes. Log shows `File <name> with size <n> bytes recieved.` and then nothing; the
process is alive, ports bound, pubsub still churning. Observed 2026-12-23 ~20:00Z on prod
with a 27-byte upload; not size-triggered.

**Do (operator):** kill the stager process and start a fresh one — the bare-node playbook
is full process kill + restart (boot ~80 s to listen). It is *not* an OOM: kernel logs
are clean, RSS was ~188 MB. Clients see a hang first, then 502s (0.16–0.25 s, `connect()
refused`) during the restart gap. Watch the first upload after a restart — if the wedge
recurs there, it points at one object rather than a leak.

**In the MCP server:** every request has an explicit deadline (upload 60 s, quote 30 s,
paid POST 120 s, claim-status 15 s), so a wedge fails fast instead of stalling a tool call
for the 300 s undici default.

## 6. Pin-service heap OOM

**Symptom:** `file-service` container restarts; `docker inspect` shows
`RestartCount 1`, exit code **134** (SIGABRT). Logs: `FATAL ERROR: Reached heap limit
Allocation failed - JavaScript heap out of memory`. Observed on chris-node 2026-12-23
05:24:55Z.

**Why:** the container has `mem_limit: 1000mb`; Node heap growth hit the limit. Not a
kernel OOM (dmesg clean, host had 19 GB free). Docker auto-restarted it and it recovered
(`RSS ~207 MB / 1000 MB` after restart).

**Do:** no action if it recovers — watch RSS; bump `mem_limit` (e.g. 2000mb) for margin;
if it recurs, it's a leak to chase.

## 7. Misconfigured wallet publishes before it fails (fixed in MCP 1.22.2)

**Symptom:** a client with no/mis-set wallet key uploads the file (publishing it
irreversibly) and only then fails on the payment step.

**Do:** resolve the payer *before* uploading. The MCP server now calls `payer()` before
`upload()` and reports `no wallet key at <path> … nothing was uploaded or paid`.

## 8. npm registry visibility lags a few minutes after publish (not an approval gate)

**Symptom:** right after Jenkins publishes a new version of `psffpp-x402-mcp`, `npm view`
(or the registry) still shows the previous version as `dist-tags.latest` — or, for a brand
new package name, only `0.0.0-stage` ("Temporary package placeholder for staged
publishing") with the CLI message "Your package is being processed and may take a few
minutes to become available".

**Why:** npm processes new publishes asynchronously. Measured 2026-12-23 (Jenkins publish →
registry availability): **+5:09** (1.22.0), **+3:09** (1.22.1), **+1:37** (1.22.2), with
`latest` moving on its own. The `0.0.0-stage` placeholder is part of that processing — it is
**not** the opt-in `npm stage publish` approval flow (which does need a maintainer's 2FA
approval). "npm publishes are instant" and "npm publishes need a human" are both wrong.

**Do:** wait a few minutes and re-check. Gate on **`dist-tags.latest == <version>`** (plus
`versions` containing it) — not on `npm view <pkg> version`, which can report the new
version while `latest` still resolves to the placeholder. npm's local cache can also serve a
stale packument briefly; `--prefer-online` refreshes it.
