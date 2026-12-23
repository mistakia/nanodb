import got from 'got'
import { fileURLToPath } from 'url'
import constants from './constants.mjs'

import config from '#config'

export const isMain = (path) => process.argv[1] === fileURLToPath(path)
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const POST = (data) => ({
  method: 'POST',
  body: JSON.stringify(data),
  headers: {
    'Content-Type': 'application/json'
  }
})

const RETRY_BACKOFF = 5000

export const rpc_request = async ({
  url,
  retries = 0,
  timeout_ms = 50000,
  max_retries = 0,
  ...options
}) => {
  try {
    if (retries > 0) {
      console.log(`retrying ${url}, retries: ${retries}`)
    }
    return await got(url, {
      ...options,
      timeout: {
        request: timeout_ms
      }
    }).json()
  } catch (error) {
    if (retries < max_retries) {
      const wait_time = RETRY_BACKOFF * Math.pow(2, retries)
      await wait(wait_time)
      return rpc_request({
        url,
        retries: retries + 1,
        timeout_ms,
        max_retries,
        ...options
      })
    } else {
      throw error
    }
  }
}

const rpc_request_options = (data) => {
  return { url: config.rpcAddress, ...POST(data) }
}

export const getFrontierCount = () => {
  const data = {
    action: 'frontier_count'
  }
  const options = rpc_request_options(data)
  return rpc_request(options)
}

/* eslint-disable camelcase */
export const getLedger = ({
  account = constants.BURN_ACCOUNT,
  count = 1,
  threshold = 100000000000000000,
  pending = true,
  representative = true,
  weight = true,
  modified_since,
  sorting,
  timeout_ms,
  max_retries
}) => {
  const data = {
    action: 'ledger',
    pending,
    representative,
    weight,
    account,
    threshold,
    count,
    modified_since,
    sorting
  }
  const options = rpc_request_options(data)
  return rpc_request({ ...options, timeout_ms, max_retries })
}
/* eslint-enable camelcase */

export const getBlocksInfo = ({ hashes, timeout_ms, max_retries }) => {
  const data = {
    action: 'blocks_info',
    include_not_found: true,
    source: true,
    json_block: true,
    hashes
  }
  const options = rpc_request_options(data)
  return rpc_request({ ...options, timeout_ms, max_retries })
}

export const getAccountInfo = ({ account, timeout_ms, max_retries }) => {
  const data = {
    action: 'account_info',
    account,
    representative: true,
    weight: true,
    pending: true,
    include_confirmed: true
  }
  const options = rpc_request_options(data)
  return rpc_request({ ...options, timeout_ms, max_retries })
}

export const getAccountHistory = ({
  account,
  count = 1,
  offset,
  reverse = false,
  raw = false,
  timeout_ms,
  max_retries
}) => {
  const data = {
    action: 'account_history',
    account,
    count,
    offset,
    reverse,
    raw
  }
  const options = rpc_request_options(data)
  return rpc_request({ ...options, timeout_ms, max_retries })
}

export const getChain = ({ block, count }) => {
  const data = {
    action: 'chain',
    block,
    count
  }
  const options = rpc_request_options(data)
  return rpc_request(options)
}

/* eslint-disable camelcase */
export const formatAccountInfo = ({
  frontier,
  open_block,
  representative_block,
  balance,
  modified_timestamp,
  block_count,
  representative,
  weight,
  pending,
  confirmed_height,
  confirmed_frontier
}) => ({
  frontier,
  open_block,
  representative_block,
  balance,
  modified_timestamp,
  block_count,
  representative,
  weight,
  pending,
  confirmation_height: confirmed_height,
  confirmation_height_frontier: confirmed_frontier
})

export const formatBlockInfo = ({
  amount,
  balance,
  block_account,
  height,
  local_timestamp,
  confirmed,
  contents,
  subtype,
  source_account
}) => ({
  amount,
  balance,
  height,
  local_timestamp,
  confirmed: confirmed === 'true',
  account: contents.account || block_account,
  previous: contents.previous || null,
  representative: contents.representative,
  link: contents.link || contents.destination || contents.source,
  link_account:
    (source_account !== '0' && source_account) || // receive
    (contents.link_as_account !== constants.BURN_ACCOUNT &&
      contents.link_as_account) || // send
    contents.destination || // send
    contents.representative || // change
    null,
  signature: contents.signature,
  work: contents.work,
  type: constants.blockType[contents.type],
  subtype: constants.blockSubType[subtype] || null
})
/* eslint-enable camelcase */
