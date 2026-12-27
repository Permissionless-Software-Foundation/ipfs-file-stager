/*
  This file is used to store unsecure, application-specific data common to all
  environments.

  Additional Environent Variables:
  - CONNECT_PREF: should have a value of 'cr' (default), or 'direct'. This is
    used by helia-coord to select a connection preference between peers. Servers
    with an ip4 or ip6 address should use 'direct'.
  - BOOTSTRAP_SERVERS: comma-delimited list of peer multiaddrs, replacing the
    hard-coded DEFAULT_BOOTSTRAP_PEERS list in helia-coord. Unset uses those
    defaults. Format and example in the README.
  - ANNOUNCE_MULTIADDRS: comma-delimited list of multiaddrs added to this node's
    announcement (read directly by helia-coord >= 2.1.0, so there is no config
    key for it). Use it when the public address can not be auto-detected: behind
    a NAT, a firewall, or a proxy such as a wireguard tunnel. Format and example
    in the README.
*/

/* eslint  no-unneeded-ternary:0 */

// Hack to get __dirname back.
// https://blog.logrocket.com/alternatives-dirname-node-js-es-modules/
import * as url from 'url'

// Get the version from the package.json file.
import { readFileSync } from 'fs'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))
const pkgInfo = JSON.parse(readFileSync(`${__dirname.toString()}/../../package.json`))

const version = pkgInfo.version

const ipfsCoordName = process.env.COORD_NAME
  ? process.env.COORD_NAME
  : 'ipfs-bch-wallet-service'

// Parse the BOOTSTRAP_SERVERS environment variable into an array of multiaddr
// strings. Returns undefined when the variable is unset or blank, so that
// helia-coord falls back to its own DEFAULT_BOOTSTRAP_PEERS list. That fallback
// only happens for undefined/null: an empty array would be passed through and
// would disable bootstrap discovery entirely.
//
// A malformed entry throws at startup. A bad multiaddr otherwise produces a
// cryptic libp2p failure minutes later, long after the misconfiguration.
function parseBootstrapServers (envVal) {
  if (!envVal || !envVal.trim()) return undefined

  const servers = envVal
    .split(',')
    .map(server => server.trim())
    .filter(server => server.length > 0)

  if (servers.length === 0) return undefined

  for (const server of servers) {
    if (!server.startsWith('/')) {
      throw new Error(
        `BOOTSTRAP_SERVERS contains an invalid multiaddr: '${server}'. Each entry must start with '/', e.g. /ip4/1.2.3.4/tcp/4101/p2p/12D3KooW...`
      )
    }
  }

  return servers
}

// BEGIN x402 (Base USDC) CONFIGURATION
//
// All values are env-driven, with safe defaults. No key material or payout
// address is ever hardcoded here.
function normalizeBoolean (value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue
  const normalized = String(value).trim().toLowerCase()
  if (['false', '0', 'no', 'off'].includes(normalized)) return false
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true
  return defaultValue
}

function parsePositiveNumber (value, defaultValue) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue
}

function parseNonNegativeNumber (value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : defaultValue
}

// Parse a CSV list of positive integers (e.g. '5000,30000,90000'). Returns the
// default array when the value is unset, blank, or contains no usable entries.
function parsePositiveNumberList (value, defaultValue) {
  if (value === undefined || value === null) return defaultValue
  const parsed = String(value)
    .split(',')
    .map(part => Number(part.trim()))
    .filter(num => Number.isFinite(num) && num > 0)
  return parsed.length > 0 ? parsed : defaultValue
}

// Parse a CSV list of URLs (e.g. 'https://a.example/,https://b.example/').
// Entries are trimmed and trailing slashes stripped. Returns the default array
// when the value is unset, blank, or contains no usable entries.
function parseUrlList (value, defaultValue) {
  if (value === undefined || value === null || !String(value).trim()) return defaultValue
  const parsed = String(value)
    .split(',')
    .map(part => part.trim().replace(/\/+$/, ''))
    .filter(part => part.length > 0)
  return parsed.length > 0 ? parsed : defaultValue
}

