/*
  REST API library for the /ipfs route.
*/

// Public npm libraries.
import Router from 'koa-router'

// Local libraries.
import IPFSRESTControllerLib from './controller.js'
import Validators from '../middleware/validators.js'

// let _this

class IpfsRouter {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating IPFS REST Controller.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating IPFS REST Controller.'
      )
    }

    const dependencies = {
      adapters: this.adapters,
      useCases: this.useCases
    }

    // Encapsulate dependencies.
    this.ipfsRESTController = new IPFSRESTControllerLib(dependencies)
    this.validators = new Validators()

    // Instantiate the router and set the base route.
    const baseUrl = '/ipfs'
    this.router = new Router({ prefix: baseUrl })

    // _this = this
  }

  attach (app) {
    if (!app) {
      throw new Error(
        'Must pass app object when attaching REST API controllers.'
      )
    }

    // Define the routes and attach the controller.
    this.router.get('/', this.ipfsRESTController.getStatus)
    this.router.post('/peers', this.ipfsRESTController.getPeers)
    this.router.post('/relays', this.ipfsRESTController.getRelays)
    this.router.post('/connect', this.ipfsRESTController.connect)
    this.router.get('/node', this.ipfsRESTController.getThisNode)
    this.router.post('/upload', this.ipfsRESTController.upload)
    this.router.get('/stat/:cid', this.ipfsRESTController.stat)
    this.router.get('/download/:cid', this.ipfsRESTController.downloadFile)
    this.router.get('/download/:cid/:name', this.ipfsRESTController.downloadFile)
    this.router.post('/getPaymentAddr', this.ipfsRESTController.getPaymentAddr)
    this.router.post('/createPinClaim', this.ipfsRESTController.createPinClaim)
    this.router.post('/generatePinClaim', this.ipfsRESTController.generatePinClaim)
    this.router.get('/claim-status/:cid', this.ipfsRESTController.getClaimStatus)
    this.router.get('/pin-by-payment/:txid', this.ipfsRESTController.pinByPayment)
    this.router.post('/getBchCost', this.ipfsRESTController.getBchCost)

    // Attach the Controller routes to the Koa app.
    app.use(this.router.routes())
    app.use(this.router.allowedMethods())
  }
}

// module.exports = BchRouter
export default IpfsRouter
