#!/usr/bin/env node
/* eslint-disable camelcase -- MCP tool parameter names are snake_case in the public schema */
/**
 * psffpp-x402-mcp — MCP server for pinning files to PSFFPP through an x402
 * (USDC on Base) file-hosting endpoint.
 *
 * Two tools, deliberately:
 *   pin_file    upload -> 402 quote -> pay -> 202 claim -> poll claim-status
 *   pin_status  claim state, pin availability and the retrieval URL for a CID
 *
 * Semantics live in ../../skill.md of the service this talks to. If the two
 * ever disagree, skill.md wins: it is the document a directory reviewer reads.
 *
 * ── Environment ────────────────────────────────────────────────────────────
 *   PSFFPP_X402_BASE_URL   default https://file-hosting.cashstack.nl
 *   PSFFPP_RETRIEVAL_BASE_URL  base of the consumer instance that serves
 *                          GET /ipfs/download/<cid> (default https://free-bch.fullstack.cash)
 *   PSFFPP_PIN_SERVICE_URL base for the pin-status lookup (default: RETRIEVAL_BASE)
 *   X402_KEY_FILE          path to a 0600 file holding the EVM private key
 *   X402_PRIVATE_KEY       alternatively, the key itself (env)
 *   X402_MAX_ATOMIC        refuse to pay more than this (default 20000 = $0.02)
 *   X402_NETWORK           default eip155:8453 (Base mainnet)
 *   PSFFPP_UPLOAD_TIMEOUT_MS        default 60000
 *   PSFFPP_QUOTE_TIMEOUT_MS         default 30000
 *   PSFFPP_PAY_TIMEOUT_MS           default 120000 (paid POST; cold calls can take ~1 min)
 *   PSFFPP_CLAIM_STATUS_TIMEOUT_MS  default 15000
 *   PSFFPP_PIN_STATUS_TIMEOUT_MS    default 15000 (optional pin-status lookup)
 *   PSFFPP_CLAIM_MAX_CONSECUTIVE_ERRORS  default 3 (consecutive lookup errors before 'unknown')
 *
 * The server never prints the key and never pays above the cap. Files are
 * PUBLIC the moment upload returns a CID — payment buys pinning, not
 * confidentiality.
 */
import { readFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { x402Client as X402Client, x402HTTPClient as X402HTTPClient } from '@x402/core/client'
import { registerExactEvmScheme } from '@x402/evm/exact/client'
import { privateKeyToAccount } from 'viem/accounts'

const BASE_URL = (process.env.PSFFPP_X402_BASE_URL || 'https://file-hosting.cashstack.nl').replace(/\/+$/, '')
// The x402 stager has no download route; the consumer instance serves /ipfs/download/<cid>.
const RETRIEVAL_BASE = (process.env.PSFFPP_RETRIEVAL_BASE_URL || 'https://free-bch.fullstack.cash').replace(/\/+$/, '')
const retrievalUrl = (cid) => `${RETRIEVAL_BASE}/ipfs/download/${cid}`
// The pin-status record lives on the consumer instance too (second stage: dataPinned).
const PIN_SERVICE_URL = (process.env.PSFFPP_PIN_SERVICE_URL || RETRIEVAL_BASE).replace(/\/+$/, '')
const NETWORK = process.env.X402_NETWORK || 'eip155:8453'
const MAX_ATOMIC = BigInt(process.env.X402_MAX_ATOMIC || '20000')
const POLL_MS = Number(process.env.PSFFPP_POLL_MS || 2000)
const POLL_TRIES = Number(process.env.PSFFPP_POLL_TRIES || 90)
const UPLOAD_TIMEOUT_MS = Number(process.env.PSFFPP_UPLOAD_TIMEOUT_MS || 60000)
const QUOTE_TIMEOUT_MS = Number(process.env.PSFFPP_QUOTE_TIMEOUT_MS || 30000)
const PAY_TIMEOUT_MS = Number(process.env.PSFFPP_PAY_TIMEOUT_MS || 120000)
const CLAIM_STATUS_TIMEOUT_MS = Number(process.env.PSFFPP_CLAIM_STATUS_TIMEOUT_MS || 15000)
const PIN_STATUS_TIMEOUT_MS = Number(process.env.PSFFPP_PIN_STATUS_TIMEOUT_MS || 15000)
const CLAIM_MAX_CONSECUTIVE_ERRORS = Number(process.env.PSFFPP_CLAIM_MAX_CONSECUTIVE_ERRORS || 3)

function pollWindowLabel () {
  const seconds = Math.round((POLL_TRIES * POLL_MS) / 1000)
  return seconds >= 60 ? `${Math.round(seconds / 60)} minutes` : `${seconds} seconds`
}

// fetch with an explicit deadline: undici defaults to 300 s, which would let a wedged
// upstream (e.g. the helia addFile hang) stall a tool call for minutes.
async function fetchWithTimeout (url, opts, ms, label) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) })
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`${label} timed out after ${ms} ms`)
    }
    throw e
  }
}