function toV2Caip2Network (raw) {
  const s = String(raw ?? '').trim()
  if (!s) return 'eip155:8453'
  const lower = s.toLowerCase()
  if (lower === 'base' || lower === 'eip155:8453') return 'eip155:8453'
  if (lower === 'base-sepolia' || lower === 'eip155:84532') return 'eip155:84532'
  if (lower.startsWith('eip155:')) return s
  return s
}

const x402Network = toV2Caip2Network(
  process.env.X402_NETWORK || process.env.x402_NETWORK || 'eip155:8453'
)

const primaryFacilitatorRaw = (process.env.PRIMARY_FACILITATOR || 'cdp').trim().toLowerCase()
const x402PrimaryKeys = new Set(['cdp', 'dexter', 'payai'])
const primaryFacilitator = x402PrimaryKeys.has(primaryFacilitatorRaw)
  ? primaryFacilitatorRaw
  : 'cdp'

// CSV list of fallback facilitators (e.g. 'dexter,payai'). Unset means only the
// primary facilitator is used.
const activeFacilitators = (process.env.ACTIVE_FACILITATORS || '')
  .split(',')
  .map(k => k.trim().toLowerCase())
  .filter(k => x402PrimaryKeys.has(k))

function resolveX402FacilitatorUrl () {
  const explicit = (process.env.x402_FACILITATOR_URL || '').trim()
  if (explicit) return explicit.replace(/\/$/, '')

  if (primaryFacilitator === 'dexter') return 'https://x402.dexter.cash'
  if (primaryFacilitator === 'payai') {
    return (process.env.PAYAI_FACILITATOR_URL || 'https://facilitator.payai.network')
      .trim()
      .replace(/\/$/, '')
  }
  return 'https://api.cdp.coinbase.com/platform/v2/x402'
}

