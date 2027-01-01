/*
  REST API Controller library for the /ipfs route
*/

// Global npm libraries

// Local libraries
import wlogger from '../../../adapters/wlogger.js'
import config from '../../../../config/index.js'
import { extractX402Payment } from '../../../lib/x402/payment-header.js'
import { isValidCid } from '../../../lib/cid-validation.js'

class IpfsRESTControllerLib {
  constructor (localConfig = {}) {
    // Dependency Injection.
    this.adapters = localConfig.adapters
    if (!this.adapters) {
      throw new Error(
        'Instance of Adapters library required when instantiating /ipfs REST Controller.'
      )
    }
    this.useCases = localConfig.useCases
    if (!this.useCases) {
      throw new Error(
        'Instance of Use Cases library required when instantiating /ipfs REST Controller.'
      )
    }

    // Encapsulate dependencies
    // this.UserModel = this.adapters.localdb.Users
    // this.userUseCases = this.useCases.user
    this.config = config

    // Bind 'this' object to all subfunctions
    this.getStatus = this.getStatus.bind(this)
    this.getPeers = this.getPeers.bind(this)
    this.getRelays = this.getRelays.bind(this)
    this.handleError = this.handleError.bind(this)
    this.connect = this.connect.bind(this)
    this.getThisNode = this.getThisNode.bind(this)
    this.upload = this.upload.bind(this)
    this.stat = this.stat.bind(this)
    this.downloadFile = this.downloadFile.bind(this)
    this.getPaymentAddr = this.getPaymentAddr.bind(this)
    this.createPinClaim = this.createPinClaim.bind(this)
    this.generatePinClaim = this.generatePinClaim.bind(this)
    this.getClaimStatus = this.getClaimStatus.bind(this)
    this.pinByPayment = this.pinByPayment.bind(this)
    this.getBchCost = this.getBchCost.bind(this)
  }

