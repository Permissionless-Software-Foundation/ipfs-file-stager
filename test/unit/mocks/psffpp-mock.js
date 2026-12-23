
class PSFFPPMock {
  constructor() {
    this.createPinClaim = async () => {
      return 'txid'
    }
    this.createPinClaimBCH = async (inObj = {}) => {
      return {
        paymentTxid: inObj.paymentTxid,
        claimTxid: 'fake-claim-txid'
      }
    }
  }
}

// Stand-in for the fee-schedule helper exported by psffpp. The real formula is
// tested in the psffpp repo; here it only stands in for the dependency. Kept in
// lockstep: current formula is max(metered, flat minimum payment 4,000 sats).
const MIN_PAYMENT_SATS = 4000

function requiredSatsBCH (inObj = {}) {
  const { fileSizeBytes, satsPerMb } = inObj

  return Math.max(
    Math.ceil((fileSizeBytes * satsPerMb) / 1000000),
    MIN_PAYMENT_SATS
  )
}

export default { PSFFPPMock, requiredSatsBCH }
