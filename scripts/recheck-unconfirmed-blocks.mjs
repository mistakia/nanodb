// Rechecks every block nanodb holds as unconfirmed (confirmed = 0) against
// the node, so the unconfirmed set tracks the node instead of whatever
// blocks_info said at write time.
//
// - confirmed on the node: marked confirmed = 1
// - still unconfirmed on the node: left in place
// - missing from the node: deleted only when a lost fork is proven (the node
//   has cemented a different block in the row's place, or the row builds on a
//   lost fork); each deleted row is archived first as one JSON line, since the
//   node cannot return it again
//
// Without --apply the run classifies and prints its summary but writes
// nothing. Runs every five minutes from server/crontab under job-wrapper.sh,
// which reports each run to the runs ledger; this script emits no signals.
import fs from 'fs/promises'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'

import config from '#config'
import { getAccountInfo, getBlocksInfo, isMain } from '#common'
import db from '#db'

const JOB_NAME = 'nanodb-recheck-unconfirmed-blocks'
export const BLOCKS_INFO_BATCH_SIZE = 1000
export const RUN_DEADLINE_SECONDS = 240
export const MAXIMUM_DELETIONS_PER_RUN = 100
export const MAXIMUM_UNCONFIRMED_BLOCK_AGE_SECONDS = 86400
const RPC_TIMEOUT_MS = 10000
const RPC_MAX_RETRIES = 2
const ZERO_HASH = '0'.repeat(64)
// Blocks the whole network has left uncemented (checked 2026-12-24 against
// this node, rpc.nano.to and node.somenano.com), held out of the age oracle so
// one known stall does not fail every run. Clearing them is
// user:task/nano-cryptocurrency/cement-stuck-blocks-on-nano-16znoj.md; remove
// each hash here once it cements. A hash here still counts toward the age
// oracle if the node stops reporting it as unconfirmed.
export const KNOWN_NETWORK_STALL_HASHES = new Set([
  // nano_16znojcn1o8shxhrp6tr7nc389txtea4qkituxxn8jwtc4kou16pt7ctwrxh
  // heights 191670-191678
  '4EA331FA72C33A7A05AE53867B33E33254EA074556CA3205D2A422BD0A9F261A',
  'B80EE36D961148A71C4B8EAC36B1D21546F962D36755C54843EA7E6E89F9B02B',
  '28B7E8500CDE88F9AEE150B63631D5CC7DE42BB1749E69BB420488BCCDF6ADA8',
  '09068FBBED572CB535E3FA96DF475345E75AC1CD0C28B3030B27FD88428CD5D9',
  '6C7ACA3642401F237A4B6EAC6340B76BFF8CE1312E0ED95341136AF3FDDFC44F',
  '58599632275F1A1E022AA8069425819CFCA08FF42253C3013BA546D00F57F564',
  'D2B5E864510D831E42C7978BAD8B2CD9BAE2E0291501A8D36FA0DC46B93F3D5E',
  '6B915EB7053B20AAE67A956F9720A04321550894C710D139E7DCD9AB4CAAA070',
  '574B648B1B19373CE268EEF574E84052F9B39B3116D0CA4CACD7538FAC137560'
])
const LOST_FORK_ARCHIVE_PATH =
  '/home/user/nanodb-archive/lost-fork-blocks.jsonl'

export const FAILURE_REASONS = {
  node_rpc_failed: 'node rpc failed',
  node_response_invalid: 'node response invalid',
  run_deadline_exceeded: 'run deadline exceeded',
  lost_fork_deletion_guard_tripped: 'lost-fork deletion guard tripped',
  unconfirmed_block_too_old: 'unconfirmed block older than 24 hours',
  write_failed: 'database or archive write failed'
}

export class RecheckFailure extends Error {
  constructor(reason, detail) {
    super(detail ? `${reason}: ${detail}` : reason)
    this.reason = reason
  }
}

const invalid = (detail) =>
  new RecheckFailure(FAILURE_REASONS.node_response_invalid, detail)

const is_plain_object = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

