/*
  This Koa server has two interfaces:
  - REST API over HTTP
  - JSON RPC over IPFS

  The architecture of the code follows the Clean Architecture pattern:
  https://troutsblog.com/blog/clean-architecture
*/

// npm libraries
import Koa from 'koa'

// import bodyParser from 'koa-bodyparser'
import convert from 'koa-convert'
import logger from 'koa-logger'
import mongoose from 'mongoose'
import session from 'koa-generic-session'
import passport from 'koa-passport'
import mount from 'koa-mount'
import serve from 'koa-static'
import cors from 'kcors'
import { koaBody } from 'koa-body'

// Local libraries
import config from '../config/index.js' // this first.

import { applyX402KoaStack } from '../src/middleware/x402-koa-stack.js'
import DiscoveryKoaRouter from '../src/controllers/discovery/index.js'

import AdminLib from '../src/adapters/admin.js'
import errorMiddleware from '../src/controllers/rest-api/middleware/error.js'
import { usageMiddleware } from '../src/use-cases/usage-use-cases.js'
import wlogger from '../src/adapters/wlogger.js'
import Controllers from '../src/controllers/index.js'
import { applyPassportMods } from '../config/passport.js'
import { PricingProvider } from '../src/use-cases/pricing-provider.js'
import { createQuoteStore } from '../src/lib/x402/quote-store.js'

class Server {
  constructor () {
    // Encapsulate dependencies
    this.adminLib = new AdminLib()
    // ONE PricingProvider shared by the x402 402 middleware (DynamicPrice) and
    // the generatePinClaim handler, so both quote/compute from the same cached
    // spot and council sats/MB rates (two instances drifted by 0.1% between
    // the 402 quote and the handler's underpayment check).
    this.pricingProvider = new PricingProvider({ config })
    // ONE quote store shared by the 402 middleware (records the quoted amount
    // per CID) and the handler (accepts a payment that covered its quote during
    // the replay window).
    this.quoteStore = createQuoteStore()
    this.controllers = new Controllers({
      pricingProvider: this.pricingProvider,
      quoteStore: this.quoteStore
    })
    this.mongoose = mongoose
    this.config = config
    this.process = process
  }

  async startServer () {
    try {
      // Create a Koa instance.
      const app = new Koa()
      app.keys = [this.config.session]
      // Trust X-Forwarded-Proto from the local nginx reverse proxy so the x402
      // middleware builds https:// resource URLs instead of http://.
      app.proxy = true

      if (!this.config.noMongo) {
        // Connect to the Mongo Database.
        this.mongoose.Promise = global.Promise
        console.log(
          `Connecting to MongoDB with this connection string: ${this.config.database}`
        )
        await this.mongoose.connect(this.config.database)
      }

      console.log(`Starting environment: ${this.config.env}`)
      console.log(`Debug level: ${this.config.debugLevel}`)

      // MIDDLEWARE START

      app.use(convert(logger()))
      // app.use(bodyParser())
      // CORS must run before the x402 middleware so 402 responses are readable
      // by browser/agent clients, including the x402 payment headers.
      app.use(
        cors({
          origin: '*',
          exposeHeaders: [
            'PAYMENT-REQUIRED',
            'PAYMENT-RESPONSE',
            'PAYMENT-SIGNATURE',
            'X-PAYMENT-RESPONSE'
          ],
          allowHeaders: [
            'Content-Type',
            'Authorization',
            'X-Requested-With',
            'PAYMENT-SIGNATURE',
            'PAYMENT-REQUIRED',
            'PAYMENT-RESPONSE',
            'X-PAYMENT',
            'X-PAYMENT-RESPONSE'
          ],
          allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']
        })
      )
      app.use(koaBody({ multipart: true }))
      applyX402KoaStack(app, {
        config: this.config,
        // Share the PricingProvider with the IPFS use-cases (constructed above)
        // so the 402 quote and the handler see the same cached rates, and the
        // quote store so the 402 quote is authoritative for the replay window.
        pricingProvider: this.pricingProvider,
        quoteStore: this.quoteStore,
        // Lazy accessor: use-cases are initialized after the middleware stack
        // is registered, but exist by the time any request is served. Used by
        // the pin-claim dedupe pre-check mounted before the x402 402 gate, and
        // the 402 DynamicPrice to resolve a CID's real size via ipfs.stat()
        // when the client does not declare sizeInMb.
        getUseCases: () => this.controllers.useCases
      })
      app.use(session())
      app.use(errorMiddleware())
      app.use(usageMiddleware())

      // Used to generate the docs.
      app.use(mount('/', serve(`${process.cwd()}/docs`)))

      // Mount the page for displaying logs.
      app.use(mount('/logs', serve(`${process.cwd()}/config/logs`)))

      // Serve the front-end app for uploading files.
      app.use(mount('/app', serve(`${process.cwd()}/public/app`)))

      // User Authentication
      // require('../config/passport')
      applyPassportMods(passport)
      app.use(passport.initialize())
      app.use(passport.session())

      // Wait for any adapters to initialize.
      await this.controllers.initAdapters()

      // Wait for any use-libraries to initialize.
      await this.controllers.initUseCases()

      // Attach the x402 discovery manifest (/.well-known/x402).
      const discovery = new DiscoveryKoaRouter()
      discovery.attach(app)

      // Attach REST API and JSON RPC controllers to the app.
      await this.controllers.attachRESTControllers(app)

      app.controllers = this.controllers

      // MIDDLEWARE END

      console.log(`Running server in environment: ${this.config.env}`)
      wlogger.info(`Running server in environment: ${this.config.env}`)

      this.server = await app.listen(this.config.port)
      console.log(`Server started on ${this.config.port}`)

      if (!this.config.noMongo) {
        // Create the system admin user.
        const success = await this.adminLib.createSystemUser()
        if (success) console.log('System admin user created.')
      }

      // Attach the other IPFS controllers.
      // Skip if this is a test environment.
      if (this.config.env !== 'test') {
        await this.controllers.attachControllers(app)
      }

      // Display configuration settings
      console.log('\nConfiguration:')
      console.log(`Circuit Relay: ${this.config.isCircuitRelay}`)
      console.log(`IPFS TCP port: ${this.config.ipfsTcpPort}`)
      console.log(`IPFS WS port: ${this.config.ipfsWsPort}`)
      console.log(`IPFS WebRTC port: ${this.config.ipfsWebRtcPort}`)
      console.log(`Connection preference: ${this.config.connectPref}\n`)

      return app
    } catch (err) {
      console.error('Could not start server. Error: ', err)

      console.log(
        'Exiting after 5 seconds. Depending on process manager to restart.'
      )
      await this.sleep(5000)
      this.process.exit(1)
    }
  }

  sleep (ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

export default Server