const x402Defaults = {
  // Default off so existing deployments work without a USDC payTo address.
  enabled: normalizeBoolean(process.env.X402_ENABLED, false),
  bazaarEnabled: normalizeBoolean(process.env.X402_BAZAAR_ENABLED, true),

  facilitatorUrl: resolveX402FacilitatorUrl(),
  facilitatorKeyId: process.env.FACILITATOR_KEY_ID || '',
  facilitatorSecretKey: process.env.FACILITATOR_SECRET_KEY || '',
  primaryFacilitator,
  activeFacilitators,

  // CAIP-2 network ID (Base mainnet by default).
  network: x402Network,

  // Dedicated USDC collection address (payTo) on Base.
  usdcPayToAddress: (process.env.X402_USDC_PAYTO_ADDRESS || '').trim(),
  // Optional USDC asset override. When empty, the payment scheme resolves the
  // canonical USDC contract for the configured network.
  usdcAssetAddress: (process.env.X402_USDC_ASSET || '').trim(),

  // Path/verb protected by the x402 payment middleware. When empty, it is
  // derived from apiPrefix: 'POST {apiPrefix}/generatePinClaim'.
  routePattern: (process.env.X402_ROUTE_PATTERN || '').trim(),

  // BCH/USD spot rate for price-API conversion. Defaults to the bch.fullstack.cash
  // price API (GET /v6/price/bchusd -> { usd }); repointable via env to any
  // endpoint returning a parseable JSON rate (CoinGecko, Coinbase, etc.).
  spotRateUrl: (
    process.env.X402_SPOT_RATE_URL || 'https://bch.fullstack.cash/v6/price/bchusd'
  ).trim(),
  // Multiplier applied to the spot conversion (covers drift + swap friction).
  spotBuffer: parsePositiveNumber(process.env.X402_SPOT_BUFFER, 1.1),
  // USDC price per MB, pro-rated by bytes (no whole-MB cliff). Defaults to
  // $0.02/MB. The USDC quote is additionally floored at the USDC equivalent
  // of the PS010 sats the stager spends on the BCH pin claim.
  usdcPerMb: parsePositiveNumber(process.env.X402_USDC_PER_MB, 0.02),
  // Minimum charge in USDC, so dust-sized requests are never underpriced.
  minChargeUsdc: parsePositiveNumber(process.env.X402_MIN_CHARGE_USDC, 0.01),
  // Hard timeout (ms) for the BCH/USD spot-rate fetch. Without it a slow
  // price API stalls the request until the client gives up.
  spotRateTimeoutMs: parsePositiveNumber(process.env.X402_SPOT_RATE_TIMEOUT_MS, 10000),

  // Cache TTLs (seconds) for the council sats/MB rate and the spot rate.
  pricingCacheTtlSeconds: parsePositiveNumber(process.env.X402_PRICING_CACHE_TTL, 60),
  spotCacheTtlSeconds: parsePositiveNumber(process.env.X402_SPOT_CACHE_TTL, 60),

  // Facilitator hardening (see src/lib/x402/facilitator-hardening.js).
  // Hard per-call timeouts in milliseconds.
  verifyTimeoutMs: parsePositiveNumber(process.env.X402_VERIFY_TIMEOUT_MS, 10000),
  settleTimeoutMs: parsePositiveNumber(process.env.X402_SETTLE_TIMEOUT_MS, 20000),
  supportedTimeoutMs: parsePositiveNumber(process.env.X402_SUPPORTED_TIMEOUT_MS, 10000),
  // Exponential cooldown for a failing facilitator: base x 2^n, capped.
  facilitatorCooldownBaseMs: parsePositiveNumber(
    process.env.X402_FACILITATOR_COOLDOWN_BASE_MS,
    30000
  ),
  facilitatorCooldownMaxMs: parsePositiveNumber(
    process.env.X402_FACILITATOR_COOLDOWN_MAX_MS,
    600000
  ),
  // Cache TTL (milliseconds) for facilitator /supported capability lists.
  supportedCacheTtlMs: parsePositiveNumber(process.env.X402_SUPPORTED_CACHE_TTL_MS, 300000),
  // Short negative cache after a failed /supported call (milliseconds).
  supportedFailureCacheTtlMs: parsePositiveNumber(
    process.env.X402_SUPPORTED_FAILURE_CACHE_TTL_MS,
    30000
  ),

  // Persisted x402 settlement ledger retention (days).
  ledgerRetentionDays: parsePositiveNumber(process.env.X402_LEDGER_RETENTION_DAYS, 90),

  // Pending-claim dedupe window (milliseconds). A settled settlement-ledger
  // record for a CID that carries a claimTxid and is younger than this window
  // is treated as a broadcast-but-not-yet-confirmed claim: a second paid
  // request for the same CID returns 200 (claimPending) instead of being
  // charged again. A record older than this window is ignored (a claim that
  // old would long since be confirmed or gone).
  pendingClaimDedupeTtlMs: parsePositiveNumber(
    process.env.X402_PENDING_CLAIM_DEDUPE_TTL_MS,
    2 * 60 * 60 * 1000
  ),

  // Async paid-pin-claim flow (Option B: fund sync, claim async). Default ON:
  // X402_ASYNC_CLAIM=false keeps the existing sync generatePinClaim path unchanged.
  asyncClaimEnabled: normalizeBoolean(process.env.X402_ASYNC_CLAIM, true),
  // Optional delay (ms) before the background claim starts, giving the x402
  // middleware's processSettlement() time to finish. 0 disables the delay.
  asyncClaimStartDelayMs: parseNonNegativeNumber(
    process.env.X402_ASYNC_CLAIM_START_DELAY_MS,
    1500
  ),

  // Bounded retry of the pin-claim call after the BCH funding broadcast.
  // Defaults: 3 attempts with 5s / 15s backoff between attempts.
  claimRetryAttempts: parsePositiveNumber(process.env.X402_CLAIM_RETRY_ATTEMPTS, 3),
  claimRetryBaseDelayMs: parsePositiveNumber(process.env.X402_CLAIM_RETRY_BASE_DELAY_MS, 5000),
  claimRetryMultiplier: parsePositiveNumber(process.env.X402_CLAIM_RETRY_MULTIPLIER, 3),
  claimRetryMaxDelayMs: parsePositiveNumber(process.env.X402_CLAIM_RETRY_MAX_DELAY_MS, 60000),

  // Bounded retry of the BCH wallet funding call when the funding UTXO fetch
  // returns no spendable UTXOs ("UTXO list is empty") or fails transiently
  // ("UTXO fetch failed: ..."). A fresh set of UTXOs is fetched before every
  // attempt. Defaults: 5 attempts (1 try + 4 retries) with an explicit
  // 5s / 30s / 90s / 180s schedule (~5 min total) so a multi-minute indexer or
  // consumer-api outage is ridden out. X402_FUND_RETRY_DELAYS_MS overrides the
  // schedule with a CSV list; if X402_FUND_RETRY_BASE_DELAY_MS, _MULTIPLIER or
  // _MAX_DELAY_MS are set instead, the exponential envelope is used. Other
  // errors (insufficient balance, etc.) are never retried.
  fundRetryAttempts: parsePositiveNumber(process.env.X402_FUND_RETRY_ATTEMPTS, 5),
  fundRetryDelaysMs: parsePositiveNumberList(
    process.env.X402_FUND_RETRY_DELAYS_MS,
    [5000, 30000, 90000, 180000]
  ),
  fundRetryBaseDelayMs: parsePositiveNumber(process.env.X402_FUND_RETRY_BASE_DELAY_MS, 5000),
  fundRetryMultiplier: parsePositiveNumber(process.env.X402_FUND_RETRY_MULTIPLIER, 3),
  fundRetryMaxDelayMs: parsePositiveNumber(process.env.X402_FUND_RETRY_MAX_DELAY_MS, 180000),

  // Ordered list of consumer-api base URLs used as the PRIMARY source for the
  // stager wallet's spendable UTXOs when funding a pin claim
  // (POST {base}/bch/utxos with { address }). Overridable via the CSV env var
  // X402_UTXO_CONSUMER_URLS. free-bch is flaky from some vantages, so it is
  // paired with cashstack.tokentiger.com, which serves the identical API.
  utxoConsumerUrls: parseUrlList(
    process.env.X402_UTXO_CONSUMER_URLS,
    ['https://free-bch.fullstack.cash/', 'https://cashstack.tokentiger.com/']
  ),

  // Base URL of the bch-api (fulcrum) instance used to fetch the stager
  // wallet's spendable UTXOs directly when funding a pin claim. The fulcrum
  // endpoint (GET {bchApiUrl}/fulcrum/utxos/<address>) is the LAST RESORT only:
  // bch.fullstack.cash has aggressive rate limits, so the consumer-api sources
  // above (utxoConsumerUrls) are tried first.
  bchApiUrl: (process.env.X402_BCH_API_URL || 'https://bch.fullstack.cash/v6')
    .trim()
    .replace(/\/+$/, ''),

  // Short-lived cache (ms) of a NON-EMPTY funding-UTXO snapshot per address, so
  // a retry within the same claim does not pay another consumer-api round trip
  // (~4 s). Empty answers are never cached, and the entry is dropped once
  // wallet.send() has spent the UTXOs.
  utxoCacheTtlMs: parsePositiveNumber(process.env.X402_UTXO_CACHE_TTL_MS, 30000),

  // Miner fee rate (sat/B) for the stager's BCH funding tx (wallet.send()).
  // minimal-slp-wallet's send() takes no fee argument; the rate is the wallet
  // constructor option `fee` (advancedOptions.fee), which it stores as
  // this.fee and passes to sendBch(). The library default is 1.2 sat/B, which
  // left live claims unconfirmed for ~26 minutes; 2 sat/B confirms promptly
  // without overpaying on a small (a few hundred byte) claim transaction.
  claimFeeRate: parsePositiveNumber(process.env.X402_CLAIM_FEE_RATE, 2)
}
// END x402 CONFIGURATION

