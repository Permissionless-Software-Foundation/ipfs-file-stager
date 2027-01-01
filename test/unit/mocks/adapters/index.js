/*
  Mocks for the Adapter library.
*/

import { MockBchWallet } from "./wallet.js"

class IpfsAdapter {
  constructor () {
    this.ipfs = {
      files: {
        stat: () => {}
      },
      fs:{
        stat: () => { return { fileSize: 100 }},
        addFile: () => { return 'result cid'},
        rm: () => { return true}
      }
    }
  }
}

class IpfsCoordAdapter {
  constructor () {
    this.ipfsCoord = {
      adapters: {
        ipfs: {
          connectToPeer: async () => {}
        }
      },
      useCases: {
        peer: {
          sendPrivateMessage: () => {}
        }
      },
      thisNode: {}
    }
  }
}

const ipfs = {
  ipfsAdapter: new IpfsAdapter(),
  ipfsCoordAdapter: new IpfsCoordAdapter(),
  getStatus: async () => {},
  getPeers: async () => {},
  getRelays: async () => {}
}
ipfs.ipfs = ipfs.ipfsAdapter.ipfs

const localdb = {
  Users: class Users {
    static findById () {}
    static find () {}
    static findOne () {
      return {
        validatePassword: localdb.validatePassword
      }
    }

    async save () {
      return {}
    }

    generateToken () {
      return '123'
    }

    toJSON () {
      return {}
    }

    async remove () {
      return true
    }

    async deleteOne () {
      return true
    }

    async validatePassword () {
      return true
    }
  },
  Usage: class Usage {
    static findById () {}
    static find () {}
    static findOne () {
      return {
        validatePassword: localdb.validatePassword
      }
    }

    async save () {
      return {}
    }

    generateToken () {
      return '123'
    }

    toJSON () {
      return {}
    }

    async remove () {
      return true
    }

    async deleteOne () {
      return true
    }

    async validatePassword () {
      return true
    }
    static async deleteMany(){
      return true
    }
  },

  // In-memory stand-in for the persisted x402 settlement ledger model.
  // Mirrors the Mongoose methods used by src/use-cases/settlement-ledger.js.
  X402Settlement: class X402Settlement {
    static records = new Map()

    static _reset () {
      this.records.clear()
    }

    static _clone (rec) {
      if (!rec) return null
      return {
        ...rec,
        events: (rec.events || []).map(e => ({ ...e }))
      }
    }

    static async findOne (query = {}) {
      return this._clone(this.records.get(query.reference))
    }

    static async create (data = {}) {
      const ref = data.reference
      if (!ref) throw new Error('reference required')
      if (this.records.has(ref)) {
        const err = new Error('E11000 duplicate key error')
        err.code = 11000
        throw err
      }
      const now = new Date()
      const rec = {
        _id: String(this.records.size + 1),
        ...data,
        events: (data.events || []).map(e => ({ ...e })),
        createdAt: data.createdAt || now,
        updatedAt: data.updatedAt || now
      }
      this.records.set(ref, rec)
      return this._clone(rec)
    }

    static async findOneAndUpdate (query = {}, update = {}) {
      const existing = this.records.get(query.reference)
      if (!existing) return null

      const set = update.$set || {}
      Object.assign(existing, set)

      if (update.$push && update.$push.events) {
        existing.events = [...(existing.events || []), { ...update.$push.events }]
      }
      existing.updatedAt = new Date()

      return this._clone(existing)
    }

    static async deleteMany (query = {}) {
      const cutoff = query?.createdAt?.$lt
      let deletedCount = 0
      for (const [ref, rec] of this.records.entries()) {
        if (cutoff && new Date(rec.createdAt) < cutoff) {
          this.records.delete(ref)
          deletedCount++
        }
      }
      return { deletedCount }
    }

    static async find (query = {}) {
      const out = []
      for (const rec of this.records.values()) {
        if (query.status) {
          if (query.status.$in) {
            if (!query.status.$in.includes(rec.status)) continue
          } else if (rec.status !== query.status) {
            continue
          }
        }
        if (query.cid && rec.cid !== query.cid) continue
        if (query.paymentTxid && rec.paymentTxid !== query.paymentTxid) continue
        out.push(this._clone(rec))
      }
      return out
    }
  },

  validatePassword: () => {
    return true
  }
}

class WalletAdapterMock {
  constructor() {
   this.bchWallet = new MockBchWallet()
  }
  async getBalance() {
    return 100
  }
}

const wallet = new WalletAdapterMock()

export default { ipfs, localdb, wallet };
