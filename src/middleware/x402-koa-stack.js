/*
  Wires @x402/express (Connect-style) into Koa via koa-connect, matching
  psf-bch-api-base behavior. The protected route's price and payTo are
  DynamicPrice / DynamicPayTo functions backed by the council PricingProvider.
*/

import koaConnect from 'koa-connect'
import { paymentMiddleware as x402PaymentMiddleware } from '@x402/express'
import { x402ResourceServer } from '@x402/core/server'
import { registerExactEvmScheme } from '@x402/evm/exact/server'

import config from '../../config/index.js'
import wlogger from '../adapters/wlogger.js'
import { x402ExpressReqBridge } from './x402-req-bridge.js'
import { createX402PinDedupeMiddleware } from './x402-pin-dedupe.js'
import {
  buildX402Routes,
  getX402Settings,
  createAuthHeader,
  getFacilitatorConnectionOptions,
  resolveProtectedRoute
} from '../config/x402.js'
import { createFacilitatorClient } from '../lib/x402/facilitator-client-factory.js'
import { PricingProvider } from '../use-cases/pricing-provider.js'

export function applyX402KoaStack (app, opts = {}) {
  const cfg = opts.config || config
  const x402Settings = getX402Settings()
  const isTest = cfg.env === 'test' || process.env.SVC_ENV === 'test'

  if (isTest) {
    wlogger.info('x402 middleware skipped in test environment')
    return
  }

  if (!x402Settings.enabled) {
    wlogger.info('x402 middleware disabled (X402_ENABLED not set)')
    return
  }

  // Pin-claim dedupe guard: must run BEFORE the x402 payment middleware so an
  // already-pinned CID gets a 200 (with its existing claim) and never reaches
  // the 402 gate / facilitator verify+settle flow.
  app.use(createX402PinDedupeMiddleware({
    config: cfg,
    apiPrefix: cfg.apiPrefix,
    getUseCases: opts.getUseCases
  }))

  app.use(x402ExpressReqBridge())

  const pricingProvider = opts.pricingProvider || new PricingProvider({ config: cfg })
  const routes = buildX402Routes(cfg.apiPrefix, {
    pricingProvider,
    routePattern: opts.routePattern,
    // Optional accessors so the 402 quote can resolve a CID's real size via
    // IPFS stat() when the client does not declare sizeInMb.
    stat: opts.stat,
    getUseCases: opts.getUseCases,
    requiredSatsBCH: opts.requiredSatsBCH
  })

  let facilitatorClient = opts.facilitatorClient
  let connectionOpts = []
  let strategy = 'injected'

  if (!facilitatorClient) {
    connectionOpts = getFacilitatorConnectionOptions()
    const facilitator = createFacilitatorClient(
      connectionOpts,
      opts.createAuthHeaders || createAuthHeader
    )
    facilitatorClient = facilitator.client
    strategy = facilitator.strategy
  }

  wlogger.info(
    `x402 v2 middleware enabled for ${resolveProtectedRoute(cfg.apiPrefix)}; ` +
    `dynamic council pricing in USDC [facilitators: ${connectionOpts.map(o => o.name).join(', ') || 'injected'}] [settle: ${strategy}]`
  )

  // eslint-disable-next-line new-cap
  const resourceServer = new x402ResourceServer(facilitatorClient)
  registerExactEvmScheme(resourceServer, {})

  const syncFacilitatorOnStart = opts.syncFacilitatorOnStart !== undefined
    ? opts.syncFacilitatorOnStart
    : true

  app.use(koaConnect(x402PaymentMiddleware(routes, resourceServer, undefined, undefined, syncFacilitatorOnStart)))

  if (connectionOpts.length > 0) {
    console.log(`Facilitator(s): ${connectionOpts.map(o => `${o.name} → ${o.url}`).join(' | ')}`)
  }
}