// ── wallet ──────────────────────────────────────────────────────────────────
let _payer = null
async function payer () {
  if (_payer) return _payer
  let key = process.env.X402_PRIVATE_KEY
  if (!key) {
    const file = process.env.X402_KEY_FILE || `${process.env.HOME}/.config/psffpp-x402/key`
    try {
      key = (await readFile(file, 'utf8')).trim()
    } catch (e) {
      throw new Error(`no wallet key at ${file} (${e.code || e.message}); set X402_KEY_FILE or X402_PRIVATE_KEY — nothing was uploaded or paid`)
    }
  }
  if (!key) throw new Error('no EVM key: set X402_KEY_FILE or X402_PRIVATE_KEY — nothing was uploaded or paid')
  const account = privateKeyToAccount(key.startsWith('0x') ? key : `0x${key}`)
  const core = new X402Client()
  registerExactEvmScheme(core, { signer: account })
  _payer = { address: account.address, http: new X402HTTPClient(core) }
  return _payer
}

// ── http helpers ───────────────────────────────────────────────────────────
async function upload (bytes, filename) {
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), filename)
  const res = await fetchWithTimeout(`${BASE_URL}/ipfs/upload`, { method: 'POST', body: form }, UPLOAD_TIMEOUT_MS, 'upload')
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }
  if (!res.ok || !json?.cid) {
    throw new Error(`upload failed: HTTP ${res.status} ${text.slice(0, 300)}`)
  }
  return json.cid
}

async function quote (cid, filename, sizeInMb) {
  const body = JSON.stringify(sizeInMb ? { cid, filename, sizeInMb } : { cid, filename })
  const res = await fetchWithTimeout(`${BASE_URL}/ipfs/generatePinClaim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body
  }, QUOTE_TIMEOUT_MS, 'quote')
  const text = await res.text()
  const header = res.headers.get('payment-required')

  if (res.status === 402 && header) {
    const required = JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
    const accept = (required.accepts || [])[0] || {}
    return { status: res.status, required, accept, text }
  }

  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: res.status, json, text }
}

async function payAndClaim (cid, filename, required) {
  const { http } = await payer()
  // Narrow to the single selected accept so the client signs exactly that one.
  const accept = (required.accepts || [])[0]
  if (!accept) throw new Error('402 carried no accepts[] entry')
  const payment = await http.createPaymentPayload({ ...required, accepts: [accept] })
  const headers = http.encodePaymentSignatureHeader(payment)

  const res = await fetchWithTimeout(`${BASE_URL}/ipfs/generatePinClaim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ cid, filename })
  }, PAY_TIMEOUT_MS, 'paid request')
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON */ }

  const settleHeader = res.headers.get('payment-response')
  let settlement = null
  if (settleHeader) {
    try { settlement = JSON.parse(Buffer.from(settleHeader, 'base64').toString('utf8')) } catch { settlement = settleHeader }
  }

  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`paid request failed: HTTP ${res.status} ${text.slice(0, 400)}`)
  }
  return { status: res.status, body: json, settlement }
}

async function claimStatus (cid) {
  const res = await fetchWithTimeout(`${BASE_URL}/ipfs/claim-status/${encodeURIComponent(cid)}`, {}, CLAIM_STATUS_TIMEOUT_MS, 'claim-status lookup')
  if (res.status === 404) return { status: 'not_found' }
  const text = await res.text()
  try { return JSON.parse(text) } catch { return { status: 'unparsed', body: text.slice(0, 300) } }
}

