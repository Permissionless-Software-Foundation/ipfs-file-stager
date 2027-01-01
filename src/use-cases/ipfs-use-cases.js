/*
  Use case library for working with IPFS.

  BCH payments follow PS010 v2.0.0, Phase 1: the pin-service is the only source
  of the payout address and the sats/MB rate, the user pays sats directly to
  that payout address, and this app publishes the Pin Claim with the payment
  txid in field 2 of the OP_RETURN. There is no per-payment key pair, no WIF at
  rest, no sweep, and no PSF token burn.
*/

// Global npm libraries
// import { exporter } from 'ipfs-unixfs-exporter'
import fs from 'fs'
import path from 'path'
import { Readable } from 'stream'
import axios from 'axios'
import PSFFPP from 'psffpp'
import { CID } from 'multiformats/cid'

// Local libraries
// import wlogger from '../adapters/wlogger.js'
import config from '../../config/index.js'
import { PricingProvider } from './pricing-provider.js'
import { SettlementLedger } from './settlement-ledger.js'
import { X402ClaimRunner } from './x402-claim-runner.js'
import {
  validatePaymentCoversQuote,
  paymentRequiredError
} from '../lib/x402/payment-header.js'
import { getPaymentReference } from '../lib/x402/payment-reference.js'
import { getPaymentFacilitator } from '../lib/x402/facilitator-attribution.js'
import { computeRequiredUsdcAtomic, minUsdcAtomic } from '../lib/x402/quote.js'
import { defaultQuoteStore } from '../lib/x402/quote-store.js'
import { isValidCid } from '../lib/cid-validation.js'
import { derivePinStatus } from '../lib/pin-status.js'

// Maximum file size accepted by the stager (same bound as upload()).
const MAX_FILE_SIZE_BYTES = 100000000

// Timeout (ms) for the upstream tiers (pin-service, Lighthouse gateway) of the
// free thin-proxy download route. Covers connect + response headers; once the
// stream is handed back there is no further axios timeout.
const DOWNLOAD_PROXY_TIMEOUT_MS = 30000

// Uploaded CID -> size entries older than this are pruned on load/save, so the
// persisted staged-sizes file can not grow without bound.
const DEFAULT_CID_SIZES_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

// How long a settled settlement-ledger record (status settled + claimTxid) is
// treated as a broadcast-but-not-yet-confirmed pin claim for dedupe purposes.
// A claim older than this would long since be confirmed by the pin-service (so
// the pin-status path matches) or gone. Overridable via
// X402_PENDING_CLAIM_DEDUPE_TTL_MS / config.x402.pendingClaimDedupeTtlMs.
const DEFAULT_PENDING_CLAIM_DEDUPE_TTL_MS = 2 * 60 * 60 * 1000

// How long after a payment tx is observed on-chain (and before a pin record
// backed by it exists) GET /ipfs/pin-by-payment/:txid keeps answering 202 +
// Retry-After instead of 404 PAYMENT_NOT_FOUND. Covers the claim broadcast +
// propagation + pin-service indexing lag (one BCH block is ~10 min). After the
// window an unclaimed payment is a truthful 404: no claim backs that txid.
const DEFAULT_PIN_BY_PAYMENT_PENDING_WINDOW_MS = 15 * 60 * 1000

// Retry-After header value (seconds) for a 202 'claim still in flight' reply.
const PIN_BY_PAYMENT_RETRY_AFTER_SECONDS = 15

// Transient wallet errors thrown by minimal-slp-wallet BEFORE any transaction
// is built or broadcast, when the wallet's UTXO store has no spendable BCH
// UTXOs. Exact strings in minimal-slp-wallet 7.1.7:
//   'UTXO list is empty'         send-bch.createTransaction/sendAllBch
//   'BCH UTXO list is empty'     tokens.sendTokens (BCH input UTXOs)
//   'Token UTXO list is empty'   tokens.sendTokens (token input UTXOs)
//   'SLP UTXO list is empty'     tokens.burnTokens
// With WALLET_INTERFACE=web2 the wallet filters every UTXO through the
// psf-slp-indexer. Right after a top-up or claim confirms, the indexer can be
// a block behind, so a UTXO is marked `isSlp: null` and excluded from
// bchUtxos -> the send throws one of these errors. A fresh wallet.initialize()
// re-fetches the UTXOs, so these errors are safe to retry.
const TRANSIENT_UTXO_ERROR = /UTXO list is empty|UTXO fetch failed/i

// Bounded timeout for each funding-UTXO source (the consumer-api sources and
// the fulcrum last resort). A hung endpoint must not stall the claim request
// forever.
const UTXO_FETCH_TIMEOUT_MS = 15000

// Bounded timeout for the pin-service payment-address quote. A slow or
// cold-starting pin-service must fail fast ("Failed to get a pin price from
// ...") rather than stall the request until the client timeout. Overridable
// via PIN_SERVICE_QUOTE_TIMEOUT_MS / config.pinServiceQuoteTimeoutMs, which is
// shared with PricingProvider.
// measured cold quote 8.76 s, warm 4.3 s — keep this comfortably above the
// cold path (do not tighten below ~15 s).
const DEFAULT_PIN_SERVICE_QUOTE_TIMEOUT_MS = 20000

// Short-lived cache for a NON-EMPTY UTXO snapshot per address. A claim only
// needs one snapshot, so repeated fetches within the window (e.g. a retry)
// reuse it instead of paying another ~4s consumer-api round trip. Empty lists
// are never cached: transient-empty retries must see fresh data. The cache
// entry is dropped after wallet.send() succeeds (those UTXOs are now spent).
const UTXO_CACHE_TTL_MS = 30000

