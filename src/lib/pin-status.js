/*
  Pin Status Entity

  One canonical definition of what a pin record's status *is*, derived from the
  two fields that carry it (`dataPinned`, `validClaim`). Mirrors
  ipfs-file-pin-service's src/entities/pin-status.js so the stager's
  pin-by-payment document reports the same label the pin-service does.

  PS010 §2.4: `validClaim: false` wins over `dataPinned` - a rejected claim can
  never be reported as `pinned` even if `dataPinned` was set. `validClaim`
  null/undefined means validation has not finished, so the row is `pending`
  (the weakest truthful state) rather than `awaiting-pin`.
*/

export const PIN_STATUS = Object.freeze({
  PINNED: 'pinned',
  AWAITING_PIN: 'awaiting-pin',
  PENDING: 'pending',
  REJECTED: 'rejected'
})

// Derive the pinStatus label for a pin record. Accepts a plain object or a
// mongoose document (both expose the fields as properties).
export function derivePinStatus (doc) {
  const { dataPinned, validClaim } = doc || {}

  let pinStatus = dataPinned ? PIN_STATUS.PINNED : PIN_STATUS.AWAITING_PIN
  if (validClaim === false) pinStatus = PIN_STATUS.REJECTED
  if (validClaim === null || validClaim === undefined) pinStatus = PIN_STATUS.PENDING

  return pinStatus
}

export default derivePinStatus