async function waitForClaim (cid) {
  // A claim-status error is ignorance, not failure: keep polling through a flaky minute
  // and only give up after several consecutive lookup errors.
  let consecutiveErrors = 0
  for (let i = 0; i < POLL_TRIES; i++) {
    try {
      const state = await claimStatus(cid)
      consecutiveErrors = 0
      if (state.status && state.status !== 'not_found' && state.status !== 'pending') return state
    } catch (e) {
      consecutiveErrors++
      if (consecutiveErrors >= CLAIM_MAX_CONSECUTIVE_ERRORS) {
        return { status: 'unknown', error: `${consecutiveErrors} consecutive claim-status calls failed (last: ${e.message})` }
      }
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
  try {
    return await claimStatus(cid)
  } catch (e) {
    return { status: 'unknown', error: `claim-status lookup failed (${e.message})` }
  }
}

// ── tools ──────────────────────────────────────────────────────────────────
const server = new McpServer({ name: 'psffpp-x402', version: '0.1.0' })

const PUBLIC_NOTE =
  'Uploads are PUBLIC and irreversible the moment a CID is returned; payment buys pinning, not confidentiality. ' +
  'A pin claim commits to at least one year of storage per claim.'

server.tool(
  'pin_file',
  'Pin a file to PSFFPP via an x402 (USDC on Base) endpoint, and return the on-chain receipt. ' +
  'Flow: upload -> 402 quote -> pay -> 202 claimPending -> poll claim-status. ' +
  'The receipt is a BCH claim transaction whose OP_RETURN carries the payment txid and the CID, ' +
  'verifiable on any BCH explorer without contacting the operator. ' +
  PUBLIC_NOTE,
  {
    path: z.string().optional().describe('Absolute path of a local file to pin.'),
    content_base64: z.string().optional().describe('File bytes as base64, for callers with no filesystem access.'),
    filename: z.string().optional().describe('Label recorded in the claim and published on-chain permanently. Use a neutral label or a hash, never an internal path or client name.'),
    max_atomic: z.string().optional().describe('Hard cap in USDC atomic units (1e-6). Defaults to X402_MAX_ATOMIC (20000 = $0.02).')
  },
  async ({ path, content_base64, filename, max_atomic }) => {
    if (!content_base64 && !path) throw new Error('give either path or content_base64')
    // Resolve the wallet BEFORE uploading: upload publishes the bytes irreversibly,
    // so a missing or unreadable key must fail before anything becomes public.
    await payer()
    const bytes = content_base64
      ? Buffer.from(content_base64, 'base64')
      : await readFile(resolve(path))
    const label = filename || (path ? basename(path) : 'blob.bin')
    const cap = BigInt(max_atomic || MAX_ATOMIC.toString())

    const cid = await upload(bytes, label)
    const q = await quote(cid, label)
    if (q.status !== 402 || !q.required) {
      throw new Error(`expected 402 with payment terms, got HTTP ${q.status}: ${q.text?.slice(0, 300)}`)
    }
    const amount = BigInt(q.accept.amount || '0')
    if (amount > cap) {
      throw new Error(`quote ${amount} atomic exceeds cap ${cap}; nothing was paid and nothing was claimed`)
    }

    let paid
    try {
      paid = await payAndClaim(cid, label, q.required)
    } catch (e) {
      // The upload succeeded and the payment may have settled (e.g. a gateway timeout
      // after broadcast). Never let the caller lose the CID and pay a second time.
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            cid,
            filename: label,
            bytes: bytes.length,
            paid_atomic: amount.toString(),
            payment_state: 'unknown',
            error: String(e.message || e),
            retrieval_url: retrievalUrl(cid),
            note: 'the upload succeeded and the payment may have settled — call pin_status for this CID before retrying; do not pin again'
          }, null, 2)
        }]
      }
    }

    let claim
    try {
      claim = await waitForClaim(cid)
    } catch (e) {
      claim = { status: 'unknown', error: String(e.message || e) }
    }

    let claimPendingReason
    if (claim.status === 'pending') {
      claimPendingReason = `claim broadcast, not yet mined (BCH blocks average ~10 minutes; a 30–40 minute gap happens) — this tool polls for about ${pollWindowLabel()} (PSFFPP_POLL_TRIES × PSFFPP_POLL_MS) and then returns the last state it saw; call pin_status to keep checking`
    } else if (claim.status === 'unknown') {
      claimPendingReason = `${claim.error} — the claim may still be pending; re-check with pin_status; do not pin again`
    } else if (paid.body?.claimPending && claim.status === 'not_found') {
      claimPendingReason = 'the payment was accepted (202) but the ledger has no record yet — re-check with pin_status in a minute'
    }

    const result = {
      cid,
      filename: label,
      bytes: bytes.length,
      paid_atomic: amount.toString(),
      paid_usdc: (Number(amount) / 1e6).toFixed(6),
      settlement: paid.settlement,
      claim_pending: Boolean(paid.body?.claimPending),
      payment_txid: paid.body?.paymentTxid || claim.paymentTxid || null,
      claim_txid: paid.body?.claimTxid || claim.claimTxid || null,
      claim_status: claim.status || null,
      claim_pending_reason: claimPendingReason,
      retrieval_url: retrievalUrl(cid),
      verify: 'claim OP_RETURN = <marker 0x00510000> <paymentTxid> <CID> <filename>; it spends the pool payment output',
      note: 'a receipt proves the claim and its term, not that the bytes are retrievable now — fetch and hash to check'
    }
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  }
)

