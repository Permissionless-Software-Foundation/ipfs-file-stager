import { HTTPFacilitatorClient } from '@x402/core/server'
import { RoundRobinFacilitatorClient } from './round-robin-facilitator-client.js'
import { resolveHardeningConfig, withTimeout } from './facilitator-hardening.js'
import { getPaymentReference } from './payment-reference.js'
import { recordPaymentFacilitator } from './facilitator-attribution.js'

// Wrap a single facilitator client with the same hard timeouts and settle
// logging used by the round-robin client, so a hung facilitator can not block
// the request pipeline regardless of how many facilitators are configured.
function withHardening (entry, hardening) {
  const label = entry.name || entry.key || 'facilitator'
  const attributionName = entry.key || entry.name || 'facilitator'

  return {
    async getSupported () {
      return withTimeout(
        () => entry.client.getSupported(),
        hardening.supportedTimeoutMs,
        `getSupported via ${label}`
      )
    },
    async verify (paymentPayload, paymentRequirements) {
      const result = await withTimeout(
        () => entry.client.verify(paymentPayload, paymentRequirements),
        hardening.verifyTimeoutMs,
        `verify via ${label}`
      )

      if (result && result.isValid !== false) {
        recordPaymentFacilitator(getPaymentReference(paymentPayload), attributionName)
      }

      return result
    },
    async settle (paymentPayload, paymentRequirements) {
      const result = await withTimeout(
        () => entry.client.settle(paymentPayload, paymentRequirements),
        hardening.settleTimeoutMs,
        `settle via ${label}`
      )

      if (result && result.success !== false) {
        recordPaymentFacilitator(getPaymentReference(paymentPayload), attributionName)
      }

      const tx = result?.transaction || 'n/a'
      console.log(`[x402] payment settled via ${label} (${entry.url || 'no-url'}) tx=${tx}`)
      return result
    }
  }
}

export function createFacilitatorClient (connectionOpts = [], createAuthHeaders, ClientClass = HTTPFacilitatorClient, opts = {}) {
  const entries = connectionOpts.map(o => ({
    key: o.key,
    name: o.name,
    url: o.url,
    client: new ClientClass({
      url: o.url,
      createAuthHeaders: o.requiresAuth ? createAuthHeaders : null
    })
  }))

  if (entries.length === 0) {
    throw new Error('No facilitator connection options found.')
  }

  const hardening = resolveHardeningConfig(opts)

  if (entries.length === 1) {
    return {
      client: withHardening(entries[0], hardening),
      strategy: 'single'
    }
  }

  return {
    client: new RoundRobinFacilitatorClient(entries, opts),
    strategy: 'round-robin-failover'
  }
}
