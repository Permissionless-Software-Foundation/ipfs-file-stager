/*
  Unit tests for src/lib/cid-validation.js.
*/

// Public npm libraries
import { assert } from 'chai'

// Unit under test (uut)
import { isValidCid } from '../../../src/lib/cid-validation.js'

const CIDV0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG'
const CIDV1 = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'

describe('#cid-validation', () => {
  it('accepts a CIDv0', () => {
    assert.isTrue(isValidCid(CIDV0))
  })

  it('accepts a CIDv1 base32 CID', () => {
    assert.isTrue(isValidCid(CIDV1))
  })

  it('rejects non-strings', () => {
    assert.isFalse(isValidCid(undefined))
    assert.isFalse(isValidCid(null))
    assert.isFalse(isValidCid(123))
    assert.isFalse(isValidCid({}))
  })

  it('rejects a CIDv0 with an invalid character or length', () => {
    assert.isFalse(isValidCid('QmTooShort'))
    assert.isFalse(isValidCid('Qm' + '0'.repeat(44)))
  })

  it('rejects path and URL tricks', () => {
    assert.isFalse(isValidCid('../etc/passwd'))
    assert.isFalse(isValidCid('http://evil.example/ipfs/x'))
    assert.isFalse(isValidCid('bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m/../../x'))
  })

  it('rejects a CIDv1 that is too short or too long', () => {
    assert.isFalse(isValidCid('b' + 'a'.repeat(20)))
    assert.isFalse(isValidCid('b' + 'a'.repeat(200)))
  })

  it('rejects an uppercase or non-base32 CIDv1', () => {
    assert.isFalse(isValidCid('BAFYBEIFX7YEB55ARMCSXWWITKYMGA5XF53DXIARYKMS3YGQIC223W5SK3M'))
    assert.isFalse(isValidCid('z' + 'a'.repeat(60)))
  })
})