  /**
   * @api {get} /ipfs Get status on IPFS infrastructure
   * @apiPermission public
   * @apiName GetIpfsStatus
   * @apiGroup REST BCH
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5001/ipfs
   *
   */
  async getStatus (ctx) {
    try {
      const status = await this.adapters.ipfs.getStatus()

      ctx.body = { status }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getStatus(): ')
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/peers Get information on IPFS peers this node is connected to
   * @apiPermission public
   * @apiName GetIpfsPeers
   * @apiGroup REST IPFS
   *
   * @apiParam {Boolean} [showAll=false] Whether to include detailed peer data
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST localhost:5001/ipfs/peers \
   *   -d '{"showAll": false}'
   *
   * @apiSuccess {Object[]} peers Array of peer objects
   * @apiSuccess {String} peers[].peer Peer ID
   * @apiSuccess {String} peers[].name Peer name
   * @apiSuccess {String} peers[].protocol Protocol used by the peer
   * @apiSuccess {String} peers[].version Peer version
   * @apiSuccess {String} peers[].connectionAddr Connection address
   * @apiSuccess {Object} [peers[].peerData] Detailed peer data (when showAll=true)
   */
  async getPeers (ctx) {
    try {
      const showAll = ctx.request.body.showAll

      const peers = await this.adapters.ipfs.getPeers(showAll)

      ctx.body = { peers }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getPeers(): ')
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/relays Get data about the known Circuit Relays
   * @apiPermission public
   * @apiName GetIpfsRelays
   * @apiGroup REST IPFS
   *
   * @apiDescription Returns information about Circuit Relays, both v1 and v2, that this node knows about. V2 relays are hydrated with peer data from the connected peers list.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST localhost:5001/ipfs/relays
   *
   * @apiSuccess {Object} relays Object containing relay information
   * @apiSuccess {Object[]} relays.v2Relays Array of v2 Circuit Relay objects
   * @apiSuccess {String} relays.v2Relays[].ipfsId IPFS ID of the relay
   * @apiSuccess {String} relays.v2Relays[].name Name of the relay (hydrated from peer data)
   * @apiSuccess {String} relays.v2Relays[].description Description of the relay (hydrated from peer data)
   * @apiSuccess {Object[]} relays.v1Relays Array of v1 Circuit Relay configurations
   */
  // Get data about the known Circuit Relays. Hydrate with data from peers list.
  async getRelays (ctx) {
    try {
      const relays = await this.adapters.ipfs.getRelays()

      ctx.body = { relays }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getRelays(): ')
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/connect Connect to a specific IPFS peer
   * @apiPermission public
   * @apiName ConnectToIpfsPeer
   * @apiGroup REST IPFS
   *
   * @apiDescription Attempts to establish a connection to a specific IPFS peer using the provided multiaddr. Optionally returns detailed information about the connection.
   *
   * @apiParam {String} multiaddr Multiaddress of the peer to connect to (required)
   * @apiParam {Boolean} [getDetails=false] Whether to return detailed connection information
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST localhost:5001/ipfs/connect \
   *   -d '{"multiaddr": "/ip4/161.35.99.207/tcp/4001/p2p/12D3KooWDtj9cfj1SKuLbDNKvKRKSsGN8qivq9M8CYpLPDpcD5pu", "getDetails": false}'
   *
   * @apiSuccess {Boolean} success Indicates whether the connection attempt was successful
   * @apiSuccess {Object} [details] Additional connection details (when getDetails=true)
   */
  async connect (ctx) {
    try {
      const multiaddr = ctx.request.body.multiaddr
      const getDetails = ctx.request.body.getDetails

      // console.log('this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs: ', this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs)
      const result = await this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.adapters.ipfs.connectToPeer({ multiaddr, getDetails })
      // console.log('result: ', result)

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/connect():', err)
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/node Get a copy of the thisNode object from helia-coord
   * @apiPermission public
   * @apiName GetThisNode
   * @apiGroup REST BCH
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5001/ipfs/node
   *
   */
  async getThisNode (ctx) {
    try {
      const thisNode = this.adapters.ipfs.ipfsCoordAdapter.ipfsCoord.thisNode

      ctx.body = { thisNode }
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getThisNode(): ')
      // ctx.throw(422, err.message)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/upload Upload a file to IPFS
   * @apiPermission public
   * @apiName UploadFileToIpfs
   * @apiGroup REST IPFS
   *
   * @apiDescription Upload a file via HTTP multipart form data and add it to the IPFS node. The file will be stored in the IPFS network and a CID (Content Identifier) will be returned.
   *
   * @apiParam {File} file File to upload (required, multipart form data)
   *
   * @apiExample Example usage:
   * curl -X POST -F "file=@/path/to/your/file.txt" localhost:5001/ipfs/upload
   *
   * @apiSuccess {String} cid Content Identifier (CID) of the uploaded file
   * @apiSuccess {String} hash Hash of the uploaded file
   * @apiSuccess {Number} size Size of the uploaded file in bytes
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq",
   *       "hash": "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG",
   *       "size": 1024
   *     }
   *
   * @apiError UnprocessableEntity Missing or invalid file parameter
   * @apiError InternalServerError Error uploading file to IPFS
   *
   * @apiErrorExample {json} Error-Response:
   *     HTTP/1.1 422 Unprocessable Entity
   *     {
   *       "status": 422,
   *       "error": "Unprocessable Entity"
   *     }
   */
  // Upload a file via HTTP and add it to the IPFS node.
  async upload (ctx) {
    try {
      // console.log('ctx.request.files: ', ctx.request.files)

      const file = ctx.request.files.file
      // console.log('file: ', file)

      const result = await this.useCases.ipfs.upload({ file })

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/upload(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/stat/:cid Get statistics for a CID
   * @apiPermission public
   * @apiName GetIpfsStat
   * @apiGroup REST IPFS
   *
   * @apiDescription Get statistics and metadata for a specific Content Identifier (CID) in the IPFS network. This endpoint provides information about the file or data associated with the given CID.
   *
   * @apiParam {String} cid Content Identifier (CID) to get statistics for (required, URL parameter)
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5001/ipfs/stat/bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq
   *
   * @apiSuccess {String} cid Content Identifier
   * @apiSuccess {Number} size Size of the data in bytes
   * @apiSuccess {Number} cumulativeSize Cumulative size including all blocks
   * @apiSuccess {Number} blocks Number of blocks in the data
   * @apiSuccess {String} type Type of the data (file, directory, etc.)
   * @apiSuccess {Boolean} withLocality Whether locality information is available
   * @apiSuccess {Number} local Whether the data is stored locally
   * @apiSuccess {Number} sizeLocal Size of locally stored data
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq",
   *       "size": 1024,
   *       "cumulativeSize": 2048,
   *       "blocks": 5,
   *       "type": "file",
   *       "withLocality": false,
   *       "local": 1024,
   *       "sizeLocal": 1024
   *     }
   *
   * @apiError NotFound CID not found or invalid
   * @apiError InternalServerError Error retrieving CID statistics
   *
   * @apiErrorExample {json} Error-Response:
   *     HTTP/1.1 404 Not Found
   *     {
   *       "status": 404,
   *       "error": "Not Found"
   *     }
   */
  // Get statistics on a CID.
  async stat (ctx) {
    try {
      const cid = ctx.params.cid
      // console.log(`stat() getting data on CID ${cid}...`)

      const result = await this.useCases.ipfs.stat({ cid })

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/stat(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/download/:cid Download a file by CID (free thin proxy)
   * @apiPermission public
   * @apiName DownloadFile
   * @apiGroup REST IPFS
   *
   * @apiDescription Free, unauthenticated download route for staged and pinned
   * CIDs (retrieval is free in the PSFFPP model; pinning is the paid act). The
   * stager streams the bytes from the first tier that has the CID: its own
   * Helia node, then the pin-service (`/ipfs/download-cid/:cid`), then the
   * Lighthouse gateway (`/ipfs/:cid`). No x402 payment header is required.
   *
   * @apiParam {String} cid Content Identifier (CIDv0 or CIDv1 base32).
   * @apiParam {String} [name] Optional filename, used for the Content-Disposition
   * attachment header (and to address a file inside a wrapped directory CID).
   *
   * @apiExample Example usage:
   * curl -X GET localhost:5040/ipfs/download/bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq
   *
   * @apiError BadRequest Invalid CID.
   * @apiError NotFound No tier could serve the CID.
   */
  // Free thin-proxy download of a staged or pinned CID. Streams end to end.
  async downloadFile (ctx) {
    try {
      const { cid, name } = ctx.params || {}

      // Validate the CID before any fetch (defense in depth: the use case also
      // validates). Invalid CIDs return 400.
      if (!isValidCid(cid)) {
        const err = new Error('Invalid CID')
        err.status = 400
        throw err
      }

      const { filename, readStream } = await this.useCases.ipfs.downloadFile({ cid, name })

      ctx.body = readStream
      ctx.attachment(filename)
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/downloadFile():', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/getPaymentAddr Get the BCH address and amount to pay for a pin.
   * @apiPermission public
   * @apiName GetPaymentAddr
   * @apiGroup REST BCH
   * @apiDescription Quote the cost of pinning a file (PS010 v2.0.0 §6). The
   * payout address and the sats/MB rate come from the pin-service. In Phase 1
   * there is a single payout address for the whole deployment, so this is a
   * quote: no payment address is generated and no payment record is stored.
   * The amount already includes the flat 4,000-sat minimum payment.
   *
   * @apiParam {Number} sizeInMb Size of the file, in megabytes.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST -d '{ "sizeInMb": 1 }' localhost:5040/ipfs/getPaymentAddr
   *
   * @apiSuccess {String} address BCH payout address to pay.
   * @apiSuccess {Number} satsRequired Amount to pay, in satoshis.
   * @apiSuccess {Number} bchCost The same amount in BCH, for display.
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "address": "bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr",
   *       "satsRequired": 2000,
   *       "bchCost": 0.00002
   *     }
   *
   * @apiError UnprocessableEntity The pin-service did not return a usable quote.
   */
  async getPaymentAddr (ctx) {
    try {
      if (!this.config.enableBchPayments) {
        console.log('Throwing error. This is expected behavior.')
        ctx.throw(501, 'BCH payments are not enabled in this instance of ipfs-file-stager.')
      }

      const { sizeInMb } = ctx.request.body

      const result = await this.useCases.ipfs.getPaymentAddr({ sizeInMb })

      ctx.body = result
    } catch (err) {
      console.error('Error in ipfs/controller.js/getPaymentAddr(): ', err)
      // wlogger.error('Error in ipfs/controller.js/getPaymentAddr(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/createPinClaim Create a Pin Claim for a paid file.
   * @apiPermission public
   * @apiName createPinClaim
   * @apiGroup REST BCH
   * @apiDescription Publish a Pin Claim for a file that has already been paid
   * for in BCH (PS010 v2.0.0 §6, steps 4-6). The payment TX must pay the payout
   * address quoted by the pin-service; the payment txid goes in field 2 of the
   * claim OP_RETURN and the pin-service validates the amount.
   *
   * @apiParam {String} cid CID of the uploaded file.
   * @apiParam {String} filename Original filename, with extension.
   * @apiParam {String} paymentTxid TXID of the BCH payment to the payout address.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST \
   * -d '{ "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq", \
   * "filename": "test.txt", \
   * "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c" }' \
   * localhost:5040/ipfs/createPinClaim
   *
   * @apiSuccess {Boolean} success Always true on success.
   * @apiSuccess {String} paymentTxid TXID of the BCH payment.
   * @apiSuccess {String} claimTxid TXID of the Pin Claim transaction.
   *
   */
  async createPinClaim (ctx) {
    try {
      const { cid, filename, paymentTxid } = ctx.request.body

      const result = await this.useCases.ipfs.createPinClaim({ cid, filename, paymentTxid })

      ctx.body = result
    } catch (err) {
      console.error('Error in ipfs/controller.js/createPinClaim(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {post} /ipfs/generatePinClaim Generate a Pin Claim for a file paid over x402.
   * @apiPermission public
   * @apiName generatePinClaim
   * @apiGroup REST BCH
   * @apiDescription Generate a Pin Claim for a file paid with x402 (USDC on
   * Base). The x402 payment middleware protects this route: the 402 quote is
   * dynamic (council sats/MB × size, converted to USDC). After the facilitator
   * verifies the payment, the amount is validated against the size-based quote
   * and the stager funds the BCH pin claim itself.
   *
   * Two response modes, selected by the server-side `X402_ASYNC_CLAIM` flag:
   *
   * - **Sync (default, `X402_ASYNC_CLAIM` off / `false`)**: the BCH funding tx
   *   is broadcast, the pin claim is broadcast and confirmed in the same
   *   request, and the response is **200** with `claimTxid`.
   * - **Async (`X402_ASYNC_CLAIM=true`)**: the BCH funding tx is broadcast and
   *   the payment is durably recorded as `claim_pending` in the settlement
   *   ledger, then the response is **202 Accepted** with `claimPending: true`
   *   and `paymentTxid` (no `claimTxid` yet). The pin claim is broadcast in the
   *   background; poll `GET /ipfs/claim-status/:cid` for progress. Re-POSTing
   *   the same `cid` while the claim is pending or already pinned returns 200
   *   with `claimPending: true` / `alreadyPinned: true` and is **not** charged
   *   again.
   *
   * Settlement semantics: the x402 middleware settles the USDC payment for any
   * 2xx response and does **not** settle for any status >= 400. In async mode
   * the 202 is only produced after the BCH funding tx exists and
   * `claim_pending` has been persisted, so USDC settles only after the funding
   * tx is broadcast. The `PAYMENT-RESPONSE` settlement header is present on
   * the 200 and 202 paid responses. Any error before the 202 returns 4xx/422
   * and no USDC settles.
   *
   * @apiParam {String} cid CID of the uploaded file.
   * @apiParam {String} filename Original filename, with extension.
   * @apiParam {Number} [sizeInMb] Size of the file, in megabytes (hint only).
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST \
   * -d '{ "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq", \
   * "filename": "test.txt", "sizeInMb": 1 }' \
   * localhost:5040/ipfs/generatePinClaim
   *
   * @apiSuccess {Boolean} success Always true on success.
   * @apiSuccess {String} paymentTxid TXID of the BCH payment that funds the claim.
   * @apiSuccess {String} [claimTxid] TXID of the Pin Claim transaction. Present on the sync 200 path; absent on the async 202 (see `GET /ipfs/claim-status/:cid`).
   * @apiSuccess {Boolean} [claimPending] True on the async 202 path and on the 200 dedupe echo while a claim is pending.
   * @apiSuccess {String} [cid] CID echoed back on the async 202 path and on the dedupe echo.
   * @apiSuccess {Boolean} [alreadyPinned] True on the 200 dedupe echo when the CID already has a valid pin claim.
   * @apiSuccess {String} [claimFailed] True on the 200 dedupe echo when a prior funded claim failed in the claim phase (paymentTxid is still stored; no second charge).
   * @apiSuccess {Object} [x402] Details of the x402 payment that was accepted (payer, scheme, network, nonce, reference, facilitator, amounts).
   *
   * @apiSuccessExample {json} Sync Success-Response (X402_ASYNC_CLAIM off):
   *     HTTP/1.1 200 OK
   *     PAYMENT-RESPONSE: <base64 settlement receipt>
   *     {
   *       "success": true,
   *       "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *       "claimTxid": "6f3c9d2e4a1b8c7d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5",
   *       "x402": {
   *         "payer": "0x0000000000000000000000000000000000000001",
   *         "scheme": "exact",
   *         "network": "eip155:8453",
   *         "reference": "0x...",
   *         "facilitator": "coinbase",
   *         "amountAtomic": "2000",
   *         "amountUsdc": 0.002,
   *         "requiredUsdc": 0.002
   *       }
   *     }
   *
   * @apiSuccessExample {json} Async Pending-Response (X402_ASYNC_CLAIM=true):
   *     HTTP/1.1 202 Accepted
   *     PAYMENT-RESPONSE: <base64 settlement receipt>
   *     {
   *       "success": true,
   *       "claimPending": true,
   *       "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq",
   *       "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *       "x402": {
   *         "payer": "0x0000000000000000000000000000000000000001",
   *         "scheme": "exact",
   *         "network": "eip155:8453",
   *         "reference": "0x...",
   *         "facilitator": "coinbase",
   *         "amountAtomic": "2000",
   *         "amountUsdc": 0.002,
   *         "requiredUsdc": 0.002
   *       }
   *     }
   *
   * @apiError UnprocessableEntity Invalid input, underpayment, or a failure before the BCH funding tx was broadcast (no USDC settles).
   * @apiError PaymentRequired Missing or invalid PAYMENT-SIGNATURE header (402 challenge).
   */
  async generatePinClaim (ctx) {
    try {
      const { cid, filename, sizeInMb, fileSizeInMegabytes } = ctx.request.body || {}

      const x402Payment = extractX402Payment(ctx)

      const result = await this.useCases.ipfs.generatePinClaim({
        cid,
        filename,
        sizeInMb: sizeInMb ?? fileSizeInMegabytes,
        x402Payment
      })

      // Async paid-pin-claim flow: 202 Accepted when the funding tx was
      // broadcast and the claim was durably queued in the background; 200 for
      // the sync path (and for the alreadyPinned/claimPending dedupe echoes).
      ctx.status = result && result.claimPending === true ? 202 : 200
      ctx.body = result
    } catch (err) {
      console.error('Error in ipfs/controller.js/generatePinClaim(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/claim-status/:cid Get the async claim status for a CID
   * @apiPermission public
   * @apiName GetClaimStatus
   * @apiGroup REST BCH
   * @apiDescription Read-only claim-status lookup backed by the x402 settlement
   * ledger. Use this to poll the progress of a paid pin claim created by
   * `POST /ipfs/generatePinClaim` when `X402_ASYNC_CLAIM=true` (the 202 path).
   * No payment header is required and no pin-service round trip is made: this
   * is a fast ledger read.
   *
   * `status` is one of:
   * - `pending`: the BCH funding tx was broadcast and the claim is queued or in
   *   progress (`claim_pending`), or a verified payment has not settled yet.
   *   Poll every few seconds.
   * - `settled`: the Pin Claim tx was broadcast; `claimTxid` is present.
   * - `failed`: the claim phase exhausted its retries. `paymentTxid` is still
   *   present (the funding tx exists on chain, USDC already settled) and
   *   `error` holds the last error message. Re-POSTing the CID does not charge
   *   again; an operator can re-run `POST /ipfs/createPinClaim` with the stored
   *   `paymentTxid`.
   *
   * Returns **404** when the ledger has no funded claim record for the CID
   * (unknown CID, or only a pre-funding failed record with no `paymentTxid`).
   *
   * @apiParam {String} cid Content Identifier (CID) to look up (required, URL parameter).
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET \
   * localhost:5040/ipfs/claim-status/bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq
   *
   * @apiSuccess {String} status Claim status: `pending`, `settled`, or `failed`.
   * @apiSuccess {String} cid Content Identifier the record belongs to.
   * @apiSuccess {String} paymentTxid TXID of the BCH funding transaction broadcast by the stager.
   * @apiSuccess {String} [claimTxid] TXID of the Pin Claim transaction. Present when `status` is `settled`.
   * @apiSuccess {String} [error] Last claim-phase error message. Present when `status` is `failed`.
   *
   * @apiSuccessExample {json} Success-Response (pending):
   *     HTTP/1.1 200 OK
   *     {
   *       "status": "pending",
   *       "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq",
   *       "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c"
   *     }
   *
   * @apiSuccessExample {json} Success-Response (settled):
   *     HTTP/1.1 200 OK
   *     {
   *       "status": "settled",
   *       "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq",
   *       "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *       "claimTxid": "6f3c9d2e4a1b8c7d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5"
   *     }
   *
   * @apiSuccessExample {json} Success-Response (failed):
   *     HTTP/1.1 200 OK
   *     {
   *       "status": "failed",
   *       "cid": "bafybeidhiave6yci6gih6ixv5dp63p2qsgfxei4fwg77fov45qezewlpgq",
   *       "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *       "error": "pin claim broadcast failed: ..."
   *     }
   *
   * @apiError NotFound No funded claim record for this CID.
   *
   * @apiErrorExample {json} Error-Response:
   *     HTTP/1.1 404 Not Found
   *     {
   *       "status": 404,
   *       "error": "Not Found"
   *     }
   */
  // Read-only claim-status lookup backed by the settlement ledger
  // (GET /ipfs/claim-status/:cid). Public: no payment header required. Returns
  // 404 when the ledger has no funded claim record for the CID.
  async getClaimStatus (ctx) {
    try {
      const cid = ctx.params?.cid

      const result = await this.useCases.ipfs.getClaimStatus({ cid })

      if (!result) {
        const err = new Error(`No claim record for CID ${cid}`)
        err.status = 404
        throw err
      }

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/getClaimStatus(): ', err)
      this.handleError(ctx, err)
    }
  }

  /**
   * @api {get} /ipfs/pin-by-payment/:txid Get the pin(s) backed by a payment txid
   * @apiPermission public
   * @apiName PinByPayment
   * @apiGroup REST IPFS
   *
   * @apiDescription Public, no-auth, idempotent receipt lookup for the PSFFPP
   * verifiability loop. Given the BCH payment txid of a pin, returns the
   * payment plus the pin record(s) it backed. A pin claim's OP_RETURN payload
   * is `00510000 ‖ payment-txid ‖ CID`, so the payment txid is the receipt key
   * that links a payment to the pin(s) it bought. One payment can back more
   * than one pin, hence the `pins` array (F9).
   *
   * The txid is trimmed and lowercased before validation, so a checksum-less
   * uppercase txid resolves too. Internal bookkeeping and the raw payment/claim
   * TX objects are never included.
   *
   * A payment that is observable on-chain but whose pin claim has not been
   * recorded/validated yet (a very recent payment, or an async x402 claim still
   * in flight) returns **202** with a `Retry-After` header (seconds); repeat the
   * request after that delay. Once the pin record exists the same request
   * returns **200**. A txid that no pin claim is backed by returns **404** with
   * the distinct code `PAYMENT_NOT_FOUND`.
   *
   * @apiParam {String} txid 64-character hex BCH payment txid (required)
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X GET localhost:5040/ipfs/pin-by-payment/be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c
   *
   * @apiSuccess {Number} schemaVersion Document schema version (always 1)
   * @apiSuccess {Object} payment The payment that funded the pin(s)
   * @apiSuccess {String} payment.paymentTxid The BCH payment txid
   * @apiSuccess {String} payment.proofOfBurnTxid Same value (frozen wire/DB key)
   * @apiSuccess {String} payment.rail Payment rail (always `bch`)
   * @apiSuccess {String} payment.asset Payment asset (always `BCH`)
   * @apiSuccess {Number} payment.satsPaid Sats validated by the pin-service
   * @apiSuccess {Number} payment.paid Alias of satsPaid
   * @apiSuccess {Number} payment.amount Alias of satsPaid
   * @apiSuccess {String} payment.payoutAddress Address the payment was validated against
   * @apiSuccess {String} payment.paymentKind Payment kind recorded by the pin-service
   * @apiSuccess {Boolean} payment.confirmed Whether the payment tx is mined
   * @apiSuccess {Number} payment.blockHeight Block height of the payment tx
   * @apiSuccess {Number} payment.blockTime Block time (unix seconds) of the payment tx
   * @apiSuccess {Object[]} pins Pin records backed by this payment txid
   * @apiSuccess {String} pins[].cid CID of the pinned file
   * @apiSuccess {String} pins[].filename Filename recorded in the claim
   * @apiSuccess {String} pins[].claimTxid TXID of the Pin Claim transaction
   * @apiSuccess {String} pins[].pinStatus pinned | awaiting-pin | pending | rejected
   * @apiSuccess {Boolean} pins[].dataPinned Whether the bytes are pinned locally
   * @apiSuccess {Boolean} pins[].pinned Alias of dataPinned
   * @apiSuccess {Number} pins[].satsPaid Alias of payment.satsPaid
   * @apiSuccess {Number} pins[].paid Alias of satsPaid
   *
   * @apiSuccessExample {json} Success-Response:
   *     HTTP/1.1 200 OK
   *     {
   *       "schemaVersion": 1,
   *       "success": true,
   *       "payment": {
   *         "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *         "proofOfBurnTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *         "rail": "bch",
   *         "asset": "BCH",
   *         "satsPaid": 4000,
   *         "paid": 4000,
   *         "amount": 4000,
   *         "payoutAddress": "bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr",
   *         "paymentKind": "bch-payment",
   *         "confirmed": true,
   *         "blockHeight": 980165
   *       },
   *       "pins": [
   *         {
   *           "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *           "proofOfBurnTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *           "cid": "bafkreigdjrcalphehng2fu7wa3ko3z6hzxn3guij3pficgwjjmi74sci44",
   *           "filename": "test.txt",
   *           "claimTxid": "6f3c9d2e4a1b8c7d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5",
   *           "pinStatus": "pinned",
   *           "validClaim": true,
   *           "dataPinned": true,
   *           "pinned": true,
   *           "satsPaid": 4000,
   *           "paid": 4000,
   *           "recordTime": 1796338944000,
   *           "recordedAt": "2026-12-04T03:02:24.000Z"
   *         }
   *       ]
   *     }
   *
   * @apiSuccessExample {json} Claim-Pending-Response:
   *     HTTP/1.1 202 Accepted
   *     Retry-After: 15
   *     {
   *       "schemaVersion": 1,
   *       "success": true,
   *       "claimPending": true,
   *       "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *       "retryAfter": 15,
   *       "payment": {
   *         "paymentTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *         "proofOfBurnTxid": "be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c",
   *         "rail": "bch",
   *         "asset": "BCH",
   *         "confirmed": false
   *       },
   *       "pins": []
   *     }
   *
   * @apiError UnprocessableEntity txid is not a 64-character hex string
   * @apiError NotFound PAYMENT_NOT_FOUND: no pin claim is backed by this payment txid
   * @apiError InternalServerError Unexpected server error
   *
   * @apiErrorExample {json} Error-Response:
   *     HTTP/1.1 404 Not Found
   *     {
   *       "success": false,
   *       "status": "PAYMENT_NOT_FOUND",
   *       "message": "No pin claim is backed by payment txid be4b63156c93f58ed311d403d9f756deda9abbc81d0fef8fbe5d769538b4261c."
   *     }
   */
  // Look up the payment + pin record(s) backed by a BCH payment txid.
  //
  // This deliberately does not use handleError(): that defaults every unstamped
  // error to 422, which would report an unreachable pin-service or chain
  // indexer as "your txid is unprocessable". Errors are returned as JSON
  // objects so a `curl | jq` client never has to special-case an error body.
  async pinByPayment (ctx) {
    try {
      const { txid } = ctx.params || {}

      const result = await this.useCases.ipfs.getPinByPayment({ txid })

      // Async/pending claim: 202 + Retry-After so a payer can poll. Set the
      // status before the body (Koa's body setter assigns 200 unless an
      // explicit status was set first).
      if (result && result.claimPending === true) {
        ctx.status = 202
        ctx.set('Retry-After', String(result.retryAfter || 15))
      }

      ctx.body = result
    } catch (err) {
      wlogger.error('Error in ipfs/controller.js/pinByPayment():', err)

      const status = err.status === 404 || err.status === 422 ? err.status : 500

      ctx.status = status

      if (status === 404) {
        // Distinct machine code: no pin claim is backed by this txid.
        ctx.body = {
          success: false,
          status: err.code || 'PAYMENT_NOT_FOUND',
          message: err.message
        }
      } else {
        const errorName = {
          422: 'Unprocessable Entity',
          500: 'Internal Server Error'
        }
        ctx.body = {
          success: false,
          status,
          error: errorName[status],
          message: err.message
        }
      }
    }
  }

  /**
   * @api {post} /ipfs/getBchCost Get the cost, in sats, to pin a file.
   * @apiPermission public
   * @apiName getBchCost
   * @apiGroup REST BCH
   * @apiDescription Quote the cost of pinning a file, in satoshis, using the
   * payout address and sats/MB rate served by the pin-service (PS010 v2.0.0
   * §3 and §6). The flat 4,000-sat minimum payment is already included.
   *
   * @apiParam {Number} sizeInMb Size of the file, in megabytes.
   *
   * @apiExample Example usage:
   * curl -H "Content-Type: application/json" -X POST -d '{ "sizeInMb": 1 }' localhost:5040/ipfs/getBchCost
   *
   * @apiSuccess {String} address BCH payout address to pay.
   * @apiSuccess {Number} satsRequired Amount to pay, in satoshis.
   * @apiSuccess {Number} bchCost The same amount in BCH, for display.
   *
   * @apiError UnprocessableEntity The pin-service did not return a usable quote.
   */
  async getBchCost (ctx) {
    try {
      const { sizeInMb } = ctx.request.body

      const result = await this.useCases.ipfs.getBchCost({ sizeInMb })

      ctx.body = result
    } catch (err) {
      console.error('Error in ipfs/controller.js/getBchCost(): ', err)
      this.handleError(ctx, err)
    }
  }

  // DRY error handler
  handleError (ctx, err) {
    // If an HTTP status is specified by the buisiness logic, use that.
    if (err.status) {
      if (err.message) {
        ctx.throw(err.status, err.message)
      } else {
        ctx.throw(err.status)
      }
    } else {
      // By default use a 422 error if the HTTP status is not specified.
      ctx.throw(422, err.message)
    }
  }
}

// module.exports = IpfsRESTControllerLib
export default IpfsRESTControllerLib
