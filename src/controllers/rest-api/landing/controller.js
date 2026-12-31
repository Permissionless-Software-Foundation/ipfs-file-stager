/*
  REST API Controller library for the root landing page, /robots.txt, and
  /sitemap.xml.

  Copy is the approved receipt-led landing variant. Locked copy lines are
  taken verbatim from marketing/brain/prices.md (COPY LINES LOCKED, 12-24):
  rails are never mixed in one sentence. The same-host retrieval bullet now
  reflects the live free thin-proxy download route GET /ipfs/download/:cid[/:name]
  (live on the production money host 2026-12-30, two-party byte-exact verified;
  stager PRs #79/#80). This supersedes the earlier deferral to the MKT-027
  follow-up, which predated the route.

  The 'BCH payment file hosting' definition section and the 'Honest caveats'
  section mirror the npm package README (psffpp-x402-mcp) specificity, per the
  MKT-027 v2 AI-visibility findings. The pin service's second stage is
  described as fetching the bytes, never as a download from this host.
*/

// Global npm libraries

const LANDING_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cash Stack File Hosting — pin a file in one x402 call</title>
<meta name="description" content="Pin a file in one x402 call — and keep a receipt the chain can prove.">
<style>
:root { color-scheme: light dark; }
body { margin: 0; padding: 2rem 1.25rem; font: 16px/1.6 system-ui, -apple-system, sans-serif; background: #ffffff; color: #111111; }
main { max-width: 44rem; margin: 0 auto; }
h1 { font-size: 1.6rem; line-height: 1.3; margin: 0 0 1.25rem; }
h2 { font-size: 1.15rem; line-height: 1.35; margin: 1.75rem 0 0.75rem; }
ul { padding-left: 1.25rem; margin: 0 0 1.25rem; }
li { margin-bottom: 0.75rem; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.95em; }
a { color: #0b5cad; }
@media (prefers-color-scheme: dark) {
  body { background: #111111; color: #eaeaea; }
  a { color: #7cc4ff; }
}
</style>
</head>
<body>
<main>
<h1>Pin a file in one x402 call — and keep a receipt the chain can prove.</h1>
<ul>
<li>One POST returns a 402 with a USDC price; retry with a signed payment and the file is pinned. No account, no API key, no card.</li>
<li>The receipt is a BCH claim transaction with your payment txid inside — verifiable in any block explorer, forever.</li>
<li>Files pinned by Lighthouse-enabled operators are mirrored to Lighthouse and retrievable at <code>gateway.lighthouse.storage/ipfs/&lt;cid&gt;</code>; retrieval may require a Lighthouse plan from some networks. Verify the claim on a block explorer regardless.</li>
<li>Files are retrievable same-host at <code>GET /ipfs/download/&lt;cid&gt;</code> — a free thin proxy across the stager's storage tiers; a clean 404 means no tier holds the CID.</li>
<li><strong>x402 (USDC on Base):</strong> one cent minimum, two cents per megabyte above half a megabyte (priced per epoch by a 2-of-3 council). <strong>BCH direct:</strong> 5,700 sats per MB, 4,000-sat floor.</li>
</ul>
<p>Read the 60-second agent skill — one curl, no account: <a href="https://file-hosting.cashstack.nl/skill.md"><code>https://file-hosting.cashstack.nl/skill.md</code></a></p>
<p>Machine-readable manifest: <a href="/.well-known/x402"><code>/.well-known/x402</code></a></p>
<h2 id="bch-payment-file-hosting">BCH payment file hosting</h2>
<p>BCH payment file hosting, done differently: here the payment rail and the receipt are the same object — you pay sats, and the claim transaction on BCH is your receipt (payment txid inside). 5,700 sats per MB, 4,000-sat floor.</p>
<p>Verify a real claim (mainnet, 2026-12-25): CID <code>bafkreia4p5egj2b5h5nf4wuipcn43hgijt7llm5phrj62go2qx6lnxehyy</code>, claim transaction <code>4837da4ac4cc9f53268c189f75ba5112a618d33f16f07584432f6f93fb4e5fda</code>, payment transaction <code>fe5fef1b25267afef4a82a3121aa6d312ff705025c8c3e32bee45d5cb709dfb7</code>.</p>
<h2>Honest caveats</h2>
<ul>
<li>Uploading publishes the bytes: once the upload returns a CID the file is retrievable via IPFS gateways. Payment buys the durable pin (replication plus an on-chain claim), not confidentiality. Uploads are also irreversible, so never pin secrets, keys, or private documents.</li>
<li>The filename is written into the pin claim and is permanently public on BCH. Use a neutral label or a content hash, never an internal path or a client name.</li>
<li>A claim marked <code>settled</code> only means the claim transaction is on-chain. The pin service fetches the bytes in a second stage, and only <code>data_pinned: true</code> proves the file is pinned.</li>
<li>A receipt is not proof of availability — verify the claim on a block explorer and check <code>data_pinned</code>.</li>
<li>Keep your own sha256 of the file you uploaded, hash the bytes you fetch, and compare — equal hashes mean the same bytes.</li>
</ul>
</main>
</body>
</html>
`

const ROBOTS_TXT = `User-agent: *
Allow: /
Sitemap: https://file-hosting.cashstack.nl/sitemap.xml
`

const SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://file-hosting.cashstack.nl/</loc></url>
  <url><loc>https://file-hosting.cashstack.nl/skill.md</loc></url>
  <url><loc>https://file-hosting.cashstack.nl/.well-known/x402</loc></url>
</urlset>
`

class LandingRESTControllerLib {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating /landing REST Controller.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating /landing REST Controller.'
      )
    }

    // Bind 'this' object to all subfunctions.
    this.getLandingPage = this.getLandingPage.bind(this)
    this.getRobotsTxt = this.getRobotsTxt.bind(this)
    this.getSitemapXml = this.getSitemapXml.bind(this)
  }

  getLandingPage (ctx) {
    ctx.status = 200
    ctx.type = 'text/html; charset=utf-8'
    ctx.body = LANDING_PAGE_HTML
  }

  getRobotsTxt (ctx) {
    ctx.status = 200
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = ROBOTS_TXT
  }

  getSitemapXml (ctx) {
    ctx.status = 200
    ctx.type = 'application/xml; charset=utf-8'
    ctx.body = SITEMAP_XML
  }
}

export default LandingRESTControllerLib
