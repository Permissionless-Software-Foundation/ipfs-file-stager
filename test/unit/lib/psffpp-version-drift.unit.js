/*
  VersionDriftGuard: regression assertions against the *installed* psffpp
  dependency (not the PSFFPPMock).

  Why this exists:
    - A declared-vs-installed mismatch is a silent no-op. Bumping `psffpp` in
      package.json without reinstalling (npm ci / npm install) leaves the old
      copy in node_modules, so the code keeps running the old fee schedule.
    - psffpp 1.7.0 exports MIN_PAYMENT_SATS (PS010 §3 flat 4,000-sat floor) and
      applies it inside requiredSatsBCH(). The floor binds for every file at or
      below 701,754 bytes at 5,700 sats/MB.

  These tests fail loudly if the installed library is older than declared or
  if a future release drifts the floor.
*/

// Node built-ins
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

// Global npm libraries
import { assert } from 'chai'
import * as psffppExports from 'psffpp'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..'
)

const readJson = (relPath) =>
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'))

describe('#psffpp-version-drift (VersionDriftGuard)', () => {
  describe('installed vs declared version', () => {
    it('should have the declared psffpp version installed in node_modules', () => {
      const pkg = readJson('package.json')
      const installed = readJson('node_modules/psffpp/package.json')

      assert.equal(
        installed.version,
        pkg.dependencies.psffpp,
        'node_modules/psffpp does not match package.json. Run `npm ci`.'
      )
    })

    it('should have psffpp >= 1.7.0 installed', () => {
      const pkg = readJson('package.json')

      assert.equal(pkg.dependencies.psffpp, '1.7.0')
    })
  })

  describe('PS010 4,000-sat floor (real dependency)', () => {
    it('should export MIN_PAYMENT_SATS as 4000', () => {
      assert.equal(psffppExports.MIN_PAYMENT_SATS, 4000)
    })

    it('should quote at least the 4,000-sat floor for a 27,665-byte file at 5,700 sats/MB', () => {
      // 27,665 B * 5,700 sats/MB = 157.69 metered sats -> 4,000 floor.
      const sats = psffppExports.requiredSatsBCH({
        fileSizeBytes: 27665,
        satsPerMb: 5700
      })

      assert.isAtLeast(sats, 4000)
      assert.equal(sats, 4000)
    })

    it('should quote the 4,000-sat floor at the meter crossover', () => {
      // 700,000 B * 5,700 / 1e6 = 3,990 metered sats -> 4,000 floor.
      const sats = psffppExports.requiredSatsBCH({
        fileSizeBytes: 700000,
        satsPerMb: 5700
      })

      assert.equal(sats, 4000)
    })

    it('should meter 1 MB at 5,700 sats/MB', () => {
      const sats = psffppExports.requiredSatsBCH({
        fileSizeBytes: 1000000,
        satsPerMb: 5700
      })

      assert.equal(sats, 5700)
    })
  })
})
