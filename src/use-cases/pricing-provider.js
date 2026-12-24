/*
  PricingProvider use-case.

  The single source of truth for the council-set pin price (sats/MB), served by
  the pin-service payment-address surface (PS010 v2.0.0 §6 step 1:
  GET {pinServiceUrl}/ipfs/payment-address -> { address, satsPerMb }). No sats
  value is ever hardcoded here.

  Pricing policy (Chris decision 2026-12-23):
    - BCH side stays true to PS010: requiredSatsBCH({ fileSizeBytes, satsPerMb })
      pro-rates by bytes with the PS010 flat 4,000-sat minimum payment.
    - USDC side is a pro-rated USD-per-MB meter: (bytes / 1MB) * usdcPerMb
      (default $0.02/MB), rounded UP to 6-decimal atomic units, with the
      minChargeUsdc floor (default $0.01). No whole-MB cliff.
    - Never lose money: the x402 required amount (computeRequiredUsdcAtomic) is
      max(USDC meter, usdcForSats(requiredSatsBCH)), so the PS010 BCH cost
      cover wins whenever it is higher.
    - usdcForSats() converts a sats amount to USDC using the BCH/USD spot rate
      + spotBuffer (with the min charge), and supplies that cost-cover floor.

  Both the sats/MB rate and the spot rate are cached with a short TTL so a
  route's DynamicPrice function does not hammer the upstreams on every request.
*/

import axios from 'axios'
import config from '../../config/index.js'
import { resolveRequiredSatsBCH } from '../lib/x402/quote.js'

const BYTES_PER_MB = 1000000
const USDC_DECIMALS = 6
const USDC_SCALE = 10 ** USDC_DECIMALS

// Fallback timeout (ms) for the pin-service quote and the BCH/USD spot-rate
// fetch when config does not carry a value (e.g. in unit tests). Matches the
// config defaults: PIN_SERVICE_QUOTE_TIMEOUT_MS / X402_SPOT_RATE_TIMEOUT_MS.
// measured cold quote 8.76 s, warm 4.3 s — keep this comfortably above the
// cold path (do not tighten below ~15 s).
const DEFAULT_QUOTE_TIMEOUT_MS = 20000

// The spot-rate fetch is a fast price API, not the cold pin-service path, so
// it keeps the shorter 10s default (X402_SPOT_RATE_TIMEOUT_MS).
const DEFAULT_SPOT_RATE_TIMEOUT_MS = 10000

// Accept a numeric, string, or a handful of common price-API response shapes.
export function parseSpotRateUsdPerBch (data) {
  const candidates = [
    data,
    data?.data?.amount,
    data?.amount,
    data?.price,
    data?.usd,
    data?.spot,
    data?.rate,
    data?.rates?.usd,
    data?.rates?.USD,
    data?.bch?.usd,
    data?.['bitcoin-cash']?.usd,
    data?.data?.rates?.USD,
    data?.data?.rates?.usd,
    data?.result?.amount,
    data?.last
  ]

  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue
    const value = typeof candidate === 'string' ? Number(candidate) : candidate
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value
    }
  }

  return null
}

export class PricingProvider {
  constructor (localConfig = {}) {
    this.config = localConfig.config || config
    this.axios = localConfig.axios || axios
    // Optional injected quote source, so the IpfsUseCases can share its
    // pin-service quote path (and tests can stub it).
    this.getQuoteFn = localConfig.getQuote || null
    this.nowFn = localConfig.nowFn || (() => Date.now())
    // PS010 fee schedule. Injected for tests, otherwise psffpp's helper.
    this.requiredSatsBCH = localConfig.requiredSatsBCH || resolveRequiredSatsBCH()

    // Caches: { value, expiresAt }
    this.satsCache = null
    this.spotCache = null

    this.getSatsPerMb = this.getSatsPerMb.bind(this)
    this.getSpotRateUsdPerBch = this.getSpotRateUsdPerBch.bind(this)
    this.priceRequestBytes = this.priceRequestBytes.bind(this)
    this.priceRequest = this.priceRequest.bind(this)
    this.usdcForSats = this.usdcForSats.bind(this)
    this.usdcForBytes = this.usdcForBytes.bind(this)
    this.invalidateCache = this.invalidateCache.bind(this)
  }

  _x402Config () {
    return this.config.x402 || {}
  }

  _ttlSeconds (key, defaultSeconds) {
    const raw = Number(this._x402Config()[key])
    return Number.isFinite(raw) && raw > 0 ? raw : defaultSeconds
  }

