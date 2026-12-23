// Smoke test: pin_status against a known CID, then a live pin of a tiny file.
//   node test/smoke.mjs status <cid>
//   node test/smoke.mjs pin           (spends the quote, capped by X402_MAX_ATOMIC)
import { readFileSync, writeFileSync } from 'node:fs'
import { claimStatus, upload, quote, payAndClaim } from '../src/server.mjs'

const mode = process.argv[2] || 'status'

if (mode === 'status') {
  const cid = process.argv[3] || 'bafkreiaaxnymbaupc4weo3ho45ioxz25rjxa36opaloyp23vvv6lsh43im'
  console.log(JSON.stringify(await claimStatus(cid), null, 2))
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