// The node encodes an empty list or map as "". A top-level error arrives as
// HTTP 200 with an `error` field, so it must never read as "all missing".
export const validate_blocks_info_response = ({ response, hashes }) => {
  if (!is_plain_object(response))
    throw invalid('blocks_info body not an object')
  if (response.error !== undefined) {
    throw invalid(`blocks_info error ${JSON.stringify(response.error)}`)
  }

  const { blocks: raw_blocks, blocks_not_found: raw_not_found } = response
  if (!(is_plain_object(raw_blocks) || raw_blocks === '')) {
    throw invalid('blocks_info blocks is neither an object nor ""')
  }
  if (!(
    Array.isArray(raw_not_found) ||
    raw_not_found === '' ||
    raw_not_found === undefined
  )) {
    throw invalid('blocks_info blocks_not_found is neither a list nor ""')
  }

  const blocks = raw_blocks === '' ? {} : raw_blocks
  const blocks_not_found = new Set(
    Array.isArray(raw_not_found) ? raw_not_found : []
  )

  for (const hash of hashes) {
    const block = blocks[hash]
    if (block === undefined) {
      if (!blocks_not_found.has(hash)) {
        throw invalid(`blocks_info omitted requested hash ${hash}`)
      }
      continue
    }
    if (block.confirmed !== 'true' && block.confirmed !== 'false') {
      throw invalid(`blocks_info confirmed field invalid for ${hash}`)
    }
  }

  return { blocks, blocks_not_found }
}

// Splits rows by what a validated blocks_info response says about each.
export const classify_rows = ({ rows, blocks }) => {
  const confirmed_rows = []
  const unconfirmed_rows = []
  const missing_rows = []
  for (const row of rows) {
    const block = blocks[row.hash]
    if (block === undefined) missing_rows.push(row)
    else if (block.confirmed === 'true') confirmed_rows.push(row)
    else unconfirmed_rows.push(row)
  }
  return { confirmed_rows, unconfirmed_rows, missing_rows }
}

// A missing row is a lost fork only when the node has cemented its account
// at or past the row's height and one of these holds:
// (a) height 1 with no previous: the account's open_block is a different hash;
// (b) the node holds the row's previous as a confirmed block of the row's
//     account at exactly height - 1, and that block's successor is a
//     non-zero hash other than the row's;
// (c) the row's previous is a lost fork proven earlier in the same run, since a
//     block on a never-ledger parent can never enter the ledger.
// Anything else (unknown account, account behind the row, a previous the node
// lacks, a resyncing or pruned node) leaves the row unresolved, never deleted.
// node_hash is the block the node holds in the row's place, null under (c).
export const decide_lost_fork = ({
  row,
  account_info,
  previous_block,
  proven_lost_fork_hashes = new Set()
}) => {
  const refused = { lost_fork: false }
  if (!account_info || account_info.error !== undefined) return refused
  if (!Number.isInteger(row.height) || row.height < 1) return refused
  const confirmed_height = Number(account_info.confirmed_height)
  if (!Number.isInteger(confirmed_height) || confirmed_height < row.height) {
    return refused
  }

  if (row.height === 1) {
    // An open block has no previous: the zero hash for a state block, null for
    // a legacy open. Anything else means the stored height is wrong.
    if (row.previous && row.previous !== ZERO_HASH) return refused
    const open_block = account_info.open_block
    if (typeof open_block !== 'string' || !open_block) return refused
    if (open_block === row.hash) return refused
    return { lost_fork: true, node_hash: open_block }
  }

  if (previous_block !== undefined) {
    const successor = previous_block.successor
    if (
      previous_block.block_account === row.account &&
      previous_block.confirmed === 'true' &&
      Number(previous_block.height) === row.height - 1 &&
      typeof successor === 'string' &&
      successor &&
      successor !== ZERO_HASH &&
      successor !== row.hash
    ) {
      return { lost_fork: true, node_hash: successor }
    }
    return refused
  }

  if (row.previous && proven_lost_fork_hashes.has(row.previous)) {
    return { lost_fork: true, node_hash: null }
  }
  return refused
}

const call_node = async (request) => {
  try {
    return await request()
  } catch (error) {
    throw new RecheckFailure(FAILURE_REASONS.node_rpc_failed, error.message)
  }
}