  // Timeout (ms) for the pin-service payment-address quote. Shared knob with
  // IpfsUseCases via config.pinServiceQuoteTimeoutMs
  // (PIN_SERVICE_QUOTE_TIMEOUT_MS, default 20s).
  _pinServiceQuoteTimeoutMs () {
    const raw = Number(this.config?.pinServiceQuoteTimeoutMs)
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_QUOTE_TIMEOUT_MS
  }

  // Timeout (ms) for the BCH/USD spot-rate fetch
  // (X402_SPOT_RATE_TIMEOUT_MS, default 10s).
  _spotRateTimeoutMs () {
    const raw = Number(this._x402Config().spotRateTimeoutMs)
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SPOT_RATE_TIMEOUT_MS
  }

  // Drop the cached sats/MB rate and/or spot rate.
  invalidateCache (which = 'all') {
    if (which === 'all' || which === 'sats') this.satsCache = null
    if (which === 'all' || which === 'spot') this.spotCache = null
  }

  // Current council sats/MB rate. Fails closed if the source is not reachable.
  async getSatsPerMb () {
    const now = this.nowFn()
    if (this.satsCache && this.satsCache.expiresAt > now) {
      return this.satsCache.value
    }

    const quote = await this._fetchQuote()
    const satsPerMb = quote?.satsPerMb
    if (typeof satsPerMb !== 'number' || !Number.isFinite(satsPerMb) || satsPerMb <= 0) {
      throw new Error('PricingProvider: no usable satsPerMb rate available. Refusing to quote a price.')
    }

    const ttlMs = this._ttlSeconds('pricingCacheTtlSeconds', 60) * 1000
    this.satsCache = { value: satsPerMb, expiresAt: now + ttlMs }

    return satsPerMb
  }

  // Fetch the raw quote ({ address, satsPerMb }). Uses the injected source when
  // present, otherwise reads the pin-service payment-address endpoint directly
  // (the same path master's IpfsUseCases._getPinServiceQuote uses).
  async _fetchQuote () {
    if (this.getQuoteFn) {
      return this.getQuoteFn()
    }

    const pinServiceUrl = (this.config.pinServiceUrl || '').replace(/\/+$/, '')
    if (!pinServiceUrl) {
      throw new Error('PIN_SERVICE_URL is not configured. Can not quote the cost of a pin.')
    }

    const url = `${pinServiceUrl}/ipfs/payment-address`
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

    return { address, satsPerMb }
  }

  // BCH/USD spot rate from the configured price API source, cached with a TTL.
  async getSpotRateUsdPerBch () {
    const now = this.nowFn()
    if (this.spotCache && this.spotCache.expiresAt > now) {
      return this.spotCache.value
    }

    const url = (this._x402Config().spotRateUrl || '').trim()
    if (!url) {
      throw new Error('X402_SPOT_RATE_URL is not configured. Can not convert sats to USDC.')
    }

    const timeout = this._spotRateTimeoutMs()
    let response
    try {
      response = await this.axios.get(url, { timeout })
    } catch (err) {
      throw new Error(`Failed to get the BCH/USD spot rate from ${url}: ${err.message}`)
    }

    const rate = parseSpotRateUsdPerBch(response.data)
    if (!rate) {
      throw new Error(`The spot-rate price API at ${url} did not return a usable BCH/USD rate.`)
    }

    const ttlMs = this._ttlSeconds('spotCacheTtlSeconds', 60) * 1000
    this.spotCache = { value: rate, expiresAt: now + ttlMs }

    return rate
  }

  // Convert a sats amount to USDC (applying the buffer and the min charge).
  async usdcForSats (sats) {
    if (typeof sats !== 'number' || !Number.isFinite(sats) || sats < 0) {
      throw new Error('usdcForSats() requires a finite number >= 0')
    }

    const x402 = this._x402Config()
    const usdPerBch = await this.getSpotRateUsdPerBch()
    const bufferRaw = Number(x402.spotBuffer)
    const buffer = Number.isFinite(bufferRaw) && bufferRaw > 0 ? bufferRaw : 1.1
    const minChargeRaw = Number(x402.minChargeUsdc)
    const minChargeUsdc = Number.isFinite(minChargeRaw) && minChargeRaw > 0 ? minChargeRaw : 0.01

    const rawUsd = (sats / 1e8) * usdPerBch * buffer
    const minChargeApplied = rawUsd < minChargeUsdc
    const usd = minChargeApplied ? minChargeUsdc : rawUsd

    // Round UP to 6-decimal atomic units so the quote never drifts below the
    // required amount. toFixed(6) first strips IEEE-754 noise (e.g.
    // 11000.000000000002 -> 11000) before the ceiling.
    const atomicFloat = Number((usd * USDC_SCALE).toFixed(6))
    const usdcAtomic = String(Math.max(1, Math.ceil(atomicFloat)))
    const usdc = Number(usdcAtomic) / USDC_SCALE

    return {
      sats,
      usdPerBch,
      buffer,
      minChargeUsdc,
      minChargeApplied,
      usdc,
      usdcAtomic
    }
  }

