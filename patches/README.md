# Vendored dependency patches: P2SH32 payment support

## Why

The pin-service now serves P2SH32 payment addresses (PS010/PSP1 registry,
M12Pool32 covenant). Example:

```
bitcoincash:pwkte358gcgm9rm62pj6m40wvvt06hky5ljzr68rnjxmsjm6u3yw6gy82cs8e
```

A P2SH32 address has a 32-byte hash (cashaddr version byte 11: type P2SH bits
`0b001` = 8, hash size bits `0b011` = 3) and its locking bytecode is:

```
OP_HASH256 <32-byte hash256> OP_EQUAL    ->  aa20<hash256>87
```

Paying such an address from the stager's `_fundBchPayment()` (the x402 pin
claim BCH funding path) used to throw:

```
Expected property "0" of type Buffer(Length: 20), got Buffer(Length: 32)
```

from `minimal-slp-wallet/lib/send-bch.js` -> `@psf/bch-js/src/address.js`
`toLegacyAddress()` (typeforce `Hash160bit` 20-byte check), so the payment
never reached the pool and the pin claim never happened.

After that was fixed, paying the address with the node's dust-bound quote of
546 sats failed at broadcast with `dust (code 64)`: a 546-sat output on a
35-byte P2SH32 locking script is below the standard dust floor
`((scriptBytes + 148) * 3)` = 549 sats.

## Root cause

1. `minimal-slp-wallet@7.1.7` `lib/send-bch.js` `createTransaction()` converts
   every output address with `bchjs.Address.toLegacyAddress(receiver.address)`.
2. `@psf/bch-js@7.1.15` `src/address.js` `toLegacyAddress()` passes the decoded
   hash straight into `Bitcoin.address.toBase58Check(hashBuf, version)`
   (`@psf/bitcoincashjs-lib/src/address.js`), whose `typeforce`
   `types.Hash160bit` rejects a 32-byte hash. That is the exact thrown error.
3. Even without the legacy conversion, `@psf/bch-js` `TransactionBuilder.addOutput()`
   only supports base58 legacy addresses (via `bitcoincashjs-lib`'s
   `toOutputScript`), which can not represent P2SH32 either.

Legacy base58 has no P2SH32 address format, so the payment path must keep the
cashaddr and build the P2SH32 locking script directly.

## Published versions checked

As of this patch there is **no** published version with P2SH32 support:

- `minimal-slp-wallet`: newest on npm is `7.1.7` (the pinned version).
- `@psf/bch-js`: newest on npm is `7.1.15` (the pinned version).

So the fix is vendored here as a set of small textual patches applied to the
local `node_modules` copies (`patches/apply-patches.js`, wired to npm
`postinstall` and runnable with `npm run patch:deps`). Nothing was published to
npm. Each patch carries the marker prefix
`P2SH32-PATCH(ipfs-file-stager):` so it is idempotent and detectable.

## Patches applied

| Package | File | Change |
| --- | --- | --- |
| `@psf/bch-js@7.1.15` | `src/address.js` | Add `Address.isP2SH32Address(address)`: decode cashaddr, return true only for BCH prefixes with type `P2SH` and a 32-byte hash (version byte 11). |
| `@psf/bch-js@7.1.15` | `src/transaction-builder.js` | Add `TransactionBuilder.p2sh32OutputScript(address)` building `aa20<hash256>87`; `addOutput()` uses it before the legacy path. |
| `minimal-slp-wallet@7.1.7` | `lib/send-bch.js` | `createTransaction()` passes P2SH32 addresses through unchanged instead of calling `Address.toLegacyAddress()`, and pads a P2SH32 output below its dust floor up to that floor (rounded up to the next 100 sats, 549 -> 600) before the UTXO/change calculation so the change output absorbs the top-up and the miner fee is unchanged. |

P2PKH and P2SH20 code paths are untouched and stay byte-identical (covered by
golden-transaction regression tests in
`test/unit/lib/p2sh32-payment.unit.js`).

## Dust padding

**Superseded for payment outputs by PS010 §3.2/§3.3.** The pin-service now
quotes `requiredSats()` with the flat 4,000-sat minimum payment:

```
requiredSats    = max(ceil(fileSizeBytes * satsPerMb / 1e6), 4000)
minimumAccepted = max(floor(requiredSats * 0.98), 4000)
```

Every payment leg is therefore >= 4,000 sats, which is far above the dust
floor of a 35-byte P2SH32 output script. The 546-sat figure this section used
to quote was the old PS010 §3.3 P2PKH-derived dust bound, and dust padding no
longer engages for payment outputs.

The P2SH32 dust floor itself is unchanged and is kept here as engineering
context:

```
dust floor = ((outputScriptByteLength) + 148) * 3 = (35 + 148) * 3 = 549 sats
```

The padding is still present in `createTransaction()` (see
`patches/apply-patches.js`) and is applied to **any** P2SH32 destination output
whose `amountSat` is below the dust floor rounded up to the next 100 sats
(600): for a P2SH32 locking script (35 bytes) the computed floor is
`ceil(((35 + 148) * 3) / 100) * 100 = 600`, a small safety margin for nodes
that also count the 9-byte output header in the dust calculation. P2PKH and
P2SH20 outputs are never touched. It is retained defensively: it is a no-op
for the >= 4,000-sat payment legs, but it still protects any other
(non-payment) output to a P2SH32 address that is quoted below the dust floor.
The padding runs in `createTransaction()` before
`getNecessaryUtxosAndChange()`, so any top-up is funded from the change output
and the miner fee is unaffected. Overpaying above the quote is accepted by the
pin-service (`validatePayment()` in
`ipfs-file-pin-service/src/use-cases/bch-payment.js` only rejects
`satsPaid < minimumAccepted`).

## Maintenance

- `npm ci` / `npm install` runs `postinstall` (`node patches/apply-patches.js`)
  automatically. On an already-deployed instance, re-run `npm ci` (or
  `node patches/apply-patches.js`) and restart the process.
- `node patches/apply-patches.js` applies any missing patch (idempotent).
- `node patches/apply-patches.js --check` fails if a patch is not applied.
- If a patch fails to find its target snippet, the dependency was upgraded.
  Check whether the new version supports P2SH32 natively; if so, drop the patch
  and bump the dependency. Otherwise re-vendor the fix.
- When upstream ships P2SH32 support, remove these patches and bump the
  versions in `package.json`.
