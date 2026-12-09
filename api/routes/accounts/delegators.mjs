import express from 'express'

const router = express.Router()

// 1 Nano in raw, matching the delegator snapshot nano-community keeps.
const DEFAULT_MIN_BALANCE = '1000000000000000000000000000000'
const DEFAULT_LIMIT = 20000
const MAX_LIMIT = 50000

// Cursor-paged read of the delegator set: accounts at or above a balance floor,
// ordered by account, so a consumer pages without an offset that shifts under
// it. No cache; the caller wants the current table.
router.get('/', async (req, res) => {
  const { logger, db } = req.app.locals
  try {
    const { after_account = '' } = req.query
    const min_balance = String(req.query.min_balance ?? DEFAULT_MIN_BALANCE)
    const limit = parseInt(req.query.limit ?? DEFAULT_LIMIT, 10)

    if (!/^\d+$/.test(min_balance)) {
      return res
        .status(400)
        .send({ error: 'min_balance must be a non-negative integer string' })
    }
    if (isNaN(limit) || limit < 1 || limit > MAX_LIMIT) {
      return res
        .status(400)
        .send({ error: `limit must be a number between 1 and ${MAX_LIMIT}` })
    }

    const query = db('accounts')
      .select('account', 'representative', 'balance')
      .where('balance', '>=', min_balance)
      .whereNotNull('representative')
      .orderBy('account', 'asc')
      .limit(limit)

    if (after_account) {
      query.where('account', '>', after_account)
    }

    const rows = await query
    res.status(200).send(rows)
  } catch (error) {
    logger(error)
    res.status(500).send({ error: error.message })
  }
})

export default router