  // Full quote for a byte size.
  //
  // satsRequired is the pro-rated PS010 fee schedule (what the BCH side will
  // actually pay). The USDC meter is (bytes / 1MB) * usdcPerMb, rounded UP to
  // 6-decimal atomic units and floored at minChargeUsdc. The PS010 cost-cover
  // floor is applied by computeRequiredUsdcAtomic() as max(usdcAtomic,
  // usdcForSats(satsRequired)).
  async priceRequestBytes (fileSizeBytes) {
    if (
      typeof fileSizeBytes !== 'number' ||
      !Number.isFinite(fileSizeBytes) ||
      fileSizeBytes < 0
    ) {
      throw new Error('priceRequestBytes() requires a finite number >= 0')
    }

    const x402 = this._x402Config()
    const satsPerMb = await this.getSatsPerMb()

    // Legacy informational whole-MB count; pricing is now pro-rated by bytes.
    const mbUnits = Math.max(1, Math.ceil(fileSizeBytes / BYTES_PER_MB))

    const requiredSatsBCH = this.requiredSatsBCH || resolveRequiredSatsBCH()
    if (typeof requiredSatsBCH !== 'function') {
      throw new Error('The installed psffpp library does not implement requiredSatsBCH(). Update the psffpp dependency.')
    }

    const meteredSats = Math.ceil((fileSizeBytes * satsPerMb) / BYTES_PER_MB)
    const satsRequired = requiredSatsBCH({ fileSizeBytes, satsPerMb })
    const minimumPaymentApplied = satsRequired > meteredSats

    const usdcPerMbRaw = Number(x402.usdcPerMb)
    const usdcPerMb = Number.isFinite(usdcPerMbRaw) && usdcPerMbRaw > 0 ? usdcPerMbRaw : 0.02
    const minChargeRaw = Number(x402.minChargeUsdc)
    const minChargeUsdc = Number.isFinite(minChargeRaw) && minChargeRaw > 0 ? minChargeRaw : 0.01

    // Exact integer math: convert the per-MB price to atomic units per MB once
    // (20000 for the default $0.02/MB), then pro-rate by bytes:
    //   atomic = ceil(bytes * atomicPerMb / 1e6)   (== ceil(bytes / 50) at $0.02/MB)
    // No float step: 0.02 * 1.2e6 is 24000.000000000004 in IEEE-754, and a
    // naive ceil(x * 1e6) / 1e6 would quote 24001 instead of 24000.
    const usdcPerMbAtomic = Math.round(usdcPerMb * USDC_SCALE)
    const meteredUsdcAtomic = Math.max(1, Math.ceil((fileSizeBytes * usdcPerMbAtomic) / USDC_SCALE))
    const minChargeAtomic = Math.max(1, Math.round(minChargeUsdc * USDC_SCALE))

    const usdcAtomic = String(Math.max(meteredUsdcAtomic, minChargeAtomic))
    const minChargeApplied = meteredUsdcAtomic < minChargeAtomic
    const usdc = Number(usdcAtomic) / USDC_SCALE

    return {
      fileSizeBytes,
      mbUnits,
      satsPerMb,
      meteredSats,
      satsRequired,
      minimumPaymentApplied,
      // Deprecated alias kept for one release so existing local/test consumers
      // do not break. Same value as minimumPaymentApplied (not in the 402 body).
      dustFloorApplied: minimumPaymentApplied,
      usdcPerMb,
      minChargeUsdc,
      minChargeApplied,
      usdc,
      usdcAtomic,
      // Kept for backward compatibility with the old usdcForSats() spread.
      sats: satsRequired
    }
  }

  // Alias matching the design-note signature: priceRequest({ fileSizeBytes }).
  async priceRequest (inObj = {}) {
    const { fileSizeBytes } = inObj
    return this.priceRequestBytes(fileSizeBytes)
  }

  // Convenience: quote for a size in MB.
  async usdcForBytes (fileSizeBytes) {
    return this.priceRequestBytes(fileSizeBytes)
  }
}

export default PricingProvider
