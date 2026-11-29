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
