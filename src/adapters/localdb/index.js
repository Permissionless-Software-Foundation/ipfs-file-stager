/*
  This library encapsulates code concerned with MongoDB and Mongoose models.
*/

// Load Mongoose models.
import Users from './models/users.js'
import Usage from './models/usage.js'
import X402Settlement from './models/x402-settlement.js'

class LocalDB {
  constructor () {
    // Encapsulate dependencies
    this.Users = Users
    this.Usage = Usage
    this.X402Settlement = X402Settlement
  }
}

export default LocalDB
