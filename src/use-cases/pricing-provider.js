/*
  PricingProvider use-case.

  The single source of truth for the council-set pin price (sats/MB), served by
  the pin-service payment-address surface (PS010 v2.0.0 §6 step 1:
  GET {pinServiceUrl}/ipfs/payment-address -> { address, satsPerMb }). No sats
  value is ever hardcoded here.

  Converts the council sats quote into USDC for x402 (Base) using a spot-rate
  price-API conversion + configurable buffer, with a minimum charge floor. Both the sats/MB
  rate and the spot rate are cached with a short TTL so a route's DynamicPrice
  function does not hammer the upstreams on every request.

  Quote math (see plans/handoffs/w1-council-pricing-design-note.md):
    sats   = max(satsPerMb x ceil(bytes / 1MB), DUST_FLOOR_SATS)
    usd    = (sats / 1e8) x usdPerBch x spotBuffer
    usdc   = max(usd, minChargeUsdc), rounded UP to 6-decimal atomic units
*/

import axios from 'axios'
import config from '../../config/index.js'

const BYTES_PER_MB = 1000000
// BCH dust limit. A quote below this can never be paid on-chain (PS010 §3).
const DUST_FLOOR_SATS = 546
const USDC_DECIMALS = 6
const USDC_SCALE = 10 ** USDC_DECIMALS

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
    let response
    try {
      response = await this.axios.get(url)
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

    let response
    try {
      response = await this.axios.get(url)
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

  // Full quote for a byte size: council sats -> USDC.
  async priceRequestBytes (fileSizeBytes) {
    if (
      typeof fileSizeBytes !== 'number' ||
      !Number.isFinite(fileSizeBytes) ||
      fileSizeBytes < 0
    ) {
      throw new Error('priceRequestBytes() requires a finite number >= 0')
    }

    const satsPerMb = await this.getSatsPerMb()
    const mbUnits = Math.max(1, Math.ceil(fileSizeBytes / BYTES_PER_MB))
    const meteredSats = satsPerMb * mbUnits
    const satsRequired = Math.max(meteredSats, DUST_FLOOR_SATS)
    const dustFloorApplied = satsRequired > meteredSats

    const conversion = await this.usdcForSats(satsRequired)

    return {
      fileSizeBytes,
      mbUnits,
      satsPerMb,
      meteredSats,
      satsRequired,
      dustFloorApplied,
      ...conversion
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
