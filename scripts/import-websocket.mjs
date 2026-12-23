import ReconnectingWebSocket from 'reconnecting-websocket'
import PQueue from 'p-queue'
import WS from 'ws'
import debug from 'debug'
import nanocurrency from 'nanocurrency'
import dayjs from 'dayjs'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'

import constants from '#constants'
import {
  getAccountInfo,
  getBlocksInfo,
  formatBlockInfo,
  formatAccountInfo,
  getLedger,
  getChain
} from '#common'
import config from '#config'
import db from '#db'
import { save_account_infos } from './lib/upsert-accounts.mjs'

const logger = debug('ws')

const argv = yargs(hideBin(process.argv)).argv

const MIN_BATCH_SIZE = 1000
const ACCOUNTS_BATCH_SIZE = argv.accounts_batch_size || 200
const account_check_queue = new PQueue({ concurrency: 1 })
const account_update_queue = new PQueue({ concurrency: 1 })
let frontiers_queue = {}
let blocks_queue = []
const election_info_queue = {}

const MAX_BACKFILL_ITERATIONS = 500

// catch-up walks of the node ledger (see catch_up_accounts)
const CATCH_UP_MARGIN_SECONDS = 900
const CATCH_UP_RETRY_DELAY_MS = 300000
const CATCH_UP_HOURLY_MINUTE = 45
const LEDGER_REQUEST_TIMEOUT_MS = 600000

// accounts whose backfill threw or aborted, re-checked by the next catch-up
const failed_backfill_accounts = new Set()

const update_account = async ({ account, account_info, block_count }) => {
  let cursor = account_info.frontier
  const height = Number(account_info.block_count)
  let iterations = 0
  let prev_block_count = block_count

  while (block_count < height) {
    iterations++

    if (iterations > MAX_BACKFILL_ITERATIONS) {
      console.error(
        `backfill for ${account} exceeded ${MAX_BACKFILL_ITERATIONS} iterations (height: ${height}, count: ${block_count}), aborting`
      )
      failed_backfill_accounts.add(account)
      break
    }

    logger(
      `account height: ${height}, current count: ${block_count}, cursor: ${cursor}, iteration: ${iterations}`
    )
    const count = Math.min(account_info.block_count, MIN_BATCH_SIZE)
    const chain = await getChain({ block: cursor, count })
    cursor = chain.blocks[chain.blocks.length - 1]
    const { blocks } = await getBlocksInfo({ hashes: chain.blocks })

    const blockInserts = []
    for (const hash in blocks) {
      const block = blocks[hash]
      blockInserts.push({ hash, ...formatBlockInfo(block) })
    }

    if (blockInserts.length) {
      logger(`saving ${blockInserts.length} blocks`)
      await db.raw(
        `INSERT INTO blocks (amount, balance, height, local_timestamp, confirmed, account, previous, representative, link, link_account, signature, work, type, subtype, hash) VALUES ${blockInserts
          .map(
            (block) =>
              `(${block.amount}, ${block.balance}, ${block.height}, ${
                block.local_timestamp
              }, ${block.confirmed ? 1 : 0}, '${block.account}', ${
                block.previous ? `'${block.previous}'` : null
              }, '${block.representative}', '${block.link}', '${
                block.link_account
              }', '${block.signature}', '${block.work}', '${block.type}', ${
                block.subtype ? `'${block.subtype}'` : null
              }, '${block.hash}')`
          )
          .join(', ')}
          ON CONFLICT (hash) DO UPDATE SET local_timestamp = LEAST(blocks.local_timestamp, EXCLUDED.local_timestamp), confirmed = GREATEST(blocks.confirmed, EXCLUDED.confirmed), height = EXCLUDED.height, amount = EXCLUDED.amount, balance = EXCLUDED.balance, previous = EXCLUDED.previous, representative = EXCLUDED.representative, link = EXCLUDED.link, link_account = EXCLUDED.link_account, signature = EXCLUDED.signature, work = EXCLUDED.work, type = EXCLUDED.type, subtype = EXCLUDED.subtype`
      )
    }

    // update count
    const result = await db('blocks')
      .count('* as block_count')
      .where({ account })
    block_count = Number(result[0].block_count)

    // Detect stalled progress (count not increasing despite inserting blocks)
    if (block_count <= prev_block_count && blockInserts.length > 0) {
      console.error(
        `block_count not increasing for ${account} (stuck at ${block_count} after inserting ${blockInserts.length} blocks), possible index corruption, aborting`
      )
      failed_backfill_accounts.add(account)
      break
    }
    prev_block_count = block_count
  }

  logger(`finished processing blocks for ${account}`)
}

