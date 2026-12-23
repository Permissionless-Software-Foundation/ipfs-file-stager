// Smoke test: pin_status against a known CID, then a live pin of a tiny file.
//   node test/smoke.mjs status <cid>
//   node test/smoke.mjs pin           (spends the quote, capped by X402_MAX_ATOMIC)
import { readFileSync, writeFileSync } from 'node:fs'
import { claimStatus, upload, quote, payAndClaim } from '../src/server.mjs'

const mode = process.argv[2] || 'status'

if (mode === 'status') {
  // Default is an x402-tracked CID that has settled, so a healthy run prints a receipt.
  const cid = process.argv[3] || 'bafkreiethms6c3kyjtoncjjefsoussyto23gxyqwl56a24wfvjdrs5gpey'
  const state = await claimStatus(cid)
  if (state.status === 'not_found') {
    console.log(`No x402 ledger record for this CID (${cid}). It may have been pinned through the BCH rail, which this endpoint doesn't track; see skill.md.`)
  } else {
    console.log(JSON.stringify(state, null, 2))
  }
} else if (mode === 'pin') {
  const p = '/tmp/mcp-smoke.txt'
  writeFileSync(p, `psffpp-x402-mcp smoke test ${new Date().toISOString()}\n`)
  const bytes = readFileSync(p)
  const label = 'mcp-smoke.txt'
  const cid = await upload(bytes, label)
  console.log('cid:', cid)
  const q = await quote(cid, label)
  console.log('quote:', q.status, q.accept && { amount: q.accept.amount, timeout: q.accept.maxTimeoutSeconds })
  if (q.status !== 402) throw new Error('no 402')
  const paid = await payAndClaim(cid, label, q.required)
  console.log('paid:', paid.status, JSON.stringify(paid.body), 'settlement:', JSON.stringify(paid.settlement))
} else {
  console.error('usage: node test/smoke.mjs [status <cid> | pin]')
  process.exit(2)
}