class IpfsUseCases {
  constructor (localConfig = {}) {
    // console.log('User localConfig: ', localConfig)
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of adapters must be passed in when instantiating IPFS Use Cases library.'
      )
    }

    // Encapsulate dependencies
    this.fs = fs
    this.axios = axios
    this.config = config
    this.PSFFPP = PSFFPP
    // Client-side copy of the PS010 fee schedule, shipped by psffpp. Undefined
    // on older releases; getBchCost() fails closed in that case.
    this.requiredSatsBCH = PSFFPP.requiredSatsBCH

    // Bind 'this' object to all class subfunctions.
    this.upload = this.upload.bind(this)
    this.stat = this.stat.bind(this)
    this.downloadFile = this.downloadFile.bind(this)
    this._resolveDownloadFilename = this._resolveDownloadFilename.bind(this)
    this._sanitizeFilename = this._sanitizeFilename.bind(this)
    this._tryLocalDownload = this._tryLocalDownload.bind(this)
    this._tryPinServiceDownload = this._tryPinServiceDownload.bind(this)
    this._tryLighthouseDownload = this._tryLighthouseDownload.bind(this)
    this._toCid = this._toCid.bind(this)
    this.clearStagedFiles = this.clearStagedFiles.bind(this)
    this.getPaymentAddr = this.getPaymentAddr.bind(this)
    this.createPinClaim = this.createPinClaim.bind(this)
    this._prefetchClaimUtxos = this._prefetchClaimUtxos.bind(this)
    this._createPinClaimBCHWithPrefetchedUtxos = this._createPinClaimBCHWithPrefetchedUtxos.bind(this)
    this.generatePinClaim = this.generatePinClaim.bind(this)
    this.getClaimStatus = this.getClaimStatus.bind(this)
    this.getPinByPayment = this.getPinByPayment.bind(this)
    this._pendingPaymentResult = this._pendingPaymentResult.bind(this)
    this._findPinsByPaymentTxid = this._findPinsByPaymentTxid.bind(this)
    this._getPinServicePinsByPayment = this._getPinServicePinsByPayment.bind(this)
    this._findLedgerRecordsByPaymentTxid = this._findLedgerRecordsByPaymentTxid.bind(this)
    this._formatPinRecord = this._formatPinRecord.bind(this)
    this._formatPayment = this._formatPayment.bind(this)
    this._isPaymentPending = this._isPaymentPending.bind(this)
    this._isAsyncClaimEnabled = this._isAsyncClaimEnabled.bind(this)
    this._getClaimRunner = this._getClaimRunner.bind(this)
    this._logPinClaimTiming = this._logPinClaimTiming.bind(this)
    this.checkAlreadyPinned = this.checkAlreadyPinned.bind(this)
    this._getPinRecord = this._getPinRecord.bind(this)
    this._getConfirmedPin = this._getConfirmedPin.bind(this)
    this._findPendingClaim = this._findPendingClaim.bind(this)
    this._getPendingClaimDedupeTtlMs = this._getPendingClaimDedupeTtlMs.bind(this)
    this._pendingClaimTimestampMs = this._pendingClaimTimestampMs.bind(this)
    this.getBchCost = this.getBchCost.bind(this)
    this._getPinServiceQuote = this._getPinServiceQuote.bind(this)
    this._pinServiceQuoteTimeoutMs = this._pinServiceQuoteTimeoutMs.bind(this)
    this._getPaymentTx = this._getPaymentTx.bind(this)
    this._reusePaymentTxidIfOnChain = this._reusePaymentTxidIfOnChain.bind(this)
    this._satsPaidToAddress = this._satsPaidToAddress.bind(this)
    this._normalizeAddress = this._normalizeAddress.bind(this)
    this._fundBchPayment = this._fundBchPayment.bind(this)
    this._fetchFundingUtxos = this._fetchFundingUtxos.bind(this)
    this._withFundingLock = this._withFundingLock.bind(this)
    this._getClaimRetryConfig = this._getClaimRetryConfig.bind(this)
    this._getFundRetryConfig = this._getFundRetryConfig.bind(this)
    this._isTransientUtxoError = this._isTransientUtxoError.bind(this)
    this._claimRetryDelay = this._claimRetryDelay.bind(this)
    this._createPinClaimWithRetry = this._createPinClaimWithRetry.bind(this)
    this._resolveSizesFile = this._resolveSizesFile.bind(this)
    this._loadSizes = this._loadSizes.bind(this)
    this._recordCidSize = this._recordCidSize.bind(this)
    this._pruneSizes = this._pruneSizes.bind(this)
    this._serializeSizes = this._serializeSizes.bind(this)
    this._persistSizes = this._persistSizes.bind(this)
    this._writeSizesFile = this._writeSizesFile.bind(this)

    // Council pricing (sats/MB from the pin-service -> USDC at spot). Uses the
    // same pin-service quote path as getBchCost(), so there is one source of
    // truth for the council-set price.
    this.pricingProvider = localConfig.pricingProvider || new PricingProvider({
      config: this.config,
      getQuote: () => this._getPinServiceQuote()
    })

    // Persisted x402 settlement ledger (replay protection + audit trail).
    this.settlementLedger = localConfig.settlementLedger || new SettlementLedger({
      adapters: this.adapters,
      config: this.config
    })
    // Quote authority: the 402 middleware records the amount it quoted per CID
    // in the same store (default: the process-wide singleton), so a payment
    // that covered its quote is accepted during the replay window even if the
    // spot rate ticks before the handler runs.
    this.quoteStore = localConfig.quoteStore || defaultQuoteStore
    // Injectable for tests; real retries use wall-clock delays.
    this.sleep = localConfig.sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)))
    // Background claim runner for the async paid-pin-claim flow, injected by
    // UseCases (index.js). Null when IpfsUseCases is constructed directly.
    this.claimRunner = localConfig.claimRunner || null

    // State
    this.cids = []
    // Short-lived cache of NON-EMPTY funding-UTXO snapshots, keyed by address.
    this.utxoCache = new Map()
    // Per-address promise-chain mutex for the funding step (concurrent claims).
    this.fundingLocks = new Map()
    // Upload-time CID -> byte size. Files uploaded through this process have a
    // known size, so stat() does not need the staged IPFS block to still be
    // reachable (a stat() timeout used to yield a 409/504 on the paid path).
    // Persisted to this.cidSizesFile so the map survives restarts/redeploys.
    this.cidSizes = new Map()
    this.cidSizeTimestamps = new Map()
    this.cidSizesFile = this._resolveSizesFile(localConfig.stagedSizesFile)
    this.cidSizesMaxAgeMs = localConfig.cidSizesMaxAgeMs || DEFAULT_CID_SIZES_MAX_AGE_MS
    this.nowFn = localConfig.nowFn || (() => Date.now())
    this._tmpCounter = 0
    this._persistSizesChain = Promise.resolve()

    // Load persisted sizes on construction. Never throws: a missing, corrupt,
    // or unreadable file leaves the map empty.
    if (this.cidSizesFile) this._loadSizes()
  }

  // Decide where (if anywhere) to persist the CID -> size map. An explicit
  // constructor option wins; otherwise use config.stagedSizesFile. Unit tests
  // run with config.env === 'test' and no injected path, so they stay
  // in-memory and never touch the real filesystem.
  _resolveSizesFile (injected) {
    if (injected !== undefined) {
      return injected ? String(injected) : null
    }
    if (process.env.SVC_ENV === 'test' || (this.config && this.config.env === 'test')) return null
    const configured = this.config && this.config.stagedSizesFile
    return configured ? String(configured) : null
  }

  // Load persisted { cid: { size, ts } } entries. Missing/corrupt files start
  // empty and never crash startup.
  _loadSizes () {
    if (!this.cidSizesFile) return

    let raw
    try {
      raw = this.fs.readFileSync(this.cidSizesFile, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return
      console.warn(`[staged-sizes] Could not read ${this.cidSizesFile}: ${err.message || err}`)
      return
    }

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      console.warn(`[staged-sizes] Ignoring corrupt file ${this.cidSizesFile}: ${err.message || err}`)
      return
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn(`[staged-sizes] Ignoring malformed file ${this.cidSizesFile}`)
      return
    }

    const now = this.nowFn()
    for (const [cid, entry] of Object.entries(parsed)) {
      const size = typeof entry === 'number' ? entry : Number(entry && entry.size)
      const ts = typeof entry === 'number' ? now : Number(entry && entry.ts)
      if (!cid || !Number.isFinite(size) || size <= 0) continue
      if (!Number.isFinite(ts)) continue
      if (now - ts > this.cidSizesMaxAgeMs) continue

      this.cidSizes.set(cid, size)
      this.cidSizeTimestamps.set(cid, ts)
    }
  }

  // Record a CID size in memory (and remember when it was recorded).
  _recordCidSize (cid, size) {
    this.cidSizes.set(cid, size)
    this.cidSizeTimestamps.set(cid, this.nowFn())
  }

  // Drop entries older than the retention window. Returns the current time.
  _pruneSizes () {
    const now = this.nowFn()
    for (const [cid, ts] of this.cidSizeTimestamps) {
      if (!Number.isFinite(ts) || now - ts > this.cidSizesMaxAgeMs) {
        this.cidSizes.delete(cid)
        this.cidSizeTimestamps.delete(cid)
      }
    }
    return now
  }

  // Build the JSON-serializable snapshot: { cid: { size, ts } }.
  _serializeSizes () {
    const now = this._pruneSizes()
    const out = {}
    for (const [cid, size] of this.cidSizes) {
      const ts = this.cidSizeTimestamps.has(cid) ? this.cidSizeTimestamps.get(cid) : now
      out[cid] = { size, ts }
    }
    return out
  }

  // Persist the CID -> size map. Writes are serialized so concurrent uploads
  // can not interleave temp files or clobber a newer snapshot. Never rejects:
  // persistence errors are logged and must not fail upload().
  _persistSizes () {
    if (!this.cidSizesFile) return Promise.resolve()

    this._persistSizesChain = this._persistSizesChain
      .then(() => this._writeSizesFile())
      .catch(err => {
        console.error(`[staged-sizes] Could not persist ${this.cidSizesFile}: ${err.message || err}`)
      })

    return this._persistSizesChain
  }

  // Atomic write: write a temp file next to the target, then rename it.
  async _writeSizesFile () {
    const data = JSON.stringify(this._serializeSizes(), null, 2)
    const dir = path.dirname(this.cidSizesFile)
    await this.fs.promises.mkdir(dir, { recursive: true })

    this._tmpCounter += 1
    const tmpFile = `${this.cidSizesFile}.${process.pid}.${this._tmpCounter}.tmp`
    try {
      await this.fs.promises.writeFile(tmpFile, data, 'utf8')
      await this.fs.promises.rename(tmpFile, this.cidSizesFile)
    } catch (err) {
      try {
        await this.fs.promises.unlink(tmpFile)
      } catch (_) {}
      throw err
    }
  }

  // Recieve a file via HTTP. Add it to the IPFS node.
  async upload (inObj = {}) {
    try {
      const { file } = inObj
      // console.log('file: ', file)

      const filename = file.originalFilename
      const size = file.size
      console.log(`File ${filename} with size ${size} bytes recieved.`)

      // Reject if file is bigger than 100 MB.
      const maxFileSize = 100000000
      if (size > maxFileSize) {
        throw new Error(`File exceeds max file size of ${maxFileSize}`)
      }

      const readStream = this.fs.createReadStream(file.filepath)
      // console.log('readStream: ', readStream)

      const fileObj = {
        path: filename,
        content: readStream
      }
      // console.log('fileObj: ', fileObj)

      const options = {
        cidVersion: 1,
        wrapWithDirectory: true
      }

      const fileData = await this.adapters.ipfs.ipfs.fs.addFile(fileObj, options)
      console.log('fileData: ', fileData)

      const cid = fileData.toString()

      // Record the size from the multipart upload so stat() (and therefore the
      // x402 CID size resolver and the handler's underpayment check) can
      // resolve this CID's size without a live IPFS block lookup.
      if (Number.isFinite(Number(size)) && Number(size) > 0) {
        this._recordCidSize(cid, Number(size))
        await this._persistSizes()
      }

      // Add the CID to the state.
      const now = new Date()
      this.cids.push({
        cid,
        timestamp: now.toISOString()
      })

      return {
        success: true,
        cid
      }
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/upload()')
      throw err
    }
  }

  // Normalize a CID that may arrive as a string (from an HTTP request or the
  // cached this.cids list) into a multiformats CID object.
  // @helia/unixfs stat() walks the DAG with inspectDag() for multi-block
  // unixfs 'file' CIDs (files larger than one chunk, > ~1 MiB) and calls
  // blockstore.has(cid). IdentityBlockstore.has() reads key.multihash.code, so
  // a plain string CID throws: Cannot read properties of undefined
  // (reading 'code'). Always hand fs.* a CID object.
  _toCid (cid) {
    if (typeof cid === 'string') return CID.parse(cid)
    return cid
  }

  // Get statistics on a CID.
  async stat (inObj = {}) {
    try {
      const { cid } = inObj

      // Size recorded at upload time: no IPFS lookup needed for a file this
      // process already staged.
      const cidStr = typeof cid === 'string' ? cid : (typeof cid?.toString === 'function' ? cid.toString() : null)
      if (cidStr && this.cidSizes && this.cidSizes.has(cidStr)) {
        const outObj = {
          cid: cidStr,
          fileSize: this.cidSizes.get(cidStr)
        }
        console.log(`${JSON.stringify(outObj, null, 2)}`)
        return outObj
      }

      const cidObj = this._toCid(cid)
      const stats = await this.adapters.ipfs.ipfs.fs.stat(cidObj)
      // console.log('stats: ', stats)

      const outObj = {
        cid: stats.cid ? stats.cid.toString() : cidObj.toString(),
        fileSize: Number(stats.fileSize)
      }
      console.log(`${JSON.stringify(outObj, null, 2)}`)

      return outObj
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/stat()')
      throw err
    }
  }

  // Download a file by CID for the free thin-proxy route
  // (GET /ipfs/download/:cid and /ipfs/download/:cid/:name).
  //
  // Tiered chain, streamed end to end (no whole-file buffering):
  //   1. Local Helia blockstore (files this stager uploaded and still holds).
  //   2. pin-service: GET {pinServiceUrl}/ipfs/download-cid/:cid (fetches ANY
  //      CID from the IPFS network; covers aged-out staged files).
  //   3. Lighthouse gateway: GET {lighthouseGatewayUrl}/ipfs/:cid.
  //
  // Every upstream failure at a proxy tier (non-2xx status, transport error,
  // text/html SPA catch-all, non-stream body) is treated as a tier miss and
  // falls through to the next tier. A miss at every tier throws a clean 404.
  // Returns { filename, readStream }.
  async downloadFile (inObj = {}) {
    try {
      const { cid, name } = inObj

      // Validate the CID before any fetch. Rejects URL/path tricks (400).
      if (!isValidCid(cid)) {
        const err = new Error('Invalid CID')
        err.status = 400
        throw err
      }

      const filename = this._resolveDownloadFilename({ cid, name })

      // Tier 1: local Helia node.
      const localResult = await this._tryLocalDownload({ cid, name, filename })
      if (localResult) return localResult

      // Tier 2: pin-service download-cid endpoint.
      const pinResult = await this._tryPinServiceDownload({ cid, filename })
      if (pinResult) return pinResult

      // Tier 3: Lighthouse gateway.
      const lighthouseResult = await this._tryLighthouseDownload({ cid, filename })
      if (lighthouseResult) return lighthouseResult

      // Every tier missed.
      const err = new Error(`No file found for CID ${cid}`)
      err.status = 404
      throw err
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/downloadFile(): ', err)
      throw err
    }
  }

  // Resolve the download filename: uploaded filename metadata if the stager
  // has a staged record for the CID, else the :name path segment, else the CID
  // itself. (Staged records do not currently persist a filename; the lookup
  // is guarded so a future record shape is honored automatically.)
  _resolveDownloadFilename ({ cid, name }) {
    if (Array.isArray(this.cids)) {
      const staged = this.cids.find(
        entry => entry && entry.cid === cid && typeof entry.filename === 'string' && entry.filename
      )
      if (staged) return this._sanitizeFilename(staged.filename, cid)
    }

    if (typeof name === 'string' && name.trim()) {
      return this._sanitizeFilename(name, cid)
    }

    return cid
  }

  // Keep a filename safe for a Content-Disposition attachment header: drop any
  // directory component (path traversal), control characters, and quotes.
  _sanitizeFilename (name, fallback) {
    if (typeof name !== 'string') return fallback
    const base = path.basename(name.replace(/\\/g, '/')).trim()
    // Drop control characters and double quotes (avoid header injection).
    const cleaned = Array.from(base)
      .filter(ch => {
        const code = ch.charCodeAt(0)
        return code >= 0x20 && code !== 0x7f && ch !== '"'
      })
      .join('')
      .trim()
    if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
    return cleaned
  }

  // Tier 1: serve the CID from this stager's own Helia node. Returns null when
  // the CID is not present locally (or the local node is not available), so
  // the caller falls through to the next tier.
  async _tryLocalDownload ({ cid, name, filename }) {
    const helia = this.adapters?.ipfs?.ipfs
    if (!helia || !helia.fs || typeof helia.fs.ls !== 'function' || typeof helia.fs.cat !== 'function') {
      return null
    }

    let cidObj
    try {
      cidObj = this._toCid(cid)
    } catch (err) {
      return null
    }

    // Fast local-presence check when the blockstore exposes has(): avoid a
    // network walk for a CID this node does not hold.
    if (helia.blockstore && typeof helia.blockstore.has === 'function') {
      try {
        const has = await helia.blockstore.has(cidObj)
        if (!has) return null
      } catch (err) {
        return null
      }
    }

    // List the CID content. A throw here means the CID is not available
    // locally: fall through to the next tier.
    const contentArray = []
    try {
      for await (const entry of helia.fs.ls(cidObj)) {
        contentArray.push(entry)
      }
    } catch (err) {
      console.log(`[download] local miss for ${cid}: ${err.message || err}`)
      return null
    }

    // Uploads are wrapped with a directory, so the CID usually points at a
    // directory holding one file. Match the pin-service downloadFile pattern:
    // use the :name segment when provided, else the first wrapped file name.
    let fullCid = cid
    let detectedName = null
    if (typeof name === 'string' && name.trim()) {
      fullCid = `${cid}/${name}`
    } else {
      for (const entry of contentArray) {
        if (entry && entry.name && entry.name !== cid) {
          fullCid = `${cid}/${entry.name}`
          detectedName = entry.name
          break
        }
      }
    }

    let outFilename = filename
    if (detectedName && (!outFilename || outFilename === cid)) {
      outFilename = this._sanitizeFilename(detectedName, cid)
    }

    // helia.fs.cat() returns an async iterable of chunks; Readable.from()
    // streams them without buffering the whole file in memory.
    const readStream = Readable.from(helia.fs.cat(fullCid))

    return { filename: outFilename, readStream }
  }

  // Tier 2: stream the CID from the pin-service
  // (GET {pinServiceUrl}/ipfs/download-cid/:cid), which fetches ANY CID from
  // the IPFS network. Any upstream failure is a tier miss (returns null) so
  // the caller falls through to the next tier.
  async _tryPinServiceDownload ({ cid, filename }) {
    const base = this.config?.pinServiceUrl
      ? String(this.config.pinServiceUrl).replace(/\/+$/, '')
      : ''
    if (!base) return null

    const url = `${base}/ipfs/download-cid/${encodeURIComponent(cid)}`

    let response
    try {
      response = await this.axios.get(url, {
        responseType: 'stream',
        timeout: DOWNLOAD_PROXY_TIMEOUT_MS
      })
    } catch (err) {
      const status = err?.response?.status
      console.log(`[download] pin-service error for ${cid} (${status || err?.code || 'error'}) — skipping tier`)
      return null
    }

    // Any non-2xx status is a tier miss.
    const status = response?.status
    if (!(status >= 200 && status < 300)) {
      console.log(`[download] pin-service miss for ${cid} (${status})`)
      return null
    }
    if (!response || !response.data) {
      console.log(`[download] pin-service returned no content for ${cid} — skipping tier`)
      return null
    }

    // This route serves binary file bytes; the pin-service download endpoint
    // serves octet-stream. A 200 + text/html means the upstream route does not
    // exist (SPA catch-all index page), so treat it as a miss and let the next
    // tier run. Never stream HTML from a proxy tier. (User HTML files are
    // unaffected: tier 1 streams their bytes straight from local Helia with no
    // content-type involved.)
    const contentType = String(response.headers?.['content-type'] || '')
    if (contentType.toLowerCase().startsWith('text/html')) {
      console.log(`[download] pin-service miss for ${cid} (200 ${contentType || 'text/html'})`)
      return null
    }

    // Guard stream-ness: a non-stream body (e.g. a buffered string/object) must
    // never be handed back as a readStream. Treat it as a tier miss.
    if (typeof response.data.on !== 'function') {
      console.log(`[download] pin-service returned a non-stream body for ${cid} — skipping tier`)
      return null
    }

    return { filename, readStream: response.data }
  }

  // Tier 3: stream the CID from the Lighthouse gateway
  // (GET {lighthouseGatewayUrl}/ipfs/:cid). Any upstream failure is a tier miss
  // (returns null); when every tier misses, downloadFile throws a clean 404.
  async _tryLighthouseDownload ({ cid, filename }) {
    const configured = this.config?.lighthouseGatewayUrl
      ? String(this.config.lighthouseGatewayUrl)
      : ''
    const base = (configured.trim() || 'https://gateway.lighthouse.storage').replace(/\/+$/, '')

    const url = `${base}/ipfs/${encodeURIComponent(cid)}`

    let response
    try {
      response = await this.axios.get(url, {
        responseType: 'stream',
        timeout: DOWNLOAD_PROXY_TIMEOUT_MS
      })
    } catch (err) {
      const status = err?.response?.status
      console.log(`[download] Lighthouse gateway error for ${cid} (${status || err?.code || 'error'}) — skipping tier`)
      return null
    }

    // Any non-2xx status is a tier miss.
    const status = response?.status
    if (!(status >= 200 && status < 300)) {
      console.log(`[download] Lighthouse gateway miss for ${cid} (${status})`)
      return null
    }
    if (!response || !response.data) {
      console.log(`[download] Lighthouse gateway returned no content for ${cid} — skipping tier`)
      return null
    }

    // This route serves binary file bytes; the Lighthouse gateway download
    // endpoint serves octet-stream. A 200 + text/html means the upstream route
    // does not exist (SPA catch-all page), so treat it as a miss. Never stream
    // HTML from a proxy tier. (User HTML files are unaffected: tier 1 streams
    // their bytes straight from local Helia with no content-type involved.)
    const contentType = String(response.headers?.['content-type'] || '')
    if (contentType.toLowerCase().startsWith('text/html')) {
      console.log(`[download] Lighthouse gateway miss for ${cid} (200 ${contentType || 'text/html'})`)
      return null
    }

    // Guard stream-ness: a non-stream body (e.g. a buffered string/object) must
    // never be handed back as a readStream. Treat it as a tier miss.
    if (typeof response.data.on !== 'function') {
      console.log(`[download] Lighthouse gateway returned a non-stream body for ${cid} — skipping tier`)
      return null
    }

    return { filename, readStream: response.data }
  }

  // Clear staged files.
  // This function is called every 24 hours by a Timer Controller. It deletes
  // any files that were staged more than 24 hours ago.
  async clearStagedFiles () {
    // Get a list of CIDs to purge from the system.
    const now = new Date()
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000)
    const cidsToPurge = this.cids.filter(cid => new Date(cid.timestamp) < cutoff)

    let removedSize = false

    for (let i = 0; i < cidsToPurge.length; i++) {
      const cid = cidsToPurge[i]
      console.log(`Purging CID ${cid.cid} from the system...`)

      try {
        await this.adapters.ipfs.ipfs.fs.rm(this._toCid(cid.cid))
        console.log(`Successfully deleted CID ${cid.cid} from the system.`)
      } catch (err) {
        console.error(`Error trying to delete CID ${cid.cid}: `, err)
      }

      // remove deleted cid from this.cids
      const index = this.cids.findIndex(val => cid.cid === val.cid)
      if (index !== -1) {
        this.cids.splice(index, 1)
      }
      // The staged block is gone; drop the recorded upload size too.
      if (this.cidSizes) {
        this.cidSizeTimestamps.delete(cid.cid)
        if (this.cidSizes.delete(cid.cid)) removedSize = true
      }
    }

    // Persist the removal so a restart does not resurrect purged entries.
    if (removedSize) await this._persistSizes()

    return true
  }

  // Timeout (ms) for the pin-service payment-address quote. Shared knob with
  // PricingProvider via config.pinServiceQuoteTimeoutMs
  // (PIN_SERVICE_QUOTE_TIMEOUT_MS, default 20s).
  _pinServiceQuoteTimeoutMs () {
    const raw = Number(this.config?.pinServiceQuoteTimeoutMs)
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PIN_SERVICE_QUOTE_TIMEOUT_MS
  }

  // Fetch the Phase-1 payment quote from the pin-service (PS010 v2.0.0 §6,
  // step 1): GET {pinServiceUrl}/ipfs/payment-address → { address, satsPerMb }.
  //
  // Fails closed: if the pin-service can not be reached, or does not return
  // both a payout address and a rate, this throws. There is no hardcoded
  // fallback address and no fallback price.
  async _getPinServiceQuote () {
    if (!this.config.pinServiceUrl) {
      throw new Error('PIN_SERVICE_URL is not configured. Can not quote the cost of a pin.')
    }

    const url = `${this.config.pinServiceUrl}/ipfs/payment-address`
    const timeout = this._pinServiceQuoteTimeoutMs()

    let response
    try {
      response = await this.axios.get(url, { timeout })
    } catch (err) {
      throw new Error(`Failed to get a pin price from ${url}: ${err.message}`)
    }

    const { address, satsPerMb } = response.data || {}

    if (!address || typeof address !== 'string') {
      throw new Error(`The pin-service at ${url} did not return a payout address. Refusing to quote a price.`)
    }
    if (typeof satsPerMb !== 'number' || !Number.isFinite(satsPerMb) || satsPerMb <= 0) {
      throw new Error(`The pin-service at ${url} did not return a usable satsPerMb rate. Refusing to quote a price.`)
    }

    return { address, satsPerMb }
  }

  // Get the payment address and the amount to pay, in sats, for a file.
  //
  // PS010 v2.0.0 Phase 1 has a single, operator-configured payout address for
  // the whole deployment, so this endpoint is a quote: no key pair is generated
  // and no payment record is stored. The response shape is kept for the
  // explorer: { address, satsRequired, bchCost }.
  async getPaymentAddr (inObj = {}) {
    try {
      const { sizeInMb } = inObj

      const { address, satsRequired, bchCost } = await this.getBchCost({ sizeInMb })

      return {
        address,
        satsRequired,
        bchCost
      }
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/getPaymentAddr(): ', err)
      throw err
    }
  }

  // Create a Pin Claim for a file that has already been paid for in BCH
  // (PS010 v2.0.0 §6, steps 4-6).
  //
  // 1. Fetch the payment TX. If it can not be found, the payment has not
  //    propagated yet, so this fails closed.
  // 2. Verify the payment TX pays the payout address advertised by the
  //    pin-service (any output, normalized cashaddr comparison).
  // 3. Build and broadcast the Pin Claim, with the payment txid in field 2.
  //
  // No sweep to the app wallet. No PSF burn. No payment record to update.
  async createPinClaim (inObj = {}) {
    try {
      const { cid, filename, paymentTxid } = inObj
      console.log('cid: ', cid)
      console.log('paymentTxid: ', paymentTxid)

      // Input validation
      if (!cid) {
        throw new Error('cid required to create a pin claim.')
      }
      if (!filename) {
        throw new Error('filename required to create a pin claim.')
      }
      if (!paymentTxid) {
        throw new Error('paymentTxid required to create a pin claim.')
      }

      const wallet = this.adapters.wallet.bchWallet

      // 1. Fetch the payment TX from the blockchain.
      const txData = await this._getPaymentTx({ paymentTxid, wallet })

      // 2. The payment must pay the pin-service payout address.
      const { address: payoutAddress } = await this._getPinServiceQuote()
      const satsPaid = this._satsPaidToAddress({ txData, address: payoutAddress })
      if (satsPaid === 0) {
        throw new Error(`Payment TX ${paymentTxid} does not pay the payout address ${payoutAddress}.`)
      }
      console.log(`Payment TX ${paymentTxid} pays ${satsPaid} sats to ${payoutAddress}.`)

      // 3. Build + broadcast the claim. The pin-service validates the amount.
      const psffpp = new this.PSFFPP({ wallet })
      if (typeof psffpp.createPinClaimBCH !== 'function') {
        throw new Error('The installed psffpp library does not implement createPinClaimBCH(). Update the psffpp dependency.')
      }

      // The psffpp claim builder makes two slow consumer-api round trips of its
      // own: wallet.initialize() (-> /bch/utxos) and then wallet.getUtxos()
      // (-> /bch/utxos again). Prefetch the wallet's UTXOs ONCE with the fast
      // chain (_fetchFundingUtxos) and hand that snapshot to the builder.
      //
      // The builder's initialize()/getUtxos() are temporarily overridden for
      // the duration of the claim, so serialize the critical section per wallet
      // address: a concurrent claim must not see these overrides or reuse the
      // same UTXO snapshot.
      const walletAddress = wallet.walletInfo?.address || wallet.walletInfo?.cashAddress
      const { claimTxid } = await this._withFundingLock(walletAddress, () =>
        this._createPinClaimBCHWithPrefetchedUtxos({
          psffpp,
          wallet,
          walletAddress,
          cid,
          filename,
          paymentTxid
        })
      )
      console.log('Created Pin Claim: ', claimTxid)

      return {
        success: true,
        paymentTxid,
        claimTxid
      }
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/createPinClaim(): ', err)
      throw err
    }
  }

  // Fetch a fresh UTXO snapshot for the claim builder. Returns null (and logs a
  // warn) when the prefetch is unavailable or empty, so the caller can fall
  // back to the psffpp builder's own initialize()/getUtxos() path.
  async _prefetchClaimUtxos (walletAddress) {
    if (!walletAddress || typeof walletAddress !== 'string') {
      console.warn(
        '[x402] claim UTXO prefetch skipped: the BCH wallet does not expose its address. ' +
        'Falling back to the psffpp claim builder wallet calls.'
      )
      return null
    }

    try {
      const utxos = await this._fetchFundingUtxos(walletAddress)
      if (!Array.isArray(utxos) || utxos.length === 0) {
        console.warn(
          `[x402] claim UTXO prefetch for ${walletAddress} returned no UTXOs. ` +
          'Falling back to the psffpp claim builder wallet calls.'
        )
        return null
      }
      return utxos
    } catch (err) {
      console.warn(
        `[x402] claim UTXO prefetch for ${walletAddress} failed: ${err.message}. ` +
        'Falling back to the psffpp claim builder wallet calls.'
      )
      return null
    }
  }

  // Run psffpp.createPinClaimBCH() with the prefetched UTXO snapshot injected
  // into the wallet. Must be called while holding the per-wallet-address lock
  // (see _withFundingLock) because it overrides wallet.initialize() and
  // wallet.getUtxos() for the duration of the claim.
  //
  // The psffpp builder does:
  //   await this.wallet.initialize()
  //   let utxos = await this.wallet.getUtxos(); utxos = utxos.bchUtxos
  // so both are overridden to reuse the single prefetched list.
  async _createPinClaimBCHWithPrefetchedUtxos ({ psffpp, wallet, walletAddress, cid, filename, paymentTxid }) {
    const utxos = await this._prefetchClaimUtxos(walletAddress)

    if (!utxos) {
      // Prefetch unavailable: fall back to the builder's own wallet calls.
      return psffpp.createPinClaimBCH({ cid, filename, paymentTxid })
    }

    // Inject the snapshot into the wallet store, as _fundBchPayment() does.
    wallet.utxos = wallet.utxos || {}
    wallet.utxos.utxoStore = {
      ...(wallet.utxos.utxoStore || {}),
      bchUtxos: utxos
    }

    const hadInitialize = Object.prototype.hasOwnProperty.call(wallet, 'initialize')
    const originalInitialize = wallet.initialize
    const hadGetUtxos = Object.prototype.hasOwnProperty.call(wallet, 'getUtxos')
    const originalGetUtxos = wallet.getUtxos

    wallet.initialize = async () => {}
    wallet.getUtxos = async () => ({ bchUtxos: utxos })

    try {
      return await psffpp.createPinClaimBCH({ cid, filename, paymentTxid })
    } finally {
      // Always restore the real wallet methods, even if the claim throws.
      if (hadInitialize) {
        wallet.initialize = originalInitialize
      } else {
        delete wallet.initialize
      }
      if (hadGetUtxos) {
        wallet.getUtxos = originalGetUtxos
      } else {
        delete wallet.getUtxos
      }

      // The claim builder spends one of those UTXOs with the claim TX: drop any
      // cached snapshot so the next claim fetches a fresh UTXO set.
      if (this.utxoCache) this.utxoCache.delete(walletAddress)
    }
  }

  // Look up the pin record for a CID via the pin-service's pin-status endpoint
  // (GET {pinServiceUrl}/ipfs/pin-status/:cid), which is the same lookup the
  // pin-service's own GET /ipfs/pin-status/:cid route uses (Pins.find({ cid })).
  //
  // Fail-open: an unreachable pin-service, a 404 (no record) or any malformed
  // response returns null so the caller falls through to the existing paid
  // flow. A lookup failure must never make a pin claim free.
  async _getPinRecord (cid) {
    if (!cid || typeof cid !== 'string') return null
    if (!this.config.pinServiceUrl) return null

    const base = String(this.config.pinServiceUrl).replace(/\/+$/, '')
    const url = `${base}/ipfs/pin-status/${encodeURIComponent(cid)}`

    try {
      const response = await this.axios.get(url, { timeout: 5000 })
      const data = response?.data
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null
      return data
    } catch (err) {
      const status = err?.response?.status
      // 404 = no pin record for this CID (the ordinary fresh-CID case).
      if (status !== 404) {
        console.error(`[x402] pin-status lookup failed for ${cid}: ${err.message || err}`)
      }
      return null
    }
  }

  // Determine whether a CID already has a valid pin claim, using the same
  // semantics as the pin-service pin-status: pinned = dataPinned true AND
  // validClaim true. Additionally require the claim + payment txids that
  // evidence the claim (claimTxid AND proofOfBurnTxid). Anything ambiguous or
  // incomplete on the confirmed path falls through to the pending-claim check
  // below (and then to the normal paid path) so this check can never hand out
  // a free pin claim.
  async checkAlreadyPinned (inObj = {}) {
    const { cid } = inObj
    if (!cid || typeof cid !== 'string') return null

    // 1. Confirmed pin path (unchanged): pin-service pin-status says pinned + valid.
    const confirmed = await this._getConfirmedPin({ cid })
    if (confirmed) return confirmed

    // 2. Pending-claim path: a claim we broadcast but that the pin-service has
    // not confirmed/validated yet (pin-status 404 or pending) must still not be
    // charged twice. Consults the settlement ledger for our own settled record
    // for this CID with a claimTxid inside the dedupe TTL window.
    return this._findPendingClaim({ cid })
  }

  // Confirmed-pin lookup (existing behavior): returns the alreadyPinned result
  // only when pin-status reports dataPinned:true AND validClaim:true AND both
  // txids. Any failure or ambiguity returns null (fail open to the paid path).
  async _getConfirmedPin (inObj = {}) {
    const { cid } = inObj
    if (!cid || typeof cid !== 'string') return null

    let record
    try {
      record = await this._getPinRecord(cid)
    } catch (err) {
      // Defensive: _getPinRecord already fails open, but never let a lookup
      // error turn into a free claim.
      console.error(`[x402] already-pinned check failed for ${cid}: ${err.message || err}`)
      return null
    }

    if (!record || typeof record !== 'object') return null
    if (record.cid && record.cid !== cid) return null

    const claimTxid = typeof record.claimTxid === 'string' ? record.claimTxid.trim() : ''
    const proofOfBurnTxid = typeof record.proofOfBurnTxid === 'string'
      ? record.proofOfBurnTxid.trim()
      : ''

    // A valid claim requires both txids, dataPinned: true and validClaim: true.
    // validClaim false means a rejected claim; null/undefined means validation
    // has not completed (pin-status reports 'pending').
    if (!claimTxid || !proofOfBurnTxid) return null
    if (record.dataPinned !== true) return null
    if (record.validClaim !== true) return null

    return {
      alreadyPinned: true,
      cid,
      claimTxid,
      proofOfBurnTxid,
      dataPinned: true
    }
  }

  // Dedupe TTL for a broadcast-but-unconfirmed claim, in milliseconds.
  // Precedence: env > config.x402.pendingClaimDedupeTtlMs > code default.
  _getPendingClaimDedupeTtlMs () {
    const parse = (value) => {
      if (value === undefined || value === null || value === '') return undefined
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
    }

    return parse(process.env.X402_PENDING_CLAIM_DEDUPE_TTL_MS) ??
      parse(this.config?.x402?.pendingClaimDedupeTtlMs) ??
      DEFAULT_PENDING_CLAIM_DEDUPE_TTL_MS
  }

  // Timestamp (ms) of a settlement ledger record: the settle time is when the
  // claimTxid was recorded, so prefer settledAt, then the other lifecycle
  // stamps. A claim_pending record prefers claimPendingAt (when the pending
  // state was entered). Returns null when no usable timestamp is present.
  _pendingClaimTimestampMs (record) {
    if (!record || typeof record !== 'object') return null

    const fields = record.status === 'claim_pending'
      ? ['claimPendingAt', 'updatedAt', 'createdAt']
      : ['settledAt', 'failedAt', 'claimPendingAt', 'consumedAt', 'updatedAt', 'createdAt']

    for (const field of fields) {
      const value = record[field]
      if (!value) continue
      const ms = value instanceof Date ? value.getTime() : new Date(value).getTime()
      if (Number.isFinite(ms)) return ms
    }

    return null
  }

  // Look for our own recent claim for this CID in the settlement ledger inside
  // the pending-claim dedupe TTL window, so a second request is never charged
  // again:
  //   - settled (+ claimTxid): broadcast-but-unconfirmed claim
  //   - claim_pending: async claim queued/in flight (no claimTxid yet)
  //   - failed (claim phase / consumed): funded but unclaimed; echo claimFailed
  //
  // Fail-open: any ledger error (or no matching record) returns null, exactly
  // as the pre-check behaved before.
  async _findPendingClaim (inObj = {}) {
    const { cid } = inObj
    if (!cid || typeof cid !== 'string') return null

    try {
      const ledger = this.settlementLedger
      if (!ledger || typeof ledger.findByCid !== 'function') return null

      const records = await ledger.findByCid(cid, {
        status: { $in: ['settled', 'claim_pending', 'failed'] }
      })
      if (!Array.isArray(records) || records.length === 0) return null

      const ttlMs = this._getPendingClaimDedupeTtlMs()
      const now = this.nowFn()
      let match = null

      for (const record of records) {
        if (!record || typeof record !== 'object') continue
        if (record.cid && record.cid !== cid) continue

        const paymentTxid = typeof record.paymentTxid === 'string'
          ? record.paymentTxid.trim()
          : ''

        let candidate = null

        if (record.status === 'settled') {
          const claimTxid = typeof record.claimTxid === 'string' ? record.claimTxid.trim() : ''
          if (!claimTxid) continue
          candidate = { kind: 'settled', rank: 3, claimTxid, paymentTxid }
        } else if (record.status === 'claim_pending') {
          // The claim has not been broadcast yet: no claimTxid.
          candidate = { kind: 'pending', rank: 2, claimTxid: '', paymentTxid }
        } else if (
          record.status === 'failed' &&
          (record.failurePhase === 'claim' || record.consumed === true) &&
          paymentTxid
        ) {
          // Funded but unclaimed: USDC already settled, never charge again.
          candidate = { kind: 'failed', rank: 1, claimTxid: '', paymentTxid }
        } else {
          continue
        }

        const ts = this._pendingClaimTimestampMs(record)
        if (ts === null) continue

        // Older than the window: the claim would long since be confirmed or gone.
        if (now - ts > ttlMs) continue

        if (!match || ts > match.ts || (ts === match.ts && candidate.rank > match.rank)) {
          match = { ts, ...candidate }
        }
      }

      if (!match) return null

      const result = {
        alreadyPinned: false,
        claimPending: true,
        cid
      }
      if (match.claimTxid) result.claimTxid = match.claimTxid
      if (match.paymentTxid) result.paymentTxid = match.paymentTxid
      if (match.kind === 'failed') result.claimFailed = true

      return result
    } catch (err) {
      // Fail open: a ledger error must never make a pin claim free.
      console.error(`[x402] pending-claim dedupe lookup failed for ${cid}: ${err.message || err}`)
      return null
    }
  }

  // Read-only claim status for a CID, backed by the settlement ledger
  // (GET /ipfs/claim-status/:cid). No pin-service round trip: O(1) ledger read.
  // Returns null when there is no funded claim record for the CID (404).
  async getClaimStatus (inObj = {}) {
    const { cid } = inObj
    if (!cid || typeof cid !== 'string') return null

    const ledger = this.settlementLedger
    if (!ledger || typeof ledger.findClaimByCid !== 'function') return null

    const record = await ledger.findClaimByCid(cid)
    if (!record || typeof record !== 'object') return null

    const paymentTxid = typeof record.paymentTxid === 'string'
      ? record.paymentTxid.trim()
      : ''
    if (!paymentTxid) return null

    if (record.status === 'settled') {
      const result = { status: 'settled', cid, paymentTxid }
      const claimTxid = typeof record.claimTxid === 'string' ? record.claimTxid.trim() : ''
      if (claimTxid) result.claimTxid = claimTxid
      return result
    }

    if (record.status === 'failed') {
      return {
        status: 'failed',
        cid,
        paymentTxid,
        error: record.lastError || null
      }
    }

    if (record.status === 'claim_pending' || record.status === 'verify') {
      return { status: 'pending', cid, paymentTxid }
    }

    return null
  }

  // Public, no-auth, idempotent receipt lookup for
  // GET /ipfs/pin-by-payment/:txid: given a BCH payment txid, return the
  // payment plus the pin record(s) it backed. A pin claim's OP_RETURN payload
  // is `00510000 ‖ payment-txid ‖ CID`, so the payment txid is the receipt key
  // that links the payment to the pin(s) it bought.
  //
  // Returns either:
  //   { schemaVersion: 1, success: true, payment, pins: [...] }      (200)
  //   { schemaVersion: 1, success: true, claimPending: true,
  //     paymentTxid, retryAfter, payment, pins: [] }                 (202)
  //
  // Throws an error carrying err.status:
  //   422 - txid is not a 64-character hex string
  //   404 - PAYMENT_NOT_FOUND: no pin claim is backed by this txid
  //   500 - unexpected chain lookup failure
  async getPinByPayment (inObj = {}) {
    const raw = inObj.txid

    // BCH txids are hex and case-insensitive, so normalize before validating:
    // a pasted UPPERCASE txid must resolve, and a trailing space must not 422.
    const txid = typeof raw === 'string' ? raw.trim().toLowerCase() : ''

    if (!txid) {
      const err = new Error('txid is required.')
      err.status = 422
      throw err
    }

    if (!/^[0-9a-f]{64}$/.test(txid)) {
      const err = new Error(
        `txid must be a 64-character hex transaction ID. Received: "${raw}"`
      )
      err.status = 422
      throw err
    }

    try {
      // 1. Pin record(s) backed by this payment txid (pin-service route and/or
      //    the stager's own settlement ledger -> pin-status).
      const pins = await this._findPinsByPaymentTxid(txid)

      // 2. Observe the payment transaction itself on chain (best effort: a pin
      //    record is enough to answer 200, and the 202 path can be driven by
      //    the ledger). A 'not found' lookup means the tx is not observable
      //    (yet); a transport failure is propagated as a 500 below unless the
      //    payment is already known from the pins or the ledger.
      let txData = null
      let txLookupFailed = null
      try {
        txData = await this._getPaymentTx({
          paymentTxid: txid,
          wallet: this.adapters.wallet.bchWallet
        })
      } catch (err) {
        if (err.code === 'TX_NOT_FOUND') {
          txData = null
        } else {
          txLookupFailed = err
        }
      }

      if (pins.length > 0) {
        return {
          schemaVersion: 1,
          success: true,
          payment: this._formatPayment({ txid, txData, pin: pins[0] }),
          pins
        }
      }

      // 3. No pin record yet. A funded claim already recorded in the stager's
      //    settlement ledger means claim processing is still in flight (the
      //    async paid-pin-claim flow): 202 + Retry-After.
      const ledgerRecords = await this._findLedgerRecordsByPaymentTxid(txid)
      const inFlight = ledgerRecords.find(rec =>
        rec && ['verify', 'claim_pending', 'settled'].includes(rec.status)
      )
      if (inFlight) {
        return this._pendingPaymentResult({ txid, txData, ledgerRecord: inFlight })
      }

      if (txLookupFailed) throw txLookupFailed

      // 4. Payment observed on chain and young enough that the claim may still
      //    be broadcast/indexed: 202 + Retry-After.
      if (txData && this._isPaymentPending({ txData })) {
        return this._pendingPaymentResult({ txid, txData })
      }

      // 5. No claim is backed by this txid (unknown txid, or a payment whose
      //    claim never materialized).
      const err = new Error(`No pin claim is backed by payment txid ${txid}.`)
      err.status = 404
      err.code = 'PAYMENT_NOT_FOUND'
      throw err
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/getPinByPayment(): ', err)
      throw err
    }
  }

  // 'Claim still in flight' reply body for GET /ipfs/pin-by-payment/:txid. The
  // controller turns claimPending:true into HTTP 202 + a Retry-After header.
  _pendingPaymentResult ({ txid, txData, ledgerRecord }) {
    const result = {
      schemaVersion: 1,
      success: true,
      claimPending: true,
      paymentTxid: txid,
      retryAfter: PIN_BY_PAYMENT_RETRY_AFTER_SECONDS,
      payment: this._formatPayment({ txid, txData }),
      pins: []
    }
    if (ledgerRecord && ledgerRecord.cid) result.cid = ledgerRecord.cid
    return result
  }

  // Collect the pin record(s) backed by a payment txid, deduped by CID.
  // Sources, in order:
  //   1. The pin-service's sibling route (GET /ipfs/pin-by-payment/:txid),
  //      which is the authoritative pin record store (covers BCH-rail payments
  //      the stager never saw).
  //   2. The stager's settlement ledger (paymentTxid -> CID for payments the
  //      stager funded itself) enriched with a pin-status read, so the lookup
  //      still works against a pin-service that predates the by-payment route.
  async _findPinsByPaymentTxid (txid) {
    const pins = []
    const seen = new Set()

    const addPin = (record) => {
      const formatted = this._formatPinRecord(record, txid)
      if (!formatted) return
      // Only accept a record that is actually linked to this payment txid.
      if (formatted.paymentTxid !== txid) return
      if (seen.has(formatted.cid)) return
      seen.add(formatted.cid)
      pins.push(formatted)
    }

    const serviceRecords = await this._getPinServicePinsByPayment(txid)
    for (const record of serviceRecords) addPin(record)

    const ledgerRecords = await this._findLedgerRecordsByPaymentTxid(txid)
    for (const record of ledgerRecords) {
      const cid = record && record.cid
      if (!cid || seen.has(cid)) continue
      const pinRecord = await this._getPinRecord(cid)
      if (!pinRecord || typeof pinRecord !== 'object') continue
      addPin({ ...pinRecord, cid: pinRecord.cid || cid })
    }

    return pins
  }

  // Fetch the pin record(s) backed by a payment txid from the pin-service's
  // sibling route GET {pinServiceUrl}/ipfs/pin-by-payment/:txid. The live
  // pin-service returns a single-pin document (schemaVersion 1); a `pins`
  // array is also accepted so this extends a multi-pin provider.
  //
  // Fail-open: a 404 (no record, or an older pin-service without the route) or
  // any other error returns [], so the ledger + chain sources can still answer.
  async _getPinServicePinsByPayment (txid) {
    if (!txid || typeof txid !== 'string') return []
    if (!this.config.pinServiceUrl) return []

    const base = String(this.config.pinServiceUrl).replace(/\/+$/, '')
    const url = `${base}/ipfs/pin-by-payment/${encodeURIComponent(txid)}`

    try {
      const response = await this.axios.get(url, { timeout: 5000 })
      const data = response && response.data
      if (!data || typeof data !== 'object' || Array.isArray(data)) return []

      const records = Array.isArray(data.pins) ? data.pins : [data]
      return records.filter(record => record && typeof record === 'object' && record.cid)
    } catch (err) {
      const status = err && err.response && err.response.status
      if (status !== 404) {
        console.error(`[pin-by-payment] pin-service lookup failed for ${txid}: ${err.message || err}`)
      }
      return []
    }
  }

  // All settlement-ledger records that carry this BCH payment txid. Fail-open
  // (empty list): the ledger is an x402 accounting aid, not the receipt
  // authority, so a missing/unavailable ledger must not fail the lookup.
  async _findLedgerRecordsByPaymentTxid (txid) {
    const ledger = this.settlementLedger
    if (!ledger || typeof ledger.findByPaymentTxid !== 'function') return []

    try {
      const records = await ledger.findByPaymentTxid(txid)
      return Array.isArray(records) ? records : []
    } catch (err) {
      console.error(`[pin-by-payment] settlement ledger lookup failed for ${txid}: ${err.message || err}`)
      return []
    }
  }

  // Project a pin record for the public pin-by-payment document. Mirrors the
  // pin-service _formatPinByPayment() projection: only the public fields are
  // returned. The raw payment/claim TX objects (pobTxDetails, claimTxDetails)
  // and the internal retry bookkeeping (downloadTries, nextRetryAt, ...) must
  // never leak into a public verifiability document.
  _formatPinRecord (pin, fallbackTxid) {
    // A Mongoose document exposes its fields through toObject(); direct
    // property access works either way, so accept both shapes.
    const doc = pin && typeof pin.toObject === 'function' ? pin.toObject() : pin
    if (!doc || typeof doc !== 'object') return null

    const {
      cid, filename, claimTxid, validClaim, dataPinned, satsPaid,
      payoutAddress, paymentKind, address, fileSize, recordTime,
      lighthouseStatus, lighthouseCid, downloadLink, viewLink,
      registryTxid, epochValidFromHeight, epochSatsPerMb
    } = doc

    if (!cid || typeof cid !== 'string') return null

    const paymentTxid = String(doc.paymentTxid || doc.proofOfBurnTxid || fallbackTxid || '').toLowerCase()

    // PS010 §2.4: derive the label from dataPinned / validClaim only; a stored
    // pinStatus key is never trusted.
    const pinStatus = derivePinStatus({ dataPinned, validClaim })

    const out = {
      paymentTxid,
      proofOfBurnTxid: paymentTxid,
      cid,
      pinStatus,
      validClaim: validClaim === undefined ? null : validClaim,
      dataPinned: Boolean(dataPinned),
      pinned: Boolean(dataPinned)
    }

    if (filename !== undefined) out.filename = filename
    if (claimTxid !== undefined) out.claimTxid = claimTxid
    if (satsPaid !== undefined) {
      out.satsPaid = satsPaid
      out.paid = satsPaid
    }
    if (payoutAddress !== undefined) out.payoutAddress = payoutAddress
    if (paymentKind !== undefined) out.paymentKind = paymentKind
    if (address !== undefined) out.address = address
    if (fileSize !== undefined) out.fileSize = fileSize
    if (recordTime !== undefined) {
      out.recordTime = recordTime
      out.time = recordTime
      const ms = Number(recordTime)
      if (Number.isFinite(ms) && ms > 0) out.recordedAt = new Date(ms).toISOString()
    }
    if (lighthouseStatus !== undefined) out.lighthouseStatus = lighthouseStatus
    if (lighthouseCid !== undefined) out.lighthouseCid = lighthouseCid
    if (downloadLink !== undefined) out.downloadLink = downloadLink
    if (viewLink !== undefined) out.viewLink = viewLink

    // Registry-tier provenance. Omitted (not null/undefined) for Phase-1
    // records so a client can test for presence.
    if (registryTxid !== undefined && registryTxid !== null) out.registryTxid = registryTxid
    if (epochValidFromHeight !== undefined && epochValidFromHeight !== null) out.epochValidFromHeight = epochValidFromHeight
    if (epochSatsPerMb !== undefined && epochSatsPerMb !== null) out.epochSatsPerMb = epochSatsPerMb

    return out
  }

  // Build the `payment` block of the pin-by-payment document: the reference
  // document's payment fields (paymentTxid / proofOfBurnTxid / satsPaid / paid
  // / payoutAddress / paymentKind / recordTime / recordedAt) plus the observed
  // on-chain status of the payment transaction (rail, asset, confirmed,
  // blockHeight, blockTime). The pin record's validated amount is the authority
  // for satsPaid; nothing is re-derived from raw tx outputs (unit ambiguity).
  _formatPayment ({ txid, txData, pin }) {
    const payment = {
      paymentTxid: txid,
      proofOfBurnTxid: txid,
      rail: 'bch',
      asset: 'BCH'
    }

    if (pin) {
      if (pin.satsPaid !== undefined && Number.isFinite(Number(pin.satsPaid))) {
        payment.satsPaid = Number(pin.satsPaid)
        payment.paid = payment.satsPaid
        payment.amount = payment.satsPaid
      }
      if (pin.payoutAddress !== undefined) payment.payoutAddress = pin.payoutAddress
      if (pin.paymentKind !== undefined) payment.paymentKind = pin.paymentKind
      if (pin.recordTime !== undefined) {
        payment.recordTime = pin.recordTime
        if (pin.recordedAt !== undefined) payment.recordedAt = pin.recordedAt
      }
    }

    if (txData && typeof txData === 'object') {
      const height = Number(
        txData.height ?? txData.blockHeight ?? txData.blockheight ?? txData.block_height
      )
      const confirmations = Number(txData.confirmations)
      const confirmed =
        (Number.isFinite(confirmations) && confirmations > 0) ||
        (Number.isFinite(height) && height > 0)

      payment.confirmed = confirmed
      if (Number.isFinite(height) && height > 0) payment.blockHeight = height

      const blockTime = Number(txData.time ?? txData.blocktime ?? txData.blockTime)
      if (Number.isFinite(blockTime) && blockTime > 0) payment.blockTime = blockTime
    } else if (pin) {
      // A pin record only exists after the pin-service validated the claim,
      // which requires the payment tx to be on chain.
      payment.confirmed = true
    }

    return payment
  }

  // True when the payment has been observed but is young enough that the pin
  // claim may still be in flight / not yet indexed by the pin-service.
  _isPaymentPending ({ txData }) {
    const info = txData || {}
    const height = Number(info.height ?? info.blockHeight ?? info.blockheight ?? info.block_height)
    const confirmations = Number(info.confirmations)
    const hasBlock =
      (Number.isFinite(height) && height > 0) ||
      (Number.isFinite(confirmations) && confirmations > 0)

    const timeSec = Number(info.time ?? info.blocktime ?? info.blockTime)
    if (Number.isFinite(timeSec) && timeSec > 0) {
      return (this.nowFn() - timeSec * 1000) < DEFAULT_PIN_BY_PAYMENT_PENDING_WINDOW_MS
    }

    // No timestamp: an unconfirmed tx is treated as fresh (observed in the
    // mempool, not yet mined); a mined tx with no timestamp is treated as old.
    return !hasBlock
  }

  // Flag gate for the async paid-pin-claim flow. Env is read per call (so a
  // restart-only flip is enough and tests can toggle it); falls back to
  // config.x402.asyncClaimEnabled. Default on: set X402_ASYNC_CLAIM=false to
  // restore the sync path.
  _isAsyncClaimEnabled () {
    const raw = process.env.X402_ASYNC_CLAIM
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const normalized = String(raw).trim().toLowerCase()
      if (['false', '0', 'no', 'off'].includes(normalized)) return false
      if (['true', '1', 'yes', 'on'].includes(normalized)) return true
    }
    return Boolean(this.config?.x402?.asyncClaimEnabled ?? true)
  }

  // Lazily create the background claim runner when one was not injected (unit
  // tests constructing IpfsUseCases directly).
  _getClaimRunner () {
    if (this.claimRunner) return this.claimRunner
    this.claimRunner = new X402ClaimRunner({
      ipfsUseCases: this,
      settlementLedger: this.settlementLedger,
      config: this.config
    })
    return this.claimRunner
  }

  // Generate a Pin Claim for a file paid for over x402 (USDC on Base).
  //
  // The @x402/express middleware has already verified the client's
  // PAYMENT-SIGNATURE header with a facilitator before this runs. This method:
  //
  // 1. Validates the inputs and resolves the REAL size of the CID (master's
  //    stat() path); a client-declared size is never trusted for pricing.
  // 2. Quotes the council-set price (sats/MB from the pin-service) through
  //    master's getBchCost() / requiredSatsBCH() fee schedule.
  // 3. Validates that the x402 amount covers the size-based USDC quote AND the
  //    USDC equivalent of the sats the stager is about to spend. Underpayment
  //    is rejected with a 402, so the middleware never settles the payment.
  // 4. Funds the BCH payment from the stager wallet, then proceeds through
  //    master's existing createPinClaim() -> psffpp.createPinClaimBCH() path.
  async generatePinClaim (inObj = {}) {
    // Per-phase wall-clock timings for the paid (x402) path. Logging only:
    // nothing here changes behavior, retries, or timeouts.
    const timingStart = this.nowFn()
    const timings = { validate: 0, fund: 0, claim: 0, settle: 0 }
    let phase = 'validate'
    let phaseStart = timingStart
    let failedPhase = null
    let paymentTxid

    try {
      const { cid, filename, x402Payment } = inObj

      // Input validation, matching createPinClaim().
      if (!cid || typeof cid !== 'string') {
        throw new Error('cid required to create a pin claim.')
      }

      // Dedupe: a CID that already has a valid pin claim must never be charged
      // again (and must never broadcast/settle a second time). Checked before
      // the x402 payment requirement so an already-pinned CID returns 200 with
      // the existing claim even when no payment header is present. The HTTP
      // pre-check middleware also runs this check before the x402 402 gate.
      const alreadyPinned = await this.checkAlreadyPinned({ cid })
      if (alreadyPinned) {
        if (alreadyPinned.claimPending) {
          // A broadcast-but-unconfirmed claim for this CID: never charge again.
          // But a REPLAYED payment payload must still be rejected as a replay
          // (not reported as a successful pending claim), so keep the replay
          // rejection contract for an already-used payment reference.
          if (x402Payment && typeof this.settlementLedger?.checkPayment === 'function') {
            const replayCheck = await this.settlementLedger.checkPayment({ payment: x402Payment })
            if (replayCheck && replayCheck.replay) {
              throw paymentRequiredError(
                `x402 payment rejected: ${replayCheck.reason || 'payment reference has already been used'}`
              )
            }
          }
          console.log(`[x402] CID ${cid} has a pending pin claim (${alreadyPinned.claimTxid || alreadyPinned.paymentTxid || 'in progress'}); returning claimPending without charging.`)
        } else {
          console.log(`[x402] CID ${cid} already has a valid pin claim (${alreadyPinned.claimTxid}); returning alreadyPinned without charging.`)
        }
        return alreadyPinned
      }

      if (!filename || typeof filename !== 'string') {
        throw new Error('filename required to create a pin claim.')
      }

      if (!x402Payment) {
        throw paymentRequiredError('x402 payment is required to generate a pin claim.')
      }

      // Resolve the real file size from the CID. This uses master's stat() path
      // and the same 100 MB cap as upload().
      const stats = await this.stat({ cid })
      const fileSizeBytes = Number(stats?.fileSize)
      if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) {
        throw new Error(`Could not determine the size of CID ${cid}.`)
      }
      if (fileSizeBytes > MAX_FILE_SIZE_BYTES) {
        throw new Error(`File exceeds max file size of ${MAX_FILE_SIZE_BYTES}`)
      }

      // Council quote from the pin-service (PS010 v2.0.0 §6).
      const { address: payoutAddress, satsRequired } = await this.getBchCost({
        sizeInMb: fileSizeBytes / 1e6
      })

      // Payment -> price validation. The required USDC is the greater of the
      // size-based dynamic quote and the USDC equivalent of the sats the stager
      // is about to spend on the BCH claim. Shared with the 402 middleware so
      // the quoted amount and the accepted amount always agree.
      const { sizeQuote, requiredUsdcAtomic } = await computeRequiredUsdcAtomic({
        pricingProvider: this.pricingProvider,
        fileSizeBytes,
        satsRequired
      })

      // Quote authority for the replay window: a payment that covered the 402
      // quote for THIS cid is accepted even if a later spot/sats tick made the
      // freshly computed requirement slightly higher. effective required is
      // min(computed, recorded quote); a payment below both is still rejected.
      let effectiveRequiredUsdcAtomic = requiredUsdcAtomic
      const recordedQuote = typeof this.quoteStore?.lookup === 'function'
        ? this.quoteStore.lookup(cid)
        : null
      if (recordedQuote) {
        const effective = minUsdcAtomic(requiredUsdcAtomic, recordedQuote.amountAtomic)
        if (effective) {
          effectiveRequiredUsdcAtomic = effective
          if (effective !== String(requiredUsdcAtomic)) {
            console.log(
              `[x402] honoring recorded 402 quote for CID ${cid}: ` +
              `${recordedQuote.amountAtomic} atomic (fresh quote ${requiredUsdcAtomic} atomic).`
            )
          }
        }
      }
      const requiredUsdc = Number(effectiveRequiredUsdcAtomic) / 1e6

      const paymentCheck = validatePaymentCoversQuote({
        payment: x402Payment,
        requiredUsdcAtomic: effectiveRequiredUsdcAtomic,
        requiredUsdc,
        payTo: this.config.x402?.usdcPayToAddress
      })

      if (!paymentCheck.covered) {
        throw paymentRequiredError(`x402 payment rejected: ${paymentCheck.reason}`)
      }
      console.log(
        `x402 payment covers quote: paid ${paymentCheck.paidUsdc} USDC >= required ${paymentCheck.requiredUsdc} USDC ` +
        `(${satsRequired} sats / ${sizeQuote.satsPerMb} sats per MB)`
      )

      // Replay protection: check + reserve the payment reference in the
      // persisted settlement ledger before spending any BCH. A repeated
      // payment payload is rejected, not double-counted.
      const paymentReference = getPaymentReference(x402Payment)
      const facilitatorUsed = getPaymentFacilitator(paymentReference)

      const reservation = await this.settlementLedger.reservePayment({
        reference: paymentReference,
        payment: x402Payment,
        facilitator: facilitatorUsed,
        cid,
        filename
      })

      if (!reservation.ok) {
        console.error(`[x402] replay rejected for payment reference ${paymentReference}`)
        throw paymentRequiredError(
          `x402 payment rejected: ${reservation.reason || 'payment reference has already been used'}`
        )
      }

      // Payment verification + quote check (and replay reservation) all ran
      // before any BCH was spent: everything up to here is the validate phase.
      timings.validate = this.nowFn() - phaseStart
      phaseStart = this.nowFn()
      phase = 'fund'

      let claim

      try {
        // Idempotent retry after a failed claim (e.g. an nginx 504 cut the
        // response after the BCH funding tx was already broadcast): the ledger
        // keeps the paymentTxid that the failed attempt broadcast, and
        // reservePayment() above preserves it across failed -> verify. Reuse
        // that txid instead of broadcasting a second funding tx, but ONLY if
        // the tx is actually on chain. An unavailable/empty lookup (the
        // broadcast never landed) falls through to fresh funding below.
        const priorPaymentTxid = reservation.record?.paymentTxid || null
        if (priorPaymentTxid) {
          paymentTxid = await this._reusePaymentTxidIfOnChain({
            paymentTxid: priorPaymentTxid,
            reference: reservation.reference || paymentReference,
            payoutAddress
          })
        }

        if (!paymentTxid) {
          // Fund the BCH payment from the stager wallet (broadcast once).
          paymentTxid = await this._fundBchPayment({ address: payoutAddress, satsRequired })
        }
        timings.fund = this.nowFn() - phaseStart
        phaseStart = this.nowFn()
        phase = 'claim'

        // Async paid-pin-claim flow (Option B: fund sync, claim async). The
        // BCH funding tx is already broadcast: mark the payment consumed and
        // the claim pending in the ledger, enqueue the background claim, and
        // return immediately so the x402 middleware can settle + flush 202.
        // Flag off keeps the sync path below unchanged.
        if (this._isAsyncClaimEnabled()) {
          const claimRunner = this._getClaimRunner()
          const reference = reservation.reference || paymentReference

          await this.settlementLedger.markClaimPending({
            reference,
            payment: x402Payment,
            facilitator: facilitatorUsed,
            paymentTxid,
            cid,
            filename
          })

          timings.claim = 0
          timings.settle = 0
          phase = 'done'

          // Nothing may throw between markClaimPending and the return: the
          // payment is consumed and USDC settles on the 202.
          try {
            claimRunner.enqueue({ cid, filename, reference, paymentTxid })
          } catch (err) {
            console.error(`[x402] async claim enqueue failed cid=${cid}:`, err.message || err)
          }

          this._logPinClaimTiming({
            cid,
            paymentTxid,
            ok: true,
            failedPhase: null,
            timings,
            totalMs: this.nowFn() - timingStart
          })

          return {
            success: true,
            claimPending: true,
            cid,
            paymentTxid,
            x402: {
              payer: x402Payment.from,
              scheme: x402Payment.scheme,
              network: x402Payment.network,
              nonce: x402Payment.nonce,
              reference: paymentReference,
              facilitator: facilitatorUsed,
              amountAtomic: paymentCheck.paidAtomic,
              amountUsdc: paymentCheck.paidUsdc,
              requiredUsdc: paymentCheck.requiredUsdc
            }
          }
        }

        // Proceed through master's existing createPinClaimBCH path, retrying the
        // claim (not the broadcast) while the freshly broadcast BCH tx
        // propagates to the indexer.
        claim = await this._createPinClaimWithRetry({ cid, filename, paymentTxid })
        timings.claim = this.nowFn() - phaseStart
        phaseStart = this.nowFn()
        phase = 'settle'

        // Mark the payment consumed and link USDC-in -> BCH-out.
        await this.settlementLedger.markSettled({
          reference: reservation.reference || paymentReference,
          payment: x402Payment,
          facilitator: facilitatorUsed,
          paymentTxid,
          claimTxid: claim.claimTxid
        })
        timings.settle = this.nowFn() - phaseStart
        phase = 'done'
      } catch (err) {
        failedPhase = phase
        if (timings[failedPhase] === 0) {
          timings[failedPhase] = this.nowFn() - phaseStart
        }

        // Leave the payment unconsumed (status failed) so the same payment
        // reference can be retried after operator intervention.
        try {
          await this.settlementLedger.markFailed({
            reference: reservation.reference || paymentReference,
            payment: x402Payment,
            facilitator: facilitatorUsed,
            error: err,
            paymentTxid: paymentTxid || null
          })
        } catch (ledgerErr) {
          console.error('[x402] failed to mark ledger record as failed: ', ledgerErr.message || ledgerErr)
        }

        throw err
      }

      this._logPinClaimTiming({
        cid,
        paymentTxid,
        ok: true,
        failedPhase: null,
        timings,
        totalMs: this.nowFn() - timingStart
      })

      return {
        success: true,
        paymentTxid,
        claimTxid: claim.claimTxid,
        x402: {
          payer: x402Payment.from,
          scheme: x402Payment.scheme,
          network: x402Payment.network,
          nonce: x402Payment.nonce,
          reference: paymentReference,
          facilitator: facilitatorUsed,
          amountAtomic: paymentCheck.paidAtomic,
          amountUsdc: paymentCheck.paidUsdc,
          requiredUsdc: paymentCheck.requiredUsdc
        }
      }
    } catch (err) {
      if (!failedPhase) {
        failedPhase = phase
        if (timings[failedPhase] === 0) {
          timings[failedPhase] = this.nowFn() - phaseStart
        }
      }
      this._logPinClaimTiming({
        cid: inObj.cid,
        paymentTxid,
        ok: false,
        failedPhase,
        timings,
        totalMs: this.nowFn() - timingStart
      })
      console.error('Error in ipfs-use-cases.js/generatePinClaim(): ', err)
      throw err
    }
  }

  // One structured timing line for every generatePinClaim() run (success and
  // failure). Logging only; never throws.
  _logPinClaimTiming ({ cid, paymentTxid, ok, failedPhase, timings, totalMs }) {
    const line =
      `[x402] generatePinClaim timing cid=${cid || 'none'} ` +
      `paymentTxid=${paymentTxid || 'none'} ok=${ok} ` +
      `failedPhase=${failedPhase || 'none'} ` +
      `validate=${timings.validate} fund=${timings.fund} ` +
      `claim=${timings.claim} settle=${timings.settle} ` +
      `total=${totalMs}`

    if (ok) {
      console.log(line)
    } else {
      console.error(line)
    }
  }

  // Fetch the stager wallet's spendable BCH UTXOs for pin-claim funding,
  // bypassing minimal-slp-wallet's initialize() (its consumer-api proxy is
  // IPFS-coordinated, lags, and periodically 422s with "No BCH Wallet Service
  // provider available yet").
  //
  // Source order — consumer-api FIRST, fulcrum only as a LAST RESORT:
  //  1..N. Consumer-api sources from config.x402.utxoConsumerUrls, in order:
  //        POST {base}/bch/utxos with { address }
  //        -> [ { bchUtxos: [ { height, tx_hash, tx_pos, value, isSlp }, ... ] } ]
  //        (a non-array `data` carrying bchUtxos is also accepted). Each item is
  //        tagged with `isSlp`; SLP token UTXOs (isSlp === true) are filtered
  //        out. bch.fullstack.cash (fulcrum) has aggressive rate limits, so the
  //        consumer-api is the intended primary source.
  //  Last. Fulcrum via bch-api (rate-limited, last resort only):
  //        GET {bchApiUrl}/fulcrum/utxos/<address>
  //        -> { success: true, utxos: [{ height, tx_hash, tx_pos, value }, ...] }
  //        Note: the stager wallet holds no SLP tokens, and fulcrum does not
  //        report `isSlp`, so every UTXO it returns is used.
  //
  // Each source in turn: a throw, an unusable response shape, or an empty list
  // logs a warn naming the source and falls through to the next one. The first
  // non-empty valid list is returned immediately (loudly logged when it was not
  // the first/preferred source).
  //
  // If every source fails, throws 'UTXO fetch failed: ...' (a transient error).
  // If at least one source answered validly but all answers were empty, returns
  // [] (the caller then throws the transient 'UTXO list is empty').
  async _fetchFundingUtxos (address) {
    if (!address || typeof address !== 'string') {
      throw new Error('UTXO fetch failed: address is required to fetch UTXOs.')
    }

    const timeout = UTXO_FETCH_TIMEOUT_MS
    const normalize = (utxo) => ({
      tx_hash: utxo?.tx_hash ?? utxo?.txid,
      tx_pos: utxo?.tx_pos ?? utxo?.vout,
      value: utxo?.value,
      height: utxo?.height
    })

    // Ordered source list: consumer-api sources first (in list order), then
    // fulcrum as the last resort.
    const configuredConsumerUrls = this.config?.x402?.utxoConsumerUrls
    const consumerUrls = (
      Array.isArray(configuredConsumerUrls) && configuredConsumerUrls.length > 0
        ? configuredConsumerUrls
        : ['https://free-bch.fullstack.cash/', 'https://cashstack.tokentiger.com/']
    )
      .map(url => String(url).trim().replace(/\/+$/, ''))
      .filter(url => url.length > 0)

    const fulcrumBase = String(
      this.config?.x402?.bchApiUrl || 'https://bch.fullstack.cash/v6'
    ).replace(/\/+$/, '')

    const consumerSources = consumerUrls.map(base => {
      const url = `${base}/bch/utxos`
      return {
        url,
        kind: 'consumer',
        fetch: async () => {
          const response = await this.axios.post(url, { address }, { timeout })
          const data = response?.data
          const entry = Array.isArray(data) ? data[0] : data
          if (!Array.isArray(entry?.bchUtxos)) {
            throw new Error('response did not contain a bchUtxos array')
          }
          return entry.bchUtxos
            .filter(utxo => utxo?.isSlp !== true)
            .map(normalize)
        }
      }
    })

    const fulcrumUrl = `${fulcrumBase}/fulcrum/utxos/${address}`
    const sources = [
      ...consumerSources,
      {
        url: fulcrumUrl,
        kind: 'fulcrum',
        fetch: async () => {
          const response = await this.axios.get(fulcrumUrl, { timeout })
          const data = response?.data
          if (data?.success !== true || !Array.isArray(data.utxos)) {
            throw new Error(
              `response was not usable (success=${data?.success}, ` +
              `utxos is array=${Array.isArray(data?.utxos)})`
            )
          }
          // The stager wallet holds no SLP tokens and fulcrum does not report
          // `isSlp`, so every UTXO it returns is used.
          return data.utxos.map(normalize)
        }
      }
    ]

    const failures = []
    let sawValidEmpty = false

    // Serve a fresh, non-empty snapshot from the short-lived cache when we have
    // one for this address (avoids a second ~4s consumer-api round trip within
    // the same claim). Empty results are never cached: a retry must see fresh
    // data. The entry is dropped once wallet.send() has spent the UTXOs.
    const cacheTtlMs = Number(this.config?.x402?.utxoCacheTtlMs) > 0
      ? Number(this.config.x402.utxoCacheTtlMs)
      : UTXO_CACHE_TTL_MS
    if (!this.utxoCache) this.utxoCache = new Map()
    const cached = this.utxoCache.get(address)
    if (cached && (this.nowFn() - cached.ts) < cacheTtlMs) {
      return cached.utxos.map(u => ({ ...u }))
    }

    for (let i = 0; i < sources.length; i++) {
      const source = sources[i]
      const startedAt = Date.now()

      let utxos
      try {
        utxos = await source.fetch()
      } catch (err) {
        const msg = String(err?.message || err)
        const elapsedMs = Date.now() - startedAt
        failures.push(`${source.url}: ${msg}`)
        console.warn(`[x402] UTXO source ${source.url} failed after ${elapsedMs} ms: ${msg}`)
        continue
      }

      const elapsedMs = Date.now() - startedAt

      if (!Array.isArray(utxos) || utxos.length === 0) {
        // A valid but empty answer is not an error: the next source may already
        // see a UTXO this one has not indexed yet.
        sawValidEmpty = true
        failures.push(`${source.url}: returned an empty list`)
        console.warn(`[x402] UTXO source ${source.url} returned an empty list after ${elapsedMs} ms`)
        continue
      }

      if (i > 0) {
        // The preferred source(s) did not answer during a paid request: log it
        // loudly so an operator sees the degraded path in the stager log. The
        // response time is included: ~4000 ms = consumer-api, ~130 ms = fulcrum.
        if (source.kind === 'fulcrum') {
          console.warn(
            `[x402] UTXO last-resort source (fulcrum) answered 200 in ${elapsedMs} ms ` +
            `with ${utxos.length} UTXO(s) — all consumer sources failed: ${failures.join('; ')}`
          )
        } else {
          console.warn(
            `[x402] UTXO source fallback: ${source.url} answered 200 in ${elapsedMs} ms ` +
            `with ${utxos.length} UTXO(s); earlier sources failed: ${failures.join('; ')}`
          )
        }
      }

      // Cache the non-empty snapshot for the short window (see UTXO_CACHE_TTL_MS).
      this.utxoCache.set(address, {
        utxos: utxos.map(u => ({ ...u })),
        ts: this.nowFn()
      })

      return utxos
    }

    if (sawValidEmpty) {
      // At least one source answered validly with no spendable UTXOs: that is a
      // valid answer (nothing to spend yet). The caller throws the transient
      // 'UTXO list is empty' and retries on its schedule.
      return []
    }

    throw new Error(`UTXO fetch failed: ${failures.join('; ')}`)
  }

  // Broadcast the BCH payment that funds a pin claim, from the stager wallet.
  //
  // Every attempt fetches a fresh UTXO set directly (consumer-api sources,
  // with fulcrum as a last resort) and injects it into the wallet's UTXO store
  // before calling wallet.send(). wallet.initialize() is never called: it
  // fetches via the (lagging / down) consumer-api and overwrites the store.
  //
  // Retries only transient conditions: an empty UTXO list or a failed UTXO
  // fetch. wallet.send() throws the empty-UTXO error before any transaction is
  // built or broadcast, so retrying can not double-spend. Every other error
  // (insufficient balance, etc.) is thrown immediately.
  async _fundBchPayment (inObj = {}) {
    const { address, satsRequired } = inObj

    const wallet = this.adapters.wallet.bchWallet
    if (typeof wallet.send !== 'function') {
      throw new Error('The BCH wallet does not implement send(). Can not fund the pin claim.')
    }

    // `address` above is the PAYOUT destination (the pin-service pool address).
    // The funding UTXOs must be fetched for the WALLET's own address — the one
    // the wallet signs for. Fetching the payout address's UTXOs and injecting
    // them into the wallet store builds a tx that spends someone else's coins
    // and fails node script verification (mandatory-script-verify-flag-failed).
    const walletAddress = wallet.walletInfo?.address || wallet.walletInfo?.cashAddress
    if (!walletAddress || typeof walletAddress !== 'string') {
      throw new Error('The BCH wallet does not expose its address; cannot fetch funding UTXOs.')
    }

    // Serialize funding per wallet address: two claims arriving together must
    // not read the same UTXO snapshot and build conflicting transactions (the
    // second would fail with already-spent inputs). The wait is at most one
    // funding cycle (a few seconds).
    return this._withFundingLock(walletAddress, () =>
      this._fundBchPaymentLocked({ address, satsRequired, wallet, walletAddress })
    )
  }

  // Simple promise-chain mutex, keyed by wallet address.
  async _withFundingLock (address, fn) {
    if (!this.fundingLocks) this.fundingLocks = new Map()
    const key = String(address || 'default')
    const prev = this.fundingLocks.get(key) || Promise.resolve()
    let release
    const gate = new Promise(resolve => { release = resolve })
    const queued = prev.then(() => gate)
    this.fundingLocks.set(key, queued)

    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.fundingLocks.get(key) === queued) this.fundingLocks.delete(key)
    }
  }

  async _fundBchPaymentLocked ({ address, satsRequired, wallet, walletAddress }) {
    const cfg = this._getFundRetryConfig()
    let lastError

    for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
      let fetchMs = 0
      let sendMs = 0
      let phaseStart = this.nowFn()
      try {
        // Re-fetch the wallet's UTXO set on every attempt (the chain / indexer
        // may have moved since the previous attempt).
        const utxos = await this._fetchFundingUtxos(walletAddress)
        fetchMs = this.nowFn() - phaseStart
        if (!utxos || utxos.length === 0) {
          throw new Error('UTXO list is empty')
        }

        // Consume the short-lived snapshot at build time: a second claim must
        // not reuse UTXOs this one is about to spend.
        if (this.utxoCache) this.utxoCache.delete(walletAddress)

        wallet.utxos = wallet.utxos || {}
        wallet.utxos.utxoStore = {
          ...(wallet.utxos.utxoStore || {}),
          bchUtxos: utxos
        }

        let paymentTxid
        phaseStart = this.nowFn()
        try {
          paymentTxid = await wallet.send([{ address, amountSat: satsRequired }])
        } finally {
          sendMs = this.nowFn() - phaseStart
        }
        if (!paymentTxid) {
          throw new Error('Failed to broadcast the BCH payment for the pin claim.')
        }

        // Those UTXOs are now spent: keep the cache clear for the next claim.
        if (this.utxoCache) this.utxoCache.delete(walletAddress)

        console.log(
          `[x402] BCH funding timing attempt=${attempt}/${cfg.attempts} ok=true ` +
          `fetchMs=${fetchMs} sendMs=${sendMs}`
        )
        if (attempt > 1) {
          console.log(`[x402] BCH funding succeeded on attempt ${attempt}/${cfg.attempts} (UTXO fetch recovered).`)
        }
        return paymentTxid
      } catch (err) {
        lastError = err

        console.log(
          `[x402] BCH funding timing attempt=${attempt}/${cfg.attempts} ok=false ` +
          `fetchMs=${fetchMs} sendMs=${sendMs}`
        )

        const reason = String(err.message || err).replace(/\.$/, '')

        // Only the pre-broadcast empty-UTXO / failed-fetch conditions are transient.
        if (!this._isTransientUtxoError(err) || attempt >= cfg.attempts) {
          // Log the final outcome too, so a 422 carries its error text in the log.
          console.warn(
            `[x402] BCH funding attempt ${attempt}/${cfg.attempts} failed: ` +
            `${reason}` +
            (attempt >= cfg.attempts
              ? ' (attempts exhausted — giving up)'
              : ' (non-transient — not retrying)')
          )
          break
        }

        const delayMs = this._claimRetryDelay(attempt, cfg)
        console.warn(
          `[x402] BCH funding attempt ${attempt}/${cfg.attempts} failed: ` +
          `${reason}. ` +
          `Re-fetching UTXOs in ${delayMs}ms.`
        )
        await this.sleep(delayMs)
      }
    }

    // Surface the original error (insufficient balance, exhausted retries, ...).
    throw lastError
  }

  // True for the transient pre-broadcast UTXO errors: minimal-slp-wallet's
  // empty-UTXO errors and our own 'UTXO fetch failed: ...' error.
  _isTransientUtxoError (err) {
    const message = String(err?.message || err || '')
    return TRANSIENT_UTXO_ERROR.test(message)
  }

  // Retry configuration for funding the pin claim from the stager wallet.
  // Retries happen only on transient UTXO errors (empty list or failed fetch).
  // Env overrides:
  //   X402_FUND_RETRY_ATTEMPTS      (default 5 attempts = 1 try + 4 retries)
  //   X402_FUND_RETRY_DELAYS_MS     (default 5000,30000,90000,180000)
  //   X402_FUND_RETRY_BASE_DELAY_MS (default 5000, only with a multiplier/max envelope)
  //   X402_FUND_RETRY_MULTIPLIER    (default 3 -> 5s, 15s, 45s)
  //   X402_FUND_RETRY_MAX_DELAY_MS  (default 180000)
  //
  // delaysMs precedence: env CSV > (env base/multiplier/max set at call time ->
  // null, i.e. the exponential envelope) > config.x402.fundRetryDelaysMs >
  // the code default schedule.
  _getFundRetryConfig () {
    const x = this.config?.x402 || {}
    const parseNum = (value) => {
      if (value === undefined || value === null || value === '') return undefined
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
    }

    const attemptsRaw = parseNum(process.env.X402_FUND_RETRY_ATTEMPTS) ??
      parseNum(x.fundRetryAttempts)
    const attempts = Math.max(1, Math.floor(attemptsRaw ?? 5))

    // Exponential envelope: env > config > code defaults. Only values set in
    // the environment at call time count as an explicit envelope request;
    // config always carries defaults for these keys, so treating config as
    // explicit would disable the default delay schedule.
    const envBaseDelayMs = parseNum(process.env.X402_FUND_RETRY_BASE_DELAY_MS)
    const envMultiplier = parseNum(process.env.X402_FUND_RETRY_MULTIPLIER)
    const envMaxDelayMs = parseNum(process.env.X402_FUND_RETRY_MAX_DELAY_MS)
    const baseDelayMs = envBaseDelayMs ?? parseNum(x.fundRetryBaseDelayMs) ?? 5000
    const multiplier = envMultiplier ?? parseNum(x.fundRetryMultiplier) ?? 3
    const maxDelayMs = envMaxDelayMs ?? parseNum(x.fundRetryMaxDelayMs) ?? 180000

    const envExplicitEnvelope = envBaseDelayMs !== undefined ||
      envMultiplier !== undefined || envMaxDelayMs !== undefined

    // Default schedule: 5s / 30s / 90s / 180s (5 attempts, ~5 min total).
    // A slp-indexer or consumer-api outage can last minutes, so the original
    // 5s/15s/45s (~65s) envelope could be exhausted while the UTXO fetch is
    // still returning an empty set.
    const DEFAULT_DELAYS_MS = [5000, 30000, 90000, 180000]
    const configDelaysMs = Array.isArray(x.fundRetryDelaysMs)
      ? x.fundRetryDelaysMs.map(parseNum).filter(val => val !== undefined)
      : []

    let delaysMs = envExplicitEnvelope
      ? null
      : (configDelaysMs.length > 0 ? configDelaysMs : DEFAULT_DELAYS_MS)
    const rawDelays = (process.env.X402_FUND_RETRY_DELAYS_MS || '').trim()
    if (rawDelays) {
      const parsed = rawDelays
        .split(',')
        .map(part => parseNum(part.trim()))
        .filter(val => val !== undefined)
      if (parsed.length > 0) delaysMs = parsed
    }

    return { attempts, baseDelayMs, multiplier, maxDelayMs, delaysMs }
  }

  // Retry configuration for the broadcast -> claim handoff. Env overrides:
  //   X402_CLAIM_RETRY_ATTEMPTS     (default 3)
  //   X402_CLAIM_RETRY_BASE_DELAY_MS (default 5000)
  //   X402_CLAIM_RETRY_MULTIPLIER    (default 3 -> 5s then 15s; 45s for a 4th attempt)
  //   X402_CLAIM_RETRY_MAX_DELAY_MS  (default 60000)
  //   X402_CLAIM_RETRY_DELAYS_MS     (optional explicit CSV, e.g. '5000,15000,45000')
  _getClaimRetryConfig () {
    const x = this.config?.x402 || {}
    const parseNum = (value) => {
      if (value === undefined || value === null || value === '') return undefined
      const parsed = Number(value)
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
    }

    const attemptsRaw = parseNum(process.env.X402_CLAIM_RETRY_ATTEMPTS) ??
      parseNum(x.claimRetryAttempts) ?? 3
    const attempts = Math.max(1, Math.floor(attemptsRaw))
    const baseDelayMs = parseNum(process.env.X402_CLAIM_RETRY_BASE_DELAY_MS) ??
      parseNum(x.claimRetryBaseDelayMs) ?? 5000
    const multiplier = parseNum(process.env.X402_CLAIM_RETRY_MULTIPLIER) ??
      parseNum(x.claimRetryMultiplier) ?? 3
    const maxDelayMs = parseNum(process.env.X402_CLAIM_RETRY_MAX_DELAY_MS) ??
      parseNum(x.claimRetryMaxDelayMs) ?? 60000

    let delaysMs = null
    const rawDelays = (process.env.X402_CLAIM_RETRY_DELAYS_MS || '').trim()
    if (rawDelays) {
      const parsed = rawDelays
        .split(',')
        .map(part => parseNum(part.trim()))
        .filter(val => val !== undefined)
      if (parsed.length > 0) delaysMs = parsed
    }

    return { attempts, baseDelayMs, multiplier, maxDelayMs, delaysMs }
  }

  // Delay before the next attempt (attempt is the 1-based attempt that just
  // failed). Exponential backoff capped at maxDelayMs, or explicit CSV delays.
  // Shared by the pin-claim retry and the BCH funding retry.
  _claimRetryDelay (attempt, cfg) {
    if (cfg.delaysMs && cfg.delaysMs.length > 0) {
      const idx = Math.min(attempt - 1, cfg.delaysMs.length - 1)
      return Math.floor(cfg.delaysMs[idx])
    }

    const raw = cfg.baseDelayMs * Math.pow(cfg.multiplier, attempt - 1)
    return Math.floor(Math.min(raw, cfg.maxDelayMs))
  }

  // Retry createPinClaim while the freshly broadcast BCH funding tx propagates
  // to the indexer. Retries the claim only; the broadcast is never repeated.
  async _createPinClaimWithRetry (inObj = {}) {
    const { cid, filename, paymentTxid } = inObj
    const cfg = this._getClaimRetryConfig()
    let lastError

    for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
      const attemptStart = this.nowFn()
      try {
        const claim = await this.createPinClaim({ cid, filename, paymentTxid })
        const durationMs = this.nowFn() - attemptStart
        console.log(
          `[x402] pin claim attempt ${attempt}/${cfg.attempts} duration=${durationMs}ms ` +
          `ok=true paymentTxid=${paymentTxid}`
        )
        if (attempt > 1) {
          console.log(`[x402] pin claim succeeded on attempt ${attempt}/${cfg.attempts} for paymentTxid ${paymentTxid}`)
        }
        return claim
      } catch (err) {
        lastError = err
        const durationMs = this.nowFn() - attemptStart
        const reason = String(err.message || err).replace(/\.$/, '')

        if (attempt >= cfg.attempts) {
          console.warn(
            `[x402] pin claim attempt ${attempt}/${cfg.attempts} failed for paymentTxid ${paymentTxid}: ` +
            `${reason}. duration=${durationMs}ms (attempts exhausted — giving up)`
          )
          break
        }

        const delayMs = this._claimRetryDelay(attempt, cfg)
        console.warn(
          `[x402] pin claim attempt ${attempt}/${cfg.attempts} failed for paymentTxid ${paymentTxid}: ` +
          `${reason}. Retrying in ${delayMs}ms. duration=${durationMs}ms`
        )
        await this.sleep(delayMs)
      }
    }

    const err = new Error(
      `Failed to create pin claim after ${cfg.attempts} attempt(s) for paymentTxid ${paymentTxid}: ` +
      `${String(lastError?.message || lastError).replace(/\.$/, '')}`
    )
    err.paymentTxid = paymentTxid
    err.attempts = cfg.attempts
    err.cause = lastError
    throw err
  }

  // Get the cost to pin a file, in satoshis (PS010 v2.0.0 §6, steps 1-3).
  //
  // The quote (payout address + sats/MB) comes from the pin-service, and the
  // amount is computed with the shared fee schedule, which already includes the
  // flat 4,000-sat minimum payment. Fails closed on any error or missing field.
  async getBchCost (inObj = {}) {
    try {
      const { sizeInMb } = inObj

      if (typeof sizeInMb !== 'number' || !Number.isFinite(sizeInMb) || sizeInMb < 0) {
        throw new Error('sizeInMb must be a finite number >= 0')
      }

      // The flat 4,000-sat minimum payment is applied inside requiredSatsBCH(), not here.
      const fileSizeBytes = Math.ceil(sizeInMb * 1e6)

      const { address, satsPerMb } = await this._getPinServiceQuote()
      console.log(`Payout address ${address} at ${satsPerMb} sats/MB for ${fileSizeBytes} bytes.`)

      if (typeof this.requiredSatsBCH !== 'function') {
        throw new Error('The installed psffpp library does not implement requiredSatsBCH(). Update the psffpp dependency.')
      }

      const satsRequired = this.requiredSatsBCH({ fileSizeBytes, satsPerMb })
      console.log('satsRequired: ', satsRequired)

      const result = {
        address,
        satsRequired,
        // Decimal BCH, for display purposes.
        bchCost: satsRequired / 1e8
      }

      return result
    } catch (err) {
      console.error('Error in ipfs-use-cases.js/getBchCost(): ', err)
      throw err
    }
  }

  // Reuse a previously broadcast BCH funding txid recorded on a failed
  // settlement ledger record (retry after a failed claim) instead of funding
  // again. Returns the txid when it is on chain, or null when it is not (the
  // caller then funds fresh, matching the pre-retry-reuse behaviour).
  //
  // Never throws: any lookup failure is treated as "not on chain" so a flaky
  // indexer can not wedge the retry path.
  async _reusePaymentTxidIfOnChain (inObj = {}) {
    const { paymentTxid, reference, payoutAddress } = inObj
    if (!paymentTxid || typeof paymentTxid !== 'string') return null

    const wallet = this.adapters.wallet.bchWallet

    let txData
    try {
      // _getPaymentTx() throws when the tx is not found / the lookup fails.
      txData = await this._getPaymentTx({ paymentTxid, wallet })
    } catch (err) {
      console.warn(
        `[x402] stored paymentTxid=${paymentTxid} not found on chain — funding fresh ` +
        `(${String(err?.message || err).replace(/\.$/, '')})`
      )
      return null
    }

    if (!txData) {
      console.warn(`[x402] stored paymentTxid=${paymentTxid} not found on chain — funding fresh`)
      return null
    }

    // Sanity check: the stored funding tx should pay the current payout
    // address. createPinClaim() enforces this again and fails closed, so this
    // is only a loud warning. We still reuse the on-chain tx rather than
    // broadcast a second funding tx: the sats of this tx are already spent and
    // double-funding is the bug this reuse path exists to prevent.
    let satsPaid = 0
    try {
      satsPaid = this._satsPaidToAddress({ txData, address: payoutAddress })
    } catch (err) {
      console.warn(`[x402] could not check outputs of stored paymentTxid=${paymentTxid}: ${err.message || err}`)
    }

    if (satsPaid === 0) {
      console.warn(
        `[x402] stored paymentTxid=${paymentTxid} does not pay the current payout address ` +
        `${payoutAddress}; reusing it anyway (claim path fails closed).`
      )
    } else {
      console.log(`[x402] stored paymentTxid=${paymentTxid} pays ${satsPaid} sats to ${payoutAddress}.`)
    }

    console.log(
      `[x402] reusing previously broadcast funding paymentTxid=${paymentTxid} ` +
      `for payment reference ${reference} (retry after failed claim)`
    )
    return paymentTxid
  }

  // Fetch a transaction from the blockchain. Throws if it is not found, so that
  // a claim is never generated for a payment that the network has not seen.
  async _getPaymentTx (inObj = {}) {
    const { paymentTxid, wallet } = inObj

    let txData
    try {
      txData = await wallet.getTxData([paymentTxid])
    } catch (err) {
      const lookupErr = new Error(`Could not fetch payment TX ${paymentTxid}: ${err.message}`)
      lookupErr.code = 'TX_LOOKUP_FAILED'
      throw lookupErr
    }

    // getTxData() returns an array; tolerate a single object too.
    if (Array.isArray(txData)) {
      txData = txData[0]
    }

    if (!txData) {
      const notFoundErr = new Error(`Payment TX ${paymentTxid} was not found on the blockchain.`)
      notFoundErr.code = 'TX_NOT_FOUND'
      throw notFoundErr
    }

    return txData
  }

  // Sum the satoshis paid to a specific address by a transaction.
  // Returns 0 if the transaction does not pay the address.
  _satsPaidToAddress (inObj = {}) {
    const { txData, address } = inObj

    const target = this._normalizeAddress(address)
    const outputs = txData.vout || txData.outputs || []

    let satsPaid = 0
    for (let i = 0; i < outputs.length; i++) {
      const output = outputs[i]
      const scriptPubKey = output.scriptPubKey || {}

      let addresses = []
      if (Array.isArray(scriptPubKey.addresses)) {
        addresses = scriptPubKey.addresses
      } else if (scriptPubKey.address) {
        addresses = [scriptPubKey.address]
      } else if (scriptPubKey.hex) {
        // Some back ends omit the decoded address, so decode the script here.
        try {
          addresses = [this.adapters.wallet.bchWallet.bchjs.Address.fromOutputScript(Buffer.from(scriptPubKey.hex, 'hex'))]
        } catch (err) {
          addresses = []
        }
      }

      for (let j = 0; j < addresses.length; j++) {
        // Skip addresses that can not be normalized (e.g. exotic scripts).
        let normalized
        try {
          normalized = this._normalizeAddress(addresses[j])
        } catch (err) {
          continue
        }

        if (normalized === target) {
          satsPaid += Number(output.value)
        }
      }
    }

    return satsPaid
  }

  // Normalize a BCH address to its cashaddr form, so that comparison is stable
  // (legacy Base58 vs cashaddr). Throws on an unusable address.
  _normalizeAddress (address) {
    const bchjs = this.adapters.wallet.bchWallet.bchjs

    return bchjs.Address.toCashAddress(address)
  }
}

export default IpfsUseCases