const queue_backfill = ({ account, account_info, block_count }) =>
  account_update_queue.add(async () => {
    try {
      await update_account({ account, account_info, block_count })
    } catch (error) {
      console.error(`backfill for ${account} failed: ${error.message}`)
      failed_backfill_accounts.add(account)
    }
  })

/* const check_account = async (account) => {
 *   logger(`processing account ${account}`)
 *
 *   const account_info = await getAccountInfo({ account })
 *   if (account_info.error) return
 *
 *   const key = nanocurrency.derivePublicKey(account)
 *   db('accounts')
 *     .insert({
 *       key,
 *       account,
 *       ...formatAccountInfo(account_info)
 *     })
 *     .onConflict('account')
 *     .merge()
 *
 *   const result = await db('blocks').count('* as block_count').where({ account })
 *   if (!result.length) {
 *     return
 *   }
 *
 *   const { block_count } = result[0]
 *   const height = parseInt(account_info.block_count, 10)
 *   logger(
 *     `found ${block_count} blocks for account ${account} with height ${height}`
 *   )
 *
 *   if (blockCount < height) {
 *     account_update_queue.add(() =>
 *       update_account({ account, account_info, block_count })
 *     )
 *   }
 * }
 *  */

const save_blocks = async () => {
  let hashes = []

  try {
    hashes = [...blocks_queue]
    logger(`processing ${hashes.length} blocks`)

    // clear blocks queue
    blocks_queue = []

    let missing_election_time_count = 0

    // get blocks from rpc and join with election info from websocket
    const res = await getBlocksInfo({ hashes })
    const block_inserts = []
    for (const hash in res.blocks) {
      const block = res.blocks[hash]
      const election_info = election_info_queue[hash] || {}

      if (!election_info.time) {
        missing_election_time_count += 1
      }

      block_inserts.push({
        hash,
        ...formatBlockInfo(block),
        election_duration: election_info.duration
          ? Number(election_info.duration)
          : null,
        election_time: election_info.time ? Number(election_info.time) : null,
        election_tally: election_info.tally
          ? Number(election_info.tally)
          : null,
        election_request_count: election_info.request_count
          ? Number(election_info.request_count)
          : null,
        election_blocks: election_info.blocks
          ? Number(election_info.blocks)
          : null,
        election_voters: election_info.voters
          ? Number(election_info.voters)
          : null
      })
    }

    if (block_inserts.length) {
      logger(
        `saving ${block_inserts.length} blocks with election info, ${missing_election_time_count} missing election time`
      )
      await db.raw(
        `INSERT INTO blocks (amount, balance, height, local_timestamp, confirmed, account, previous, representative, link, link_account, signature, work, type, subtype, hash, election_duration, election_time, election_tally, election_request_count, election_blocks, election_voters) VALUES ${block_inserts
          .map(
            (block) =>
              `(${block.amount}, ${block.balance}, ${block.height}, ${
                block.local_timestamp
              }, ${block.confirmed ? 1 : 0}, '${block.account}', ${
                block.previous ? `'${block.previous}'` : null
              }, '${block.representative}', '${block.link}', '${
                block.link_account
              }', '${block.signature}', '${block.work}', '${block.type}', ${
                block.subtype ? `'${block.subtype}'` : null
              }, '${block.hash}', ${block.election_duration}, ${
                block.election_time
              }, ${block.election_tally}, ${block.election_request_count}, ${
                block.election_blocks
              }, ${block.election_voters})`
          )
          .join(', ')}
          ON CONFLICT (hash) DO UPDATE SET local_timestamp = LEAST(blocks.local_timestamp, EXCLUDED.local_timestamp), confirmed = GREATEST(blocks.confirmed, EXCLUDED.confirmed), height = EXCLUDED.height, amount = EXCLUDED.amount, balance = EXCLUDED.balance, previous = EXCLUDED.previous, representative = EXCLUDED.representative, link = EXCLUDED.link, link_account = EXCLUDED.link_account, signature = EXCLUDED.signature, work = EXCLUDED.work, type = EXCLUDED.type, subtype = EXCLUDED.subtype, election_duration = EXCLUDED.election_duration, election_time = EXCLUDED.election_time, election_tally = EXCLUDED.election_tally, election_request_count = EXCLUDED.election_request_count, election_blocks = EXCLUDED.election_blocks, election_voters = EXCLUDED.election_voters`
      )

      for (const hash of hashes) {
        // remove election_info for block
        delete election_info_queue[hash]
      }
    }
  } catch (error) {
    console.error(`Error saving blocks: ${error.message}`)
    // Re-add the hashes to the queue to try again
    blocks_queue.push(...hashes)
  } finally {
    setTimeout(save_blocks, 20000)
  }
}