const chunk = (items, size) => {
  const chunks = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

// Classifies every row against the node, then writes. A node failure or an
// invalid blocks_info response aborts before any write; a deadline stops
// classifying and writes what was classified, so a slow node still makes
// progress. A row whose fork proof cannot be read (no height, a node error on
// its account, a previous the node lacks) is unresolved rather than fatal, so
// one row never stalls the sweep.
//
// rows: { hash, account, height, previous, local_timestamp }
// rpc: { blocks_info({ hashes }), account_info({ account }) }
// store: { mark_confirmed(hashes) -> count,
//          archive_and_delete_lost_forks(lost_forks) -> count }
export const recheck_unconfirmed_blocks = async ({
  rows,
  rpc,
  store,
  apply = false,
  allow_mass_deletion = false,
  known_network_stall_hashes = KNOWN_NETWORK_STALL_HASHES,
  now_seconds = Math.floor(Date.now() / 1000),
  deadline_ms = Date.now() + RUN_DEADLINE_SECONDS * 1000,
  clock_ms = () => Date.now()
}) => {
  const confirmed_rows = []
  const unconfirmed_rows = []
  const unresolved_rows = []
  const lost_forks = []
  const missing_rows = []
  let deadline_exceeded = false

  for (const batch of chunk(rows, BLOCKS_INFO_BATCH_SIZE)) {
    if (clock_ms() > deadline_ms) {
      deadline_exceeded = true
      break
    }
    const hashes = batch.map((row) => row.hash)
    const response = await call_node(() => rpc.blocks_info({ hashes }))
    const { blocks } = validate_blocks_info_response({ response, hashes })
    const classified = classify_rows({ rows: batch, blocks })
    confirmed_rows.push(...classified.confirmed_rows)
    unconfirmed_rows.push(...classified.unconfirmed_rows)
    missing_rows.push(...classified.missing_rows)
  }

  // Fork proofs: account_info per account first, then one batched
  // blocks_info over the missing rows' previous hashes. That order matters:
  // once the account is cemented past a height, the successor in that slot
  // can no longer change, so a successor read after the cemented height is
  // safe to pair with it. Rows are decided per account in ascending height so
  // a parent is decided before its descendants. Rows left unchecked by the
  // deadline are left for the next run.
  if (!deadline_exceeded && missing_rows.length) {
    const rows_by_account = new Map()
    for (const row of missing_rows) {
      if (!Number.isInteger(row.height) || row.height < 1) {
        unresolved_rows.push(row)
        continue
      }
      if (!rows_by_account.has(row.account))
        rows_by_account.set(row.account, [])
      rows_by_account.get(row.account).push(row)
    }

    const account_info_by_account = new Map()
    for (const account of rows_by_account.keys()) {
      if (clock_ms() > deadline_ms) {
        deadline_exceeded = true
        break
      }
      const account_info = await call_node(() => rpc.account_info({ account }))
      if (!is_plain_object(account_info)) {
        throw invalid('account_info body not an object')
      }
      account_info_by_account.set(account, account_info)
    }

    const previous_hashes = [
      ...new Set(
        [...rows_by_account.values()]
          .flat()
          .filter((row) => row.height > 1 && row.previous)
          .map((row) => row.previous)
      )
    ]
    const previous_blocks = {}
    for (const hashes of chunk(previous_hashes, BLOCKS_INFO_BATCH_SIZE)) {
      if (deadline_exceeded) break
      if (clock_ms() > deadline_ms) {
        deadline_exceeded = true
        break
      }
      const response = await call_node(() => rpc.blocks_info({ hashes }))
      const { blocks } = validate_blocks_info_response({ response, hashes })
      Object.assign(previous_blocks, blocks)
    }

    const proven_lost_fork_hashes = new Set()
    for (const [account, account_rows] of rows_by_account) {
      if (deadline_exceeded) break
      const account_info = account_info_by_account.get(account)
      account_rows.sort((left, right) => left.height - right.height)
      for (const row of account_rows) {
        const decision = decide_lost_fork({
          row,
          account_info,
          previous_block: row.previous
            ? previous_blocks[row.previous]
            : undefined,
          proven_lost_fork_hashes
        })
        if (decision.lost_fork) {
          proven_lost_fork_hashes.add(row.hash)
          lost_forks.push({ ...row, node_hash: decision.node_hash })
        } else {
          unresolved_rows.push(row)
        }
      }
    }
  }

  const guard_tripped =
    lost_forks.length > MAXIMUM_DELETIONS_PER_RUN && !allow_mass_deletion
  const confirmed_hashes = confirmed_rows.map((row) => row.hash)

  let blocks_marked_confirmed_count = apply ? 0 : confirmed_hashes.length
  let blocks_deleted_lost_fork_count = 0
  let write_error = null
  if (apply) {
    // Counts accumulate per chunk, so a write that fails partway still
    // reports what it changed.
    try {
      for (const hashes_chunk of chunk(
        confirmed_hashes,
        BLOCKS_INFO_BATCH_SIZE
      )) {
        blocks_marked_confirmed_count +=
          await store.mark_confirmed(hashes_chunk)
      }
      if (!guard_tripped) {
        for (const forks_chunk of chunk(lost_forks, BLOCKS_INFO_BATCH_SIZE)) {
          blocks_deleted_lost_fork_count +=
            await store.archive_and_delete_lost_forks(forks_chunk)
        }
      }
    } catch (error) {
      write_error = error
    }
  }

  // A known network stall is exempt only while the node still reports it
  // unconfirmed; missing or unresolved, it is judged like any other row.
  const known_network_stall_rows = unconfirmed_rows.filter((row) =>
    known_network_stall_hashes.has(row.hash)
  )
  const remaining_rows = [
    ...unconfirmed_rows.filter(
      (row) => !known_network_stall_hashes.has(row.hash)
    ),
    ...unresolved_rows
  ]
  // A loop, not Math.min(...rows): spreading a large backlog overflows the
  // call stack.
  let oldest_local_timestamp = null
  for (const row of remaining_rows) {
    if (
      oldest_local_timestamp === null ||
      row.local_timestamp < oldest_local_timestamp
    ) {
      oldest_local_timestamp = row.local_timestamp
    }
  }
  const oldest_unconfirmed_block_age_seconds =
    oldest_local_timestamp === null ? 0 : now_seconds - oldest_local_timestamp

  let failure_reason = null
  if (write_error) {
    failure_reason = `${FAILURE_REASONS.write_failed}: ${write_error.message}`
  } else if (deadline_exceeded)
    failure_reason = FAILURE_REASONS.run_deadline_exceeded
  else if (guard_tripped) {
    failure_reason = FAILURE_REASONS.lost_fork_deletion_guard_tripped
  } else if (
    oldest_unconfirmed_block_age_seconds > MAXIMUM_UNCONFIRMED_BLOCK_AGE_SECONDS
  ) {
    failure_reason = FAILURE_REASONS.unconfirmed_block_too_old
  }

  return {
    counts: {
      blocks_checked_count:
        confirmed_rows.length +
        unconfirmed_rows.length +
        unresolved_rows.length +
        lost_forks.length,
      blocks_marked_confirmed_count,
      blocks_proven_lost_fork_count: lost_forks.length,
      blocks_deleted_lost_fork_count,
      blocks_unresolved_missing_from_node_count: unresolved_rows.length,
      blocks_still_unconfirmed_count: unconfirmed_rows.length,
      blocks_known_network_stall_count: known_network_stall_rows.length,
      oldest_unconfirmed_block_age_seconds,
      apply
    },
    lost_forks,
    unresolved_rows,
    failure_reason
  }
}

export const format_summary_line = (counts) =>
  [
    JOB_NAME,
    ...Object.entries(counts).map(([key, value]) => `${key}=${value}`)
  ].join(' ')

const write_line = (stream, line) =>
  new Promise((resolve) => stream.write(`${line}\n`, resolve))

// The database store. Each call takes one chunk of at most
// BLOCKS_INFO_BATCH_SIZE items; recheck_unconfirmed_blocks does the chunking.
export const create_store = ({ knex, archive_path }) => ({
  mark_confirmed: (hashes) =>
    knex('blocks')
      .whereIn('hash', hashes)
      .where('confirmed', 0)
      .update({ confirmed: 1 }),
  archive_and_delete_lost_forks: async (lost_forks) => {
    const node_hash_by_hash = new Map(
      lost_forks.map((fork) => [fork.hash, fork.node_hash])
    )
    const block_rows = await knex('blocks')
      .whereIn('hash', [...node_hash_by_hash.keys()])
      .where('confirmed', 0)
    if (!block_rows.length) return 0
    const archived_at = new Date().toISOString()
    const lines = block_rows.map((block_row) =>
      JSON.stringify({
        archived_at,
        node_hash_at_height: node_hash_by_hash.get(block_row.hash),
        block: block_row
      })
    )
    // Archive before delete: a failed append throws with nothing deleted.
    await fs.appendFile(archive_path, `${lines.join('\n')}\n`)
    return knex('blocks')
      .whereIn(
        'hash',
        block_rows.map((block_row) => block_row.hash)
      )
      .where('confirmed', 0)
      .del()
  }
})

const node_rpc = {
  blocks_info: ({ hashes }) =>
    getBlocksInfo({
      hashes,
      timeout_ms: RPC_TIMEOUT_MS,
      max_retries: RPC_MAX_RETRIES
    }),
  account_info: ({ account }) =>
    getAccountInfo({
      account,
      timeout_ms: RPC_TIMEOUT_MS,
      max_retries: RPC_MAX_RETRIES
    })
}

const main = async () => {
  const argv = yargs(hideBin(process.argv))
    .option('apply', { type: 'boolean', default: false })
    .option('allow-mass-deletion', { type: 'boolean', default: false })
    .option('rpc-address', { type: 'string' })
    .strict()
    .parse()

  if (argv['rpc-address']) config.rpcAddress = argv['rpc-address']

  let exit_code = 0
  let counts = {
    blocks_checked_count: 0,
    blocks_marked_confirmed_count: 0,
    blocks_proven_lost_fork_count: 0,
    blocks_deleted_lost_fork_count: 0,
    blocks_unresolved_missing_from_node_count: 0,
    blocks_still_unconfirmed_count: 0,
    blocks_known_network_stall_count: 0,
    oldest_unconfirmed_block_age_seconds: 0,
    apply: argv.apply
  }
  let failure_reason = null

  try {
    const rows = await db('blocks')
      .select('hash', 'account', 'height', 'previous', 'local_timestamp')
      .where('confirmed', 0)
      .orderBy('local_timestamp', 'asc')

    const result = await recheck_unconfirmed_blocks({
      rows,
      rpc: node_rpc,
      store: create_store({ knex: db, archive_path: LOST_FORK_ARCHIVE_PATH }),
      apply: argv.apply,
      allow_mass_deletion: argv['allow-mass-deletion']
    })
    counts = result.counts
    failure_reason = result.failure_reason

    for (const fork of result.lost_forks) {
      await write_line(
        process.stdout,
        `lost_fork hash=${fork.hash} account=${fork.account} height=${fork.height} local_timestamp=${fork.local_timestamp} node_hash_at_height=${fork.node_hash}`
      )
    }
    for (const row of result.unresolved_rows) {
      await write_line(
        process.stdout,
        `unresolved_missing_from_node hash=${row.hash} account=${row.account} height=${row.height} local_timestamp=${row.local_timestamp}`
      )
    }
  } catch (error) {
    failure_reason =
      error instanceof RecheckFailure
        ? error.reason
        : `unexpected error: ${error.message}`
    await write_line(process.stderr, error.stack || error.message)
  }

  await write_line(process.stdout, format_summary_line(counts))
  if (failure_reason) {
    await write_line(process.stderr, `JOB_FAILURE_REASON: ${failure_reason}`)
    exit_code = 1
  }

  try {
    await db.destroy()
  } catch (error) {
    await write_line(process.stderr, error.stack || error.message)
  }
  process.exit(exit_code)
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `${error.stack || error.message}\nJOB_FAILURE_REASON: unexpected error: ${error.message}\n`,
      () => process.exit(1)
    )
  })
}