server.tool(
  'pin_status',
  'Report the state of a CID in both stages: the claim (claim-status: pending/settled + claimTxid) and availability (pin-status: data_pinned, download_tries, file_size, next_retry_at, valid_claim). Settled only means the claim is on-chain — the pin service downloads the bytes afterwards (a failed download retries after ~10 minutes). valid_claim null = not yet evaluated (only false means rejected); availability null = the pin-service lookup failed — see pin for the error and retry, it says nothing about the pin. Read-only and free.',
  { cid: z.string().describe('IPFS CID to look up.') },
  async ({ cid }) => {
    const claim = await claimStatus(cid)
    let pin = null
    try {
      const res = await fetchWithTimeout(`${PIN_SERVICE_URL}/ipfs/pin-status/${cid}`, {}, PIN_STATUS_TIMEOUT_MS, 'pin-status lookup')
      pin = res.ok ? await res.json() : { http_status: res.status }
    } catch (e) { pin = { error: String(e.message || e) } }
    const availability = pin && !pin.error && !pin.http_status
      ? {
          data_pinned: pin.dataPinned ?? null,
          valid_claim: pin.validClaim ?? null,
          download_tries: pin.downloadTries ?? null,
          file_size: pin.fileSize ?? null,
          last_download_attempt: pin.lastDownloadAttempt ? new Date(pin.lastDownloadAttempt).toISOString() : null,
          next_retry_at: pin.nextRetryAt ? new Date(pin.nextRetryAt).toISOString() : null,
          sats_paid: pin.satsPaid ?? null,
          epoch_sats_per_mb: pin.epochSatsPerMb ?? null,
          payment_kind: pin.paymentKind ?? null
        }
      : null
    const out = {
      cid,
      claim,
      availability,
      pin,
      retrieval_url: retrievalUrl(cid),
      note: 'two stages: claim settled means the claim is on-chain; availability is the pin service downloading the bytes — data_pinned false with next_retry_at means it is queued/retrying (clean path ~4 min; a failed download backs off ~10 min). Only data_pinned true proves the pin: a fetch can succeed from the staging node before any pin exists, and can hang after a claim settles — it proves retrievability from that endpoint, not durability. valid_claim null = not evaluated yet, only false = rejected; availability null = pin-status lookup failed (see pin).'
    }
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }
  }
)

// ── run ────────────────────────────────────────────────────────────────────
async function main () {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  const p = await payer().catch(() => null)
  console.error(`psffpp-x402-mcp: base=${BASE_URL} network=${NETWORK} cap=${MAX_ATOMIC} atomic payer=${p ? p.address : 'KEY MISSING'}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('fatal:', e.message); process.exit(1) })
}

export { upload, quote, payAndClaim, claimStatus, waitForClaim }
