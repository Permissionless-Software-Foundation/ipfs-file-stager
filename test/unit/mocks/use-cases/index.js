/*
  Mocks for the use cases.
*/
/* eslint-disable */

class UserUseCaseMock {
  async createUser(userObj) {
    return {}
  }

  async getAllUsers() {
    return true
  }

  async getUser(params) {
    return true
  }

  async updateUser(existingUser, newData) {
    return true
  }

  async deleteUser(user) {
    return true
  }

  async authUser(login, passwd) {
    return {
      generateToken: () => { }
    }
  }
}

class UsageUseCaseMock {
  async cleanUsage() {
    return {}
  }

  async getRestSummary() {
    return true
  }

  async getTopIps(params) {
    return true
  }

  async getTopEndpoints(existingUser, newData) {
    return true
  }

  async clearUsage() {
    return true
  }

  async saveUsage() {
    return true
  }
}


class IpfsUseCaseMock {
  async getPaymentAddr() {
    return {}
  }

  async getBchCost() {
    return {}
  }

  async clearStagedFiles() {
    return {}
  }

  async upload() {
    return {}
  }

  async stat() {
    return {}
  }

  async downloadFile() {
    return {}
  }
  async createPinClaim() {
    return {}
  }

  async generatePinClaim() {
    return {}
  }

  async getClaimStatus() {
    return null
  }

  async getPinByPayment() {
    return null
  }
}

class UseCasesMock {
  constuctor(localConfig = {}) {
    // this.user = new UserUseCaseMock(localConfig)
  }

  user = new UserUseCaseMock()
  usage = new UsageUseCaseMock()
  ipfs = new IpfsUseCaseMock()
}


export default UseCasesMock;