export default {
  // Configure TCP port.
  port: process.env.PORT || 5040,

  // Password for HTML UI that displays logs.
  logPass: 'test',

  // Email server settings if nodemailer email notifications are used.
  emailServer: process.env.EMAILSERVER
    ? process.env.EMAILSERVER
    : 'mail.someserver.com',
  emailUser: process.env.EMAILUSER
    ? process.env.EMAILUSER
    : 'noreply@someserver.com',
  emailPassword: process.env.EMAILPASS
    ? process.env.EMAILPASS
    : 'emailpassword',

  // Enable or Disable the usage of Mongo DB.
  noMongo: process.env.NO_MONGO ? true : false,

  // BEGIN WALLET CONFIGURATION

  // BCH Mnemonic for generating encryption keys and payment address
  mnemonic: process.env.MNEMONIC ? process.env.MNEMONIC : '',

  // (Optional) use a wallet file generated by psf-bch-wallet.
  walletFile: process.env.WALLET_FILE
    ? process.env.WALLET_FILE
    : `${__dirname.toString()}/../../wallet.json`,

  // Wallet Configuration
  // Default value: web3 - connect to bch-api through web 3 JSON RPC over IPFS.
  // Alternate value: web2 - connect to bch-api through a web 2 REST API over HTTP.
  walletInterface: process.env.WALLET_INTERFACE ? process.env.WALLET_INTERFACE : 'web3',

  // Wallet API Server
  // Default web2 server: https://api.fullstack.cash/v5/
  // Default web3 server: https://free-bch.fullstack.cash/
  apiServer: process.env.WALLET_INTERFACE === 'web2'
    ? (
        process.env.APISERVER
          ? process.env.APISERVER
          : 'https://bch.fullstack.cash/v6/'
      )
    : 'https://free-bch.fullstack.cash/',

  // Basic Authentication Password for connecting to bch-api through a web 2
  // REST API over HTTP.
  authPass: process.env.WALLET_AUTH_PASS
    ? process.env.WALLET_AUTH_PASS
    : '',

  // FullStack.cash account information, used for automatic JWT handling.
  getJwtAtStartup: process.env.GET_JWT_AT_STARTUP ? true : false,
  authServer: process.env.AUTHSERVER
    ? process.env.AUTHSERVER
    : 'https://auth.fullstack.cash',
  fullstackLogin: process.env.FULLSTACKLOGIN
    ? process.env.FULLSTACKLOGIN
    : 'demo@demo.com',
  fullstackPassword: process.env.FULLSTACKPASS
    ? process.env.FULLSTACKPASS
    : 'demo',

  // END WALLET CONFIGURATION

  // BEGIN IPFS CONFIGURATION

  // Debug verbosity level of helia-coord.
  // 0 = no debug logs. 3 = maximum logs.
  debugLevel: process.env.DEBUG_LEVEL ? parseInt(process.env.DEBUG_LEVEL) : 2,

  // Enable/Disable the IPFS node at startup. Enabled by default.
  useIpfs: process.env.DISABLE_IPFS ? false : true,

  isCircuitRelay: process.env.ENABLE_CIRCUIT_RELAY ? true : false,
  // SSL domain used for websocket connection via browsers.
  crDomain: process.env.CR_DOMAIN ? process.env.CR_DOMAIN : '',

  // Information passed to other IPFS peers about this node.
  apiInfo: 'https://ipfs-service-provider.fullstack.cash/',

  // JSON-LD and Schema.org schema with info about this app.
  announceJsonLd: {
    '@context': 'https://schema.org/',
    '@type': 'WebAPI',
    name: ipfsCoordName,
    version,
    protocol: 'ipfs-file-stager',
    description:
      'This node can be used to upload files for staging to the PSF File Pinning Protocol',
    documentation: 'https://ipfs-service-provider.fullstack.cash/',
    provider: {
      '@type': 'Organization',
      name: 'Permissionless Software Foundation',
      url: 'https://PSFoundation.cash'
    },

    // If this node has an IP4 address or domain name used to provide a REST API.
    web2Api: process.env.WEB2_API ? process.env.WEB2_API : null
  },

  // IPFS Ports
  ipfsTcpPort: process.env.IPFS_TCP_PORT ? process.env.IPFS_TCP_PORT : 4001,
  ipfsWsPort: process.env.IPFS_WS_PORT ? process.env.IPFS_WS_PORT : 4003,
  ipfsWebRtcPort: process.env.IPFS_WEB_RTC_PORT ? process.env.IPFS_WEB_RTC_PORT : 4005,
  connectPref: process.env.CONNECT_PREF, // Used in helia-coord to select connection preference.

  // The IPFS node is embedded via helia-coord. Ports for the embedded node are
  // set above.

  // JSON file used to persist the uploaded CID -> file size map across
  // restarts (so a CID staged before a redeploy stays quotable even after the
  // staged block is gone). Defaults to <repo>/data/staged-sizes.json, which is
  // gitignored. Override with STAGED_SIZES_FILE.
  stagedSizesFile: process.env.STAGED_SIZES_FILE
    ? process.env.STAGED_SIZES_FILE
    : `${__dirname.toString()}/../../data/staged-sizes.json`,

  chatPubSubChan: 'psf-ipfs-chat-001',

  // Optional list of bootstrap peers, replacing helia-coord's hard-coded
  // DEFAULT_BOOTSTRAP_PEERS. Set with the comma-delimited BOOTSTRAP_SERVERS
  // environment variable. Undefined (default) keeps the helia-coord defaults.
  bootstrapPeers: parseBootstrapServers(process.env.BOOTSTRAP_SERVERS),

  // This can add specific Circuit Relay v2 servers to connect to.
  bootstrapRelays: [
    // v2 Circuit Relay (Token Tiger)
    // '/ip4/137.184.93.145/tcp/8001/p2p/12D3KooWGMEKkdJfyZbwdH9EafZbRTtMn7FnhWPrE4MhRty2763g',

    // v2 Circuit Relay server (FullStack.cash)
    // '/ip4/78.46.129.7/tcp/4001/p2p/12D3KooWFQ11GQ5NubsJGhYZ4X3wrAGimLevxfm6HPExCrMYhpSL'
  ],

  // END IPFS CONFIGURATION

  // BCH Payments feature. Disabled by default.
  enableBchPayments: process.env.ENABLE_BCH_PAYMENTS ? true : false,

  // Base URL of the pin-service (ipfs-file-pin-service). It is the only source
  // of the BCH payout address and the sats/MB rate (PS010 v2.0.0 §6, step 1),
  // and it validates the payment before pinning the file. Example value:
  // https://pin.fullstack.cash
  pinServiceUrl: process.env.PIN_SERVICE_URL
    ? process.env.PIN_SERVICE_URL.replace(/\/+$/, '')
    : '',

  // Base URL of the Lighthouse IPFS gateway, used as the last-resort tier of
  // the free thin-proxy download route (GET /ipfs/download/:cid). The CID is
  // appended as /ipfs/<cid>. Override with LIGHTHOUSE_GATEWAY_URL; a trailing
  // slash is stripped.
  lighthouseGatewayUrl: ((process.env.LIGHTHOUSE_GATEWAY_URL || '').trim() ||
    'https://gateway.lighthouse.storage').replace(/\/+$/, ''),

  // Hard timeout (ms) for the pin-service payment-address quote
  // (GET {pinServiceUrl}/ipfs/payment-address). Shared by IpfsUseCases and
  // PricingProvider. Default 20s so a slow/cold-starting pin-service fails
  // fast with "Failed to get a pin price from ..." instead of hanging the
  // request until the client timeout.
  // measured cold quote 8.76 s, warm 4.3 s — keep this comfortably above the
  // cold path (do not tighten below ~15 s).
  pinServiceQuoteTimeoutMs: parsePositiveNumber(
    process.env.PIN_SERVICE_QUOTE_TIMEOUT_MS,
    20000
  ),

  // Account Configuration
  disableNewAccounts: process.env.DISABLE_NEW_ACCOUNTS ? true : false,

  // Admin password
  adminPassword: process.env.ADMIN_PASSWORD,

  // REST API base path (used for the x402 route + discovery manifest).
  apiPrefix: process.env.API_PREFIX || '/ipfs',

  // x402 (USDC on Base) payment layer.
  x402: x402Defaults
}