const save_frontiers = async () => {
  const accounts = Object.keys(frontiers_queue)
  logger(`processing ${accounts.length} accounts`)

  // clear frontiers queue
  frontiers_queue = {}

  try {
    const account_inserts = []
    for (const account of accounts) {
      const account_info = await getAccountInfo({ account })
      if (account_info.error) continue
      const key = nanocurrency.derivePublicKey(account)
      account_inserts.push({
        key,
        account,
        ...formatAccountInfo(account_info)
      })
    }

    if (account_inserts.length) {
      logger(`saving ${account_inserts.length} accounts`)
      await db('accounts').insert(account_inserts).onConflict('account').merge()
    }
  } catch (error) {
    console.error(`Error saving frontiers: ${error.message}`)
    // Re-add the accounts to the queue to try again
    for (const account of accounts) {
      frontiers_queue[account] = true
    }
  } finally {
    setTimeout(save_frontiers, 60000)
  }
}

const ws = new ReconnectingWebSocket(config.websocketAddress, [], {
  WebSocket: WS,
  connectionTimeout: 1000,
  maxRetries: 100000,
  maxReconnectionDelay: 2000,
  minReconnectionDelay: 10
})

ws.onopen = () => {
  logger('connected')
  const subscription = {
    action: 'subscribe',
    topic: 'confirmation',
    options: {
      include_election_info: true
    }
  }
  ws.send(JSON.stringify(subscription))

  catch_up_accounts({ trigger: 'connect' })
}

ws.onclose = () => {
  logger('disconnected')
  // confirmations are missed from here until the next connect
  lower_catch_up_since(dayjs().unix() - CATCH_UP_MARGIN_SECONDS)
}

ws.onerror = (err) => {
  console.error('ws error:', err)
}

ws.onmessage = (msg) => {
  const { topic, message } = JSON.parse(msg.data)
  const { account, hash, election_info } = message

  if (topic === 'confirmation') {
    logger(`received block: ${hash}`)

    // queue block for saving
    blocks_queue.push(hash)

    // save election info
    election_info_queue[hash] = election_info

    // queue frontier for saving
    frontiers_queue[account] = true

    if (account_check_queue.size < 1000) {
      // TODO - ignore accounts recently checked
      // account_check_queue.add(() => check_account(account))
    }
  }
}

// Catch-up walks of the node ledger find accounts whose blocks the websocket
// missed. A `ledger` call with `modified_since` walks the node's whole accounts
// table however small `count` is, so walks run only on connect, hourly and on
// retry, one at a time.
//
// catch_up_since is the pending window start in unix seconds, or null when
// nothing is pending. It only ever moves earlier until a run takes it.
let catch_up_since = null
let catch_up_watermark_loaded = false
let last_catch_up_started_at = null
let catch_up_in_flight = false
let catch_up_rerun_requested = false
let catch_up_rerun_trigger = null
let catch_up_retry_timer = null

const lower_catch_up_since = (since) => {
  catch_up_since =
    catch_up_since === null ? since : Math.min(catch_up_since, since)
}

const take_catch_up_since = async () => {
  if (!catch_up_watermark_loaded) {
    const rows = await db('blocks').max(
      'local_timestamp as max_local_timestamp'
    )
    const max_local_timestamp = rows[0].max_local_timestamp
    if (max_local_timestamp === null || max_local_timestamp === undefined) {
      console.error(
        'catch-up skipped: blocks is empty, no watermark to start from'
      )
      return null
    }
    lower_catch_up_since(Number(max_local_timestamp) - CATCH_UP_MARGIN_SECONDS)
    catch_up_watermark_loaded = true
  }

  if (catch_up_since === null && last_catch_up_started_at !== null) {
    catch_up_since = last_catch_up_started_at - CATCH_UP_MARGIN_SECONDS
  }

  const since = catch_up_since
  catch_up_since = null
  return since
}

const schedule_catch_up_retry = () => {
  if (catch_up_retry_timer) return
  catch_up_retry_timer = setTimeout(() => {
    catch_up_retry_timer = null
    catch_up_accounts({ trigger: 'retry' })
  }, CATCH_UP_RETRY_DELAY_MS)
}

