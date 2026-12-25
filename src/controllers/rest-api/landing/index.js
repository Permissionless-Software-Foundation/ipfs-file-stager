/*
  REST API library for the root landing page, /robots.txt, and /sitemap.xml.
*/

// Public npm libraries.
import Router from 'koa-router'

// Local libraries.
import LandingRESTControllerLib from './controller.js'

class LandingRouter {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating Landing REST Controller.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating Landing REST Controller.'
      )
    }

    const dependencies = {
      adapters: this.adapters,
      useCases: this.useCases
    }

    // Encapsulate dependencies.
    this.landingRESTController = new LandingRESTControllerLib(dependencies)

    // No base route: the three paths live at the site root.
    this.router = new Router()
  }

  attach (app) {
    if (!app) {
      throw new Error(
        'Must pass app object when attaching REST API controllers.'
      )
    }

    // Define the routes and attach the controller.
    this.router.get('/', this.landingRESTController.getLandingPage)
    this.router.get('/robots.txt', this.landingRESTController.getRobotsTxt)
    this.router.get('/sitemap.xml', this.landingRESTController.getSitemapXml)

    // Attach the Controller routes to the Koa app.
    app.use(this.router.routes())
    app.use(this.router.allowedMethods())
  }
}

export default LandingRouter
