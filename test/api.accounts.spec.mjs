/* global describe before after it */
import chai from 'chai'
import chaiHTTP from 'chai-http'

import { mocha_global_setup } from './global.mjs'
import server from '#api'
import knex from '#db'

process.env.NODE_ENV = 'test'
chai.use(chaiHTTP)
const expect = chai.expect

const UNCONFIRMED_ACCOUNT_WITH_ROW = `nano_1${'7'.repeat(59)}`
const UNCONFIRMED_ACCOUNT_WITHOUT_ROW = `nano_1${'8'.repeat(59)}`
const unconfirmed_hash = (digit, height) =>
  `${digit.repeat(63)}${height}`.toUpperCase()
const UNCONFIRMED_BLOCKS = [
  // two unconfirmed blocks; the lowest height is the oldest
  { account: UNCONFIRMED_ACCOUNT_WITH_ROW, height: 4, confirmed: 0, ts: 200 },
  { account: UNCONFIRMED_ACCOUNT_WITH_ROW, height: 3, confirmed: 0, ts: 100 },
  { account: UNCONFIRMED_ACCOUNT_WITH_ROW, height: 2, confirmed: 1, ts: 50 },
  { account: UNCONFIRMED_ACCOUNT_WITHOUT_ROW, height: 9, confirmed: 0, ts: 300 }
].map(({ account, height, confirmed, ts }) => ({
  hash: unconfirmed_hash(
    account === UNCONFIRMED_ACCOUNT_WITH_ROW ? 'a' : 'b',
    height
  ),
  account,
  height,
  confirmed,
  local_timestamp: ts
}))

describe('API /accounts', () => {
  before(mocha_global_setup)

  describe('GET /accounts', () => {
    it('should return 200', async () => {
      const response = await chai.request(server).get('/api/accounts')
      expect(response).to.have.status(200)
    })

    // TODO mock database and test tags, accounts, offset, limit
  })

  describe('GET /accounts/unconfirmed', () => {
    const accounts = [
      UNCONFIRMED_ACCOUNT_WITH_ROW,
      UNCONFIRMED_ACCOUNT_WITHOUT_ROW
    ]

    before(async () => {
      await knex('blocks').whereIn('account', accounts).del()
      await knex('accounts').whereIn('account', accounts).del()
      await knex('blocks').insert(UNCONFIRMED_BLOCKS)
      await knex('accounts').insert({
        account: UNCONFIRMED_ACCOUNT_WITH_ROW,
        balance: '1000'
      })
    })

    after(async () => {
      await knex('blocks').whereIn('account', accounts).del()
      await knex('accounts').whereIn('account', accounts).del()
    })

    it('lists each account with unconfirmed blocks from the blocks table', async () => {
      const response = await chai
        .request(server)
        .get(
          '/api/accounts/unconfirmed?sort_by=unconfirmed_blocks&sort_order=desc'
        )
      expect(response).to.have.status(200)
      const listed = response.body.filter((row) =>
        accounts.includes(row.account)
      )
      expect(listed).to.deep.equal([
        {
          account: UNCONFIRMED_ACCOUNT_WITH_ROW,
          unconfirmed_blocks: 2,
          oldest_unconfirmed_block_timestamp: 100,
          oldest_unconfirmed_block_hash: unconfirmed_hash('a', 3)
        },
        {
          account: UNCONFIRMED_ACCOUNT_WITHOUT_ROW,
          unconfirmed_blocks: 1,
          oldest_unconfirmed_block_timestamp: 300,
          oldest_unconfirmed_block_hash: unconfirmed_hash('b', 9)
        }
      ])
    })

    it('sorts by oldest unconfirmed block timestamp', async () => {
      const response = await chai
        .request(server)
        .get(
          '/api/accounts/unconfirmed?sort_by=oldest_unconfirmed_block_timestamp&sort_order=asc'
        )
      const listed = response.body
        .filter((row) => accounts.includes(row.account))
        .map((row) => row.account)
      expect(listed).to.deep.equal(accounts)
    })

    it('applies a balance filter through the accounts table', async () => {
      const response = await chai
        .request(server)
        .get('/api/accounts/unconfirmed?balance_min=1')
      const listed = response.body
        .filter((row) => accounts.includes(row.account))
        .map((row) => row.account)
      expect(listed).to.deep.equal([UNCONFIRMED_ACCOUNT_WITH_ROW])
    })
  })

  describe('errors', () => {
    it('should return 400 for invalid limit values', async () => {
      const invalid_limits = ['-1', '101', 'abc', '']
      for (const limit of invalid_limits) {
        const response = await chai
          .request(server)
          .get(`/api/accounts?limit=${limit}`)
        expect(response).to.have.status(400)
        expect(response.body.error).to.equal(
          'Limit must be a number between 0 and 100'
        )
      }
    })

    it('should return 400 for invalid offset values', async () => {
      const invalid_offsets = ['-1', 'abc', '']
      for (const offset of invalid_offsets) {
        const response = await chai
          .request(server)
          .get(`/api/accounts?offset=${offset}`)
        expect(response).to.have.status(400)
        expect(response.body.error).to.equal(
          'Offset must be a positive integer'
        )
      }
    })
  })
})
