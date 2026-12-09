/* global describe it */
import chai from 'chai'

import {
  compare_account,
  count_mismatches
} from '../scripts/reconcile-accounts.mjs'

const expect = chai.expect

const base_row = {
  account: 'nano_1111111111111111111111111111111111111111111111111111hifc8npp',
  balance: '1000',
  representative:
    'nano_3omug9sbu18hq7s64nktje1xprs14rknehsnbnuf9kqu677fqdqme4cwn9kr',
  frontier: 'AA'.repeat(32)
}

describe('reconcile-accounts compare_account', () => {
  it('reports no change for an identical row', () => {
    const result = compare_account({
      nanodb_row: base_row,
      node_info: { ...base_row }
    })
    expect(result).to.deep.equal({
      balance_changed: false,
      representative_changed: false,
      frontier_changed: false,
      changed: false
    })
  })

  it('detects a balance change', () => {
    const result = compare_account({
      nanodb_row: base_row,
      node_info: { ...base_row, balance: '2000' }
    })
    expect(result.balance_changed).to.equal(true)
    expect(result.changed).to.equal(true)
  })

  it('detects a representative change', () => {
    const result = compare_account({
      nanodb_row: base_row,
      node_info: {
        ...base_row,
        representative:
          'nano_3jwrszth46rk1mu7rmb4rhm54us8yg1gw3ipodftqtikf5yqdyr7471nsg1k'
      }
    })
    expect(result.representative_changed).to.equal(true)
    expect(result.changed).to.equal(true)
  })

  it('detects a frontier change', () => {
    const result = compare_account({
      nanodb_row: base_row,
      node_info: { ...base_row, frontier: 'BB'.repeat(32) }
    })
    expect(result.frontier_changed).to.equal(true)
    expect(result.changed).to.equal(true)
  })
})

describe('reconcile-accounts count_mismatches', () => {
  it('sums membership and field mismatches, ignoring write counts', () => {
    expect(
      count_mismatches({
        node_only: 1,
        nanodb_only: 2,
        balance_mismatches: 3,
        representative_mismatches: 4,
        frontier_mismatches: 5,
        rows_to_write: 99
      })
    ).to.equal(15)
  })
})
