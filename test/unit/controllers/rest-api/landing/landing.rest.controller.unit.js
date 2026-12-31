/*
  Unit tests for the REST API handler for the root landing page,
  /robots.txt, and /sitemap.xml.
*/

// Public npm libraries
import { assert } from 'chai'
import sinon from 'sinon'

// Local libraries
import LandingApiController from '../../../../../src/controllers/rest-api/landing/controller.js'
import adapters from '../../../mocks/adapters/index.js'
import UseCasesMock from '../../../mocks/use-cases/index.js'

import { context as mockContext } from '../../../mocks/ctx-mock.js'
let uut
let sandbox
let ctx

describe('#Landing REST API', () => {
  before(async () => {
  })

  beforeEach(() => {
    const useCases = new UseCasesMock()

    uut = new LandingApiController({ adapters, useCases })

    sandbox = sinon.createSandbox()

    // Mock the context object.
    ctx = mockContext()
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should throw an error if adapters are not passed in', () => {
      try {
        uut = new LandingApiController()

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Adapters library required when instantiating /landing REST Controller.'
        )
      }
    })

    it('should throw an error if useCases are not passed in', () => {
      try {
        uut = new LandingApiController({ adapters })

        assert.fail('Unexpected code path')
      } catch (err) {
        assert.include(
          err.message,
          'Instance of Use Cases library required when instantiating /landing REST Controller.'
        )
      }
    })
  })

  describe('#GET /', () => {
    it('should return the receipt-led landing page as HTML', () => {
      uut.getLandingPage(ctx)

      assert.equal(ctx.status, 200)
      assert.include(ctx.type, 'text/html')
      assert.include(ctx.body, '<!DOCTYPE html>')
      assert.include(
        ctx.body,
        'Pin a file in one x402 call — and keep a receipt the chain can prove.'
      )
    })

    it('should include the locked copy lines without mixing rails', () => {
      uut.getLandingPage(ctx)

      // Bullet 1: x402 402 -> signed retry, no account/API key/card.
      assert.include(ctx.body, 'One POST returns a 402 with a USDC price')
      assert.include(ctx.body, 'No account, no API key, no card.')

      // Bullet 2: BCH claim receipt with the payment txid inside.
      assert.include(
        ctx.body,
        'The receipt is a BCH claim transaction with your payment txid inside'
      )

      // Bullet 3: locked mirror/retrieval sentence verbatim from prices.md.
      assert.include(
        ctx.body,
        'Files pinned by Lighthouse-enabled operators are mirrored to Lighthouse and retrievable at <code>gateway.lighthouse.storage/ipfs/&lt;cid&gt;</code>; retrieval may require a Lighthouse plan from some networks. Verify the claim on a block explorer regardless.'
      )

      // Bullet 4: locked pricing sentences, separate rails.
      assert.include(
        ctx.body,
        'one cent minimum, two cents per megabyte above half a megabyte (priced per epoch by a 2-of-3 council).'
      )
      assert.include(ctx.body, '5,700 sats per MB, 4,000-sat floor.')

      // CTA and machine-readable manifest.
      assert.include(ctx.body, 'https://file-hosting.cashstack.nl/skill.md')
      assert.include(ctx.body, '/.well-known/x402')
    })

    it('should state same-host retrieval without claiming durability guarantees', () => {
      uut.getLandingPage(ctx)

      // Same-host retrieval is live (free thin-proxy download route, 2026-12-30
      // two-party byte-exact verified; stager PRs #79/#80).
      assert.include(
        ctx.body,
        'Files are retrievable same-host at <code>GET /ipfs/download/&lt;cid&gt;</code> — a free thin proxy across the stager\'s storage tiers; a clean 404 means no tier holds the CID.'
      )

      // Retrieval copy must not overclaim durability or make price comparisons.
      assert.notInclude(ctx.body.toLowerCase(), '100% mirrored')
      assert.notInclude(ctx.body.toLowerCase(), 'pin and fetch')
      assert.notInclude(ctx.body.toLowerCase(), 'cheaper than')
    })

    it('should define "BCH payment file hosting" without mixing rails', () => {
      uut.getLandingPage(ctx)

      assert.include(ctx.body, '<h2 id="bch-payment-file-hosting">BCH payment file hosting</h2>')
      assert.include(
        ctx.body,
        'BCH payment file hosting, done differently: here the payment rail and the receipt are the same object — you pay sats, and the claim transaction on BCH is your receipt (payment txid inside).'
      )
      assert.include(ctx.body, '5,700 sats per MB, 4,000-sat floor.')

      // The BCH definition paragraph must not mention USDC/x402 pricing.
      const definitionParagraph = ctx.body
        .split('\n')
        .find(line => line.startsWith('<p>BCH payment file hosting,'))
      assert.isString(definitionParagraph)
      assert.notInclude(definitionParagraph, 'USDC')
      assert.notInclude(definitionParagraph, 'x402')

      // A concrete, verifiable artefact (MKT-027 v2 review: a model can cite a txid, not a rate).
      assert.include(
        ctx.body,
        'Verify a real claim (mainnet, 2026-12-25): CID <code>bafkreia4p5egj2b5h5nf4wuipcn43hgijt7llm5phrj62go2qx6lnxehyy</code>, claim transaction <code>4837da4ac4cc9f53268c189f75ba5112a618d33f16f07584432f6f93fb4e5fda</code>, payment transaction <code>fe5fef1b25267afef4a82a3121aa6d312ff705025c8c3e32bee45d5cb709dfb7</code>.'
      )
    })

    it('should include the honest caveats section mirroring the npm README', () => {
      uut.getLandingPage(ctx)

      assert.include(ctx.body, '<h2>Honest caveats</h2>')

      // Publishing: payment buys the pin, not confidentiality.
      assert.include(
        ctx.body,
        'Uploading publishes the bytes: once the upload returns a CID the file is retrievable via IPFS gateways.'
      )
      assert.include(
        ctx.body,
        'Payment buys the durable pin (replication plus an on-chain claim), not confidentiality.'
      )

      // Filename is permanently public on BCH.
      assert.include(
        ctx.body,
        'The filename is written into the pin claim and is permanently public on BCH.'
      )

      // Two stages: settled != pinned; only data_pinned: true proves the pin.
      assert.include(
        ctx.body,
        'A claim marked <code>settled</code> only means the claim transaction is on-chain.'
      )

      // Byte-verification instruction (sha256 compare after fetch).
      assert.include(
        ctx.body,
        'Keep your own sha256 of the file you uploaded, hash the bytes you fetch, and compare — equal hashes mean the same bytes.'
      )
      assert.include(
        ctx.body,
        'The pin service fetches the bytes in a second stage, and only <code>data_pinned: true</code> proves the file is pinned.'
      )

      // A receipt is not proof of availability.
      assert.include(
        ctx.body,
        'A receipt is not proof of availability — verify the claim on a block explorer and check <code>data_pinned</code>.'
      )
    })
  })

  describe('#GET /robots.txt', () => {
    it('should return the crawler rules as plain text', () => {
      uut.getRobotsTxt(ctx)

      assert.equal(ctx.status, 200)
      assert.include(ctx.type, 'text/plain')
      assert.equal(
        ctx.body,
        'User-agent: *\n' +
          'Allow: /\n' +
          'Sitemap: https://file-hosting.cashstack.nl/sitemap.xml\n'
      )
    })
  })

  describe('#GET /sitemap.xml', () => {
    it('should return the three site URLs as XML', () => {
      uut.getSitemapXml(ctx)

      assert.equal(ctx.status, 200)
      assert.include(ctx.type, 'application/xml')
      assert.include(ctx.body, '<?xml version="1.0" encoding="UTF-8"?>')
      assert.include(ctx.body, '<loc>https://file-hosting.cashstack.nl/</loc>')
      assert.include(
        ctx.body,
        '<loc>https://file-hosting.cashstack.nl/skill.md</loc>'
      )
      assert.include(
        ctx.body,
        '<loc>https://file-hosting.cashstack.nl/.well-known/x402</loc>'
      )
    })
  })
})
