/* eslint-env mocha */
import { assert } from 'chai'

import {
  createQuoteStore,
  defaultQuoteStore,
  DEFAULT_QUOTE_TTL_MS,
  DEFAULT_QUOTE_MAX_ENTRIES
} from '../../../../src/lib/x402/quote-store.js'

const CID = 'bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m'
const OTHER_CID = 'bafybeiajaoslkqayf4neju6tjywgmnsobdho5kfoerh6e3ry2jj46x64ce'

describe('#quote-store', () => {
  it('records and looks up a quote amount per CID', () => {
    const store = createQuoteStore()
    store.record(CID, '19843')

    const entry = store.lookup(CID)
    assert.isObject(entry)
    assert.equal(entry.amountAtomic, '19843')
    assert.isNumber(entry.ts)
    assert.isNull(store.lookup(OTHER_CID), 'must not return a quote for a different CID')
  })

  it('normalizes numeric amounts to a decimal string', () => {
    const store = createQuoteStore()
    store.record(CID, 19843)
    assert.equal(store.lookup(CID).amountAtomic, '19843')
  })

  it('ignores unusable CIDs and amounts', () => {
    const store = createQuoteStore()
    store.record('', '19843')
    store.record(CID, 'not-a-number')
    store.record(CID, '0')
    store.record(CID, null)
    assert.equal(store.size(), 0)
    assert.isNull(store.lookup(CID))
  })

  it('expires a quote after the TTL', () => {
    let now = 1000
    const store = createQuoteStore({ ttlMs: 60000, nowFn: () => now })
    store.record(CID, '19843')

    now += 59999
    assert.equal(store.lookup(CID).amountAtomic, '19843')

    now += 1
    assert.isNull(store.lookup(CID), 'expired quote must not be returned')
    assert.equal(store.size(), 0, 'expired record is removed on lookup')
  })

  it('bounds the store to maxEntries, evicting the oldest quote', () => {
    const store = createQuoteStore({ maxEntries: 2 })
    store.record('cid-1', '100')
    store.record('cid-2', '200')
    store.record('cid-3', '300')

    assert.equal(store.size(), 2)
    assert.isNull(store.lookup('cid-1'))
    assert.equal(store.lookup('cid-2').amountAtomic, '200')
    assert.equal(store.lookup('cid-3').amountAtomic, '300')
  })

  it('can be cleared (test isolation)', () => {
    const store = createQuoteStore()
    store.record(CID, '19843')
    store.clear()
    assert.isNull(store.lookup(CID))
    assert.equal(store.size(), 0)
  })

  it('exports a bounded default singleton with a 10-15 minute TTL', () => {
    assert.instanceOf(defaultQuoteStore, Object)
    assert.isFunction(defaultQuoteStore.record)
    assert.equal(defaultQuoteStore.ttlMs, DEFAULT_QUOTE_TTL_MS)
    assert.equal(defaultQuoteStore.maxEntries, DEFAULT_QUOTE_MAX_ENTRIES)
    assert.isAtLeast(DEFAULT_QUOTE_TTL_MS, 10 * 60 * 1000)
    assert.isAtMost(DEFAULT_QUOTE_TTL_MS, 15 * 60 * 1000)
  })
})