// queue a backfill for each account whose frontier block is missing from the database
const queue_accounts_behind = async (account_infos) => {
  const addresses = Object.keys(account_infos)
  if (!addresses.length) return 0

  const frontiers = addresses.map((address) => account_infos[address].frontier)
  const rows = await db('blocks').select('hash').whereIn('hash', frontiers)
  const saved_frontiers = new Set(rows.map((row) => row.hash))

  let behind_count = 0
  for (const address of addresses) {
    const account_info = account_infos[address]
    if (saved_frontiers.has(account_info.frontier)) continue

    const result = await db('blocks')
      .count('* as block_count')
      .where({ account: address })
    const block_count = Number(result[0].block_count)
    if (block_count < Number(account_info.block_count)) {
      behind_count += 1
      queue_backfill({ account: address, account_info, block_count })
    }
  }

  return behind_count
}

const catch_up_accounts = async ({ trigger }) => {
  if (catch_up_in_flight) {
    catch_up_rerun_requested = true
    catch_up_rerun_trigger = trigger
    return
  }
  catch_up_in_flight = true

  const started_at = dayjs().unix()
  let since = null

  try {
    since = await take_catch_up_since()
    if (since === null) return

    const walk_started_ms = Date.now()
    const walked_accounts = new Set()
    let cursor = constants.BURN_ACCOUNT
    let pages = 0
    let accounts_returned = 0
    let accounts_behind = 0

    while (true) {
      const response = await getLedger({
        account: cursor,
        count: ACCOUNTS_BATCH_SIZE,
        modified_since: since,
        threshold: 0,
        pending: false,
        representative: true,
        weight: false,
        timeout_ms: LEDGER_REQUEST_TIMEOUT_MS,
        max_retries: 0
      })
      if (response.error) {
        throw new Error(`ledger rpc error: ${response.error}`)
      }
      pages += 1

      const accounts = response.accounts || {}
      const page_addresses = Object.keys(accounts)

      // the start account comes back as the first row of the next page
      const page_account_infos = {}
      for (const address of page_addresses) {
        if (address === cursor && pages > 1) continue
        page_account_infos[address] = accounts[address]
        walked_accounts.add(address)
      }
      accounts_returned += Object.keys(page_account_infos).length
      accounts_behind += await queue_accounts_behind(page_account_infos)

      // Refresh the accounts row for every account the walk returned, not only
      // the ones behind on blocks. The window is the set that changed since the
      // last run, so this repairs an account whose save_frontiers account_info
      // was dropped; the frontier-first block check never notices that case
      // because the block itself arrived.
      await save_account_infos(page_account_infos)

      if (page_addresses.length < ACCOUNTS_BATCH_SIZE) break
      cursor = page_addresses[page_addresses.length - 1]
    }
    const walk_duration_s = (Date.now() - walk_started_ms) / 1000

    // re-check accounts whose earlier backfill failed and the walk did not cover
    const failed_accounts = [...failed_backfill_accounts].filter(
      (account) => !walked_accounts.has(account)
    )
    failed_backfill_accounts.clear()
    const failed_account_infos = {}
    for (const account of failed_accounts) {
      const account_info = await getAccountInfo({ account })
      if (account_info.error) continue
      failed_account_infos[account] = account_info
    }
    const failed_backfills_retried =
      await queue_accounts_behind(failed_account_infos)

    const drain_started_ms = Date.now()
    await account_update_queue.onIdle()
    const drain_duration_s = (Date.now() - drain_started_ms) / 1000

    last_catch_up_started_at = started_at
    console.log(
      `catch-up complete: trigger=${trigger} since=${dayjs
        .unix(since)
        .toISOString()} pages=${pages} accounts_returned=${accounts_returned} accounts_behind=${accounts_behind} failed_backfills_retried=${failed_backfills_retried} failed_backfills_pending=${
        failed_backfill_accounts.size
      } walk_s=${walk_duration_s.toFixed(1)} drain_s=${drain_duration_s.toFixed(
        1
      )}`
    )
  } catch (error) {
    if (since !== null) lower_catch_up_since(since)
    console.error(
      `catch-up failed: trigger=${trigger} error=${error.message}, retrying in ${
        CATCH_UP_RETRY_DELAY_MS / 1000
      }s`
    )
    schedule_catch_up_retry()
  } finally {
    catch_up_in_flight = false
    if (catch_up_rerun_requested) {
      catch_up_rerun_requested = false
      catch_up_accounts({ trigger: catch_up_rerun_trigger })
    }
  }
}

const schedule_hourly_catch_up = () => {
  const now = dayjs()
  let next_run = now.minute(CATCH_UP_HOURLY_MINUTE).second(0).millisecond(0)
  if (!next_run.isAfter(now)) next_run = next_run.add(1, 'hour')
  setTimeout(() => {
    catch_up_accounts({ trigger: 'hourly' })
    schedule_hourly_catch_up()
  }, next_run.diff(now))
}

schedule_hourly_catch_up()
setTimeout(save_blocks, 20000)
setTimeout(save_frontiers, 60000)
