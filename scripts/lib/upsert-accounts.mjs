import nanocurrency from 'nanocurrency'

import db from '#db'

// Columns the node's `ledger` and `account_info` calls carry. Weight, pending
// and confirmation height are deliberately omitted: neither response carries
// them in the shape this writes, so an update must not null them.
const ACCOUNT_ROW_COLUMNS = [
  'account',
  'key',
  'frontier',
  'open_block',
  'representative_block',
  'balance',
  'modified_timestamp',
  'block_count',
  'representative'
]

const UPSERT_CHUNK_SIZE = 500

export const build_account_row = (account, info) => ({
  account,
  key: nanocurrency.derivePublicKey(account),
  frontier: info.frontier ?? null,
  open_block: info.open_block ?? null,
  representative_block: info.representative_block ?? null,
  balance: info.balance ?? null,
  modified_timestamp:
    info.modified_timestamp === null || info.modified_timestamp === undefined
      ? null
      : Number(info.modified_timestamp),
  block_count:
    info.block_count === null || info.block_count === undefined
      ? null
      : Number(info.block_count),
  representative: info.representative ?? null
})

// Upserts rows only when they are at least as new as the stored row, so a
// websocket write that lands while a walk is running is never downgraded.
export const upsert_account_rows = async (rows) => {
  for (let i = 0; i < rows.length; i += UPSERT_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + UPSERT_CHUNK_SIZE)
    const placeholders = chunk
      .map(() => `(${ACCOUNT_ROW_COLUMNS.map(() => '?').join(',')})`)
      .join(',')
    const values = chunk.flatMap((row) =>
      ACCOUNT_ROW_COLUMNS.map((col) => row[col])
    )

    await db.raw(
      `INSERT INTO accounts (${ACCOUNT_ROW_COLUMNS.join(', ')})
       VALUES ${placeholders}
       ON CONFLICT (account) DO UPDATE SET
         key = EXCLUDED.key,
         frontier = EXCLUDED.frontier,
         open_block = EXCLUDED.open_block,
         representative_block = EXCLUDED.representative_block,
         balance = EXCLUDED.balance,
         modified_timestamp = EXCLUDED.modified_timestamp,
         block_count = EXCLUDED.block_count,
         representative = EXCLUDED.representative
       WHERE EXCLUDED.modified_timestamp >= accounts.modified_timestamp
          OR accounts.modified_timestamp IS NULL`,
      values
    )
  }
}

export const save_account_infos = async (account_infos) => {
  const rows = Object.keys(account_infos).map((account) =>
    build_account_row(account, account_infos[account])
  )
  await upsert_account_rows(rows)
}
