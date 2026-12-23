import express from 'express'

const router = express.Router()

router.get('/summary', async (req, res) => {
  const { logger, cache, db } = req.app.locals
  try {
    const cache_key = '/api/accounts/unconfirmed/summary'

    const cached_data = await cache.get(cache_key)

    if (cached_data) {
      return res.status(200).send(cached_data)
    }

    // number of accounts with unconfirmed blocks
    const results = await db('blocks')
      .countDistinct('account as unconfirmed_accounts_count')
      .where('confirmed', '=', 0)

    const unconfirmed_accounts_count = Number(
      results[0].unconfirmed_accounts_count
    )

    cache.set(cache_key, { unconfirmed_accounts_count }, 60 * 1)
    res.status(200).send({
      unconfirmed_accounts_count
    })
  } catch (error) {
    logger(error)
    res.status(500).send({ error: error.toString() })
  }
})

// return a list of accounts with unconfirmed blocks
router.get('/?', async (req, res) => {
  const { logger, cache, db } = req.app.locals
  try {
    const limit = Math.min(Number(req.query.limit || 100), 100)
    const offset = Number(req.query.offset) || 0
    const balance_min = Number(req.query.balance_min) || null
    const balance_max = Number(req.query.balance_max) || null

    // validate balance_min
    const max_raw_balance = 133248297000000000000000000000000000000
    if (balance_min != null) {
      if (
        balance_min > max_raw_balance ||
        balance_min < 0 ||
        !Number.isInteger(balance_min)
      ) {
        return res.status(400).send({
          error:
            'balance_min must be a positive integer and cannot exceed maximum raw amount'
        })
      }
    }

    // validate balance_max
    if (balance_max != null) {
      if (
        balance_max > max_raw_balance ||
        balance_max < 0 ||
        !Number.isInteger(balance_max)
      ) {
        return res.status(400).send({
          error:
            'balance_max must be a positive integer and cannot exceed maximum raw amount'
        })
      }
    }

    const sort_by = req.query.sort_by || 'unconfirmed_blocks'
    const sort_order = req.query.sort_order || 'desc'

    // Validate sort_by parameter
    const valid_sort_options = [
      'unconfirmed_blocks',
      'oldest_unconfirmed_block_timestamp'
    ]
    if (!valid_sort_options.includes(sort_by)) {
      return res.status(400).send({ error: 'Invalid sort_by parameter' })
    }

    // Validate sort_order parameter
    const valid_sort_orders = ['asc', 'desc']
    if (!valid_sort_orders.includes(sort_order)) {
      return res.status(400).send({ error: 'Invalid sort_order parameter' })
    }

    const cache_key = `/api/accounts/unconfirmed?limit=${limit}&offset=${offset}&balance_min=${balance_min}&balance_max=${balance_max}&sort_by=${sort_by}&sort_order=${sort_order}`

    const cached_data = await cache.get(cache_key)
    if (cached_data) {
      return res.status(200).send(cached_data)
    }

    // Derived from blocks WHERE confirmed = 0, the same set the summary
    // routes count, so the list agrees with them by construction. One row per
    // account: its unconfirmed block count and its lowest-height unconfirmed
    // block (hash breaks a tie when both sides of a fork are stored).
    const unconfirmed = db('blocks')
      .distinctOn('account')
      .select(
        'account',
        db.raw(
          'count(*) over (partition by account)::integer as unconfirmed_blocks'
        ),
        'local_timestamp as oldest_unconfirmed_block_timestamp',
        'hash as oldest_unconfirmed_block_hash'
      )
      .where('confirmed', 0)
      .orderBy([
        { column: 'account' },
        { column: 'height' },
        { column: 'hash' }
      ])

    const query = db
      .from(unconfirmed.as('unconfirmed'))
      .select('unconfirmed.*')
      .orderBy(sort_by, sort_order)
      .orderBy('unconfirmed.account', 'asc')
      .limit(limit)
      .offset(offset)

    // The balance filters read the account's balance from the accounts table,
    // so an account with no accounts row is listed only when neither filter
    // is set.
    if (balance_min || balance_max) {
      query.join('accounts', 'accounts.account', 'unconfirmed.account')
    }
    if (balance_min) {
      query.andWhere('accounts.balance', '>=', balance_min)
    }
    if (balance_max) {
      query.andWhere('accounts.balance', '<=', balance_max)
    }

    const rows = await query

    cache.set(cache_key, rows, 60 * 5)
    res.status(200).send(rows)
  } catch (error) {
    logger(error)
    res.status(500).send({ error: error.toString() })
  }
})

export default router
