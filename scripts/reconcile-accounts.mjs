import debug from 'debug'
import yargs from 'yargs'
import { hideBin } from 'yargs/helpers'

import constants from '#constants'
import { getAccountInfo, getLedger, isMain } from '#common'
import db from '#db'
import {
  build_account_row,
  upsert_account_rows
} from './lib/upsert-accounts.mjs'

const logger = debug('reconcile-accounts')
debug.enable('reconcile-accounts')

// 1 Nano in raw, the delegator floor the nano-community import reads.
const DEFAULT_MIN_BALANCE = '1000000000000000000000000000000'
const LEDGER_PAGE_SIZE = 5000
const LEDGER_TIMEOUT_MS = 120000

const normalize_balance = (value) =>
  value === null || value === undefined ? null : BigInt(value).toString()

// Compares one nanodb account row against the node's value for the same
// account. Returns the fields that differ.
export const compare_account = ({ nanodb_row, node_info }) => {
  const balance_changed =
    normalize_balance(nanodb_row.balance) !==
    normalize_balance(node_info.balance)
  const representative_changed =
    (nanodb_row.representative ?? null) !== (node_info.representative ?? null)
  const frontier_changed =
    (nanodb_row.frontier ?? null) !== (node_info.frontier ?? null)

  return {
    balance_changed,
    representative_changed,
    frontier_changed,
    changed: balance_changed || representative_changed || frontier_changed
  }
}

const load_nanodb_candidates = async ({ min_balance }) => {
  const rows = await db('accounts')
    .select('account', 'representative', 'balance', 'frontier')
    .where('balance', '>=', min_balance)
  return new Map(rows.map((row) => [row.account, row]))
}

const walk_node_accounts = async ({ min_balance }) => {
  const accounts = new Map()
  let cursor = constants.BURN_ACCOUNT
  let pages = 0

  while (true) {
    const response = await getLedger({
      account: cursor,
      count: LEDGER_PAGE_SIZE,
      threshold: min_balance,
      representative: true,
      weight: false,
      pending: false,
      timeout_ms: LEDGER_TIMEOUT_MS,
      max_retries: 1
    })
    if (response.error) {
      throw new Error(`ledger rpc error: ${response.error}`)
    }
    pages += 1

    const page = response.accounts || {}
    const addresses = Object.keys(page)
    for (const address of addresses) {
      accounts.set(address, page[address])
    }
    logger(
      `ledger page ${pages}: ${addresses.length} accounts, total ${accounts.size}`
    )

    if (addresses.length < LEDGER_PAGE_SIZE) break
    cursor = addresses[addresses.length - 1]
  }

  return { accounts, pages }
}

const reconcile = async ({ min_balance, apply }) => {
  const candidates = await load_nanodb_candidates({ min_balance })
  logger(`nanodb candidates (balance >= ${min_balance}): ${candidates.size}`)

  const { accounts: node_accounts, pages } = await walk_node_accounts({
    min_balance
  })
  logger(`node walk: pages=${pages} accounts=${node_accounts.size}`)

  const rows_to_write = []
  const counts = {
    nanodb_candidates: candidates.size,
    node_accounts: node_accounts.size,
    node_only: 0,
    nanodb_only: 0,
    balance_mismatches: 0,
    representative_mismatches: 0,
    frontier_mismatches: 0,
    non_conflicting_writes: 0,
    conflicting_writes: 0
  }

  for (const [account, node_info] of node_accounts) {
    const nanodb_row = candidates.get(account)
    if (!nanodb_row) {
      counts.node_only += 1
      rows_to_write.push(build_account_row(account, node_info))
      continue
    }

    const comparison = compare_account({ nanodb_row, node_info })
    if (comparison.balance_changed) counts.balance_mismatches += 1
    if (comparison.representative_changed) {
      counts.representative_mismatches += 1
    }
    if (comparison.frontier_changed) counts.frontier_mismatches += 1
    if (comparison.changed) {
      rows_to_write.push(build_account_row(account, node_info))
    }
  }

  // nanodb rows at or above the floor that the node walk did not return: the
  // account has fallen below the floor, or the row is stale. Re-read each.
  for (const account of candidates.keys()) {
    if (node_accounts.has(account)) continue
    counts.nanodb_only += 1

    const account_info = await getAccountInfo({ account })
    if (account_info.error) {
      logger(`account_info error for ${account}: ${account_info.error}`)
      continue
    }
    rows_to_write.push(build_account_row(account, account_info))
  }

  counts.rows_to_write = rows_to_write.length

  if (apply) {
    await upsert_account_rows(rows_to_write)
    counts.written = rows_to_write.length
  }

  return counts
}

export const count_mismatches = (counts) =>
  counts.node_only +
  counts.nanodb_only +
  counts.balance_mismatches +
  counts.representative_mismatches +
  counts.frontier_mismatches

const main = async () => {
  const argv = yargs(hideBin(process.argv)).argv
  const apply = Boolean(argv.apply)
  const check = Boolean(argv.check)

  if (apply === check) {
    throw new Error('pass exactly one of --apply or --check')
  }

  const min_balance = String(
    argv['min-balance'] ?? argv.min_balance ?? DEFAULT_MIN_BALANCE
  )
  if (!/^\d+$/.test(min_balance)) {
    throw new Error('min-balance must be a non-negative integer string')
  }

  const counts = await reconcile({ min_balance, apply })
  console.log(
    `${apply ? 'reconcile applied' : 'reconcile check'}: ${JSON.stringify(
      counts
    )}`
  )

  // The node walk and the nanodb read are minutes apart on a live ledger, so
  // accounts that transact in between always show as a handful of mismatches.
  // Parity means the count stays at that level; --tolerance sets how many to
  // accept (default 0, strict).
  if (check) {
    const tolerance = Number(argv.tolerance ?? 0)
    if (!Number.isInteger(tolerance) || tolerance < 0) {
      throw new Error('tolerance must be a non-negative integer')
    }
    const mismatched = count_mismatches(counts)
    console.log(
      `reconcile check: ${mismatched} mismatches, tolerance ${tolerance}`
    )
    if (mismatched > tolerance) process.exitCode = 1
  }
}

if (isMain(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    // Knex keeps the event loop alive through its pool, so a run that finishes
    // its work would otherwise hang open holding a database connection.
    await db.destroy()
  }
}
