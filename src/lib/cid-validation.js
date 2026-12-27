/*
  CID validation helper for the public GET /ipfs/download/:cid route.

  Only two shapes are accepted. This also guarantees that the upstream URLs
  built from a CID (local Helia, pin-service, Lighthouse gateway) contain no
  path or URL trickery: there is no SSRF surface.

  - CIDv0: base58btc multihash, 46 chars, always starts with 'Qm'.
  - CIDv1: lowercase base32 multibase ('b' prefix), with sane length bounds
    (a typical CIDv1 base32 CID is >= 59 chars).
*/

const CIDV0_RE = /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/
const CIDV1_BASE32_RE = /^b[a-z2-7]+$/
const CIDV1_MIN_LENGTH = 32
const CIDV1_MAX_LENGTH = 128

export function isValidCid (cid) {
  if (typeof cid !== 'string') return false
  if (CIDV0_RE.test(cid)) return true
  if (cid.length < CIDV1_MIN_LENGTH || cid.length > CIDV1_MAX_LENGTH) return false
  return CIDV1_BASE32_RE.test(cid)
}

export default isValidCid
