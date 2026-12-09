/* global describe before after it */
import chai from 'chai'
import chaiHTTP from 'chai-http'

import { mocha_global_setup } from './global.mjs'
import server from '#api'
import knex from '#db'

process.env.NODE_ENV = 'test'
chai.use(chaiHTTP)
const expect = chai.expect

const REPRESENTATIVE = `nano_1${'3'.repeat(59)}`
const BELOW_FLOOR = `nano_1${'4'.repeat(59)}`
const AT_FLOOR = `nano_1${'5'.repeat(59)}`
const ABOVE_FLOOR = `nano_1${'6'.repeat(59)}`
const FLOOR = '1000000000000000000000000000000'

describe('API /accounts/delegators', () => {
  before(async () => {
    await mocha_global_setup()
    await knex('accounts')
      .whereIn('account', [BELOW_FLOOR, AT_FLOOR, ABOVE_FLOOR])
      .del()
    await knex('accounts').insert([
      { account: BELOW_FLOOR, representative: REPRESENTATIVE, balance: '999' },
      { account: AT_FLOOR, representative: REPRESENTATIVE, balance: FLOOR },
      // Numerically above the 1 Nano (10^30 raw) floor.
      {
        account: ABOVE_FLOOR,
        representative: REPRESENTATIVE,
        balance: '2000000000000000000000000000000'
      }
    ])
  })

  after(async () => {
    await knex('accounts')
      .whereIn('account', [BELOW_FLOOR, AT_FLOOR, ABOVE_FLOOR])
      .del()
  })

  it('returns accounts at or above the floor, ordered and cursor-paged', async () => {
    const first = await chai
      .request(server)
      .get('/api/accounts/delegators?limit=1')
    expect(first).to.have.status(200)
    expect(first.body).to.have.length(1)
    expect(first.body[0].account).to.equal(AT_FLOOR)

    const second = await chai
      .request(server)
      .get(`/api/accounts/delegators?limit=1&after_account=${AT_FLOOR}`)
    expect(second.body).to.have.length(1)
    expect(second.body[0].account).to.equal(ABOVE_FLOOR)
  })

  it('rejects a limit outside the allowed range', async () => {
    for (const limit of ['0', '50001', 'abc']) {
      const response = await chai
        .request(server)
        .get(`/api/accounts/delegators?limit=${limit}`)
      expect(response).to.have.status(400)
    }
  })
})
