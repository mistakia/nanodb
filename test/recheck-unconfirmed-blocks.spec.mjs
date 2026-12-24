/* global describe it */
import chai from 'chai'

import {
  FAILURE_REASONS,
  MAXIMUM_DELETIONS_PER_RUN,
  RecheckFailure,
  decide_lost_fork,
  recheck_unconfirmed_blocks,
  validate_blocks_info_response
} from '../scripts/recheck-unconfirmed-blocks.mjs'

const expect = chai.expect

const NOW_SECONDS = 1_800_000_000
const ACCOUNT_A = `nano_1${'a'.repeat(59)}`
const ACCOUNT_B = `nano_1${'b'.repeat(59)}`
const hash_of = (label) => label.padEnd(64, '0')

const ZERO_HASH = '0'.repeat(64)
const PARENT_HASH = hash_of('p0')

const make_row = ({
  label,
  account = ACCOUNT_A,
  height = 5,
  previous = PARENT_HASH,
  age = 60
}) => ({
  hash: hash_of(label),
  account,
  height,
  previous,
  local_timestamp: NOW_SECONDS - age
})

// Builds a fake node. states maps a row hash to 'confirmed', 'unconfirmed'
// or 'missing'. ledger maps a hash the node holds to { height, successor },
// returned confirmed; any hash in neither is not found. accounts maps
// account -> { confirmed_height, open_block }.
const make_rpc = ({
  states,
  ledger = {},
  accounts = {},
  blocks_info_override
}) => {
  const calls = { blocks_info: 0, account_info: 0, order: [] }
  return {
    calls,
    blocks_info: async ({ hashes }) => {
      calls.blocks_info += 1
      calls.order.push('blocks_info')
      if (blocks_info_override) return blocks_info_override({ hashes })
      const blocks = {}
      const blocks_not_found = []
      for (const hash of hashes) {
        if (ledger[hash]) {
          blocks[hash] = {
            confirmed: ledger[hash].confirmed || 'true',
            block_account: ledger[hash].block_account || ACCOUNT_A,
            height: String(ledger[hash].height),
            successor: ledger[hash].successor
          }
        } else if (!states[hash] || states[hash] === 'missing') {
          blocks_not_found.push(hash)
        } else {
          blocks[hash] = { confirmed: String(states[hash] === 'confirmed') }
        }
      }
      return {
        blocks: Object.keys(blocks).length ? blocks : '',
        blocks_not_found: blocks_not_found.length ? blocks_not_found : ''
      }
    },
    account_info: async ({ account }) => {
      calls.account_info += 1
      calls.order.push('account_info')
      const node_account = accounts[account]
      if (!node_account) return { error: 'Account not found' }
      return {
        confirmed_height: String(node_account.confirmed_height),
        open_block: node_account.open_block
      }
    }
  }
}

// A node that holds PARENT_HASH at parent_height with the given successor.
const parent_ledger = ({ parent_height, successor }) => ({
  [PARENT_HASH]: { height: parent_height, successor }
})

const make_store = () => {
  const store = {
    marked: [],
    deleted: [],
    mark_confirmed: async (hashes) => {
      store.marked.push(...hashes)
      return hashes.length
    },
    archive_and_delete_lost_forks: async (lost_forks) => {
      store.deleted.push(...lost_forks.map((fork) => fork.hash))
      return lost_forks.length
    }
  }
  return store
}

const run = (options) =>
  recheck_unconfirmed_blocks({
    apply: true,
    now_seconds: NOW_SECONDS,
    ...options
  })

describe('recheck-unconfirmed-blocks', () => {
  it('marks every row confirmed when the node reports all confirmed', async () => {
    const rows = [make_row({ label: 'a1' }), make_row({ label: 'a2' })]
    const states = Object.fromEntries(rows.map((r) => [r.hash, 'confirmed']))
    const store = make_store()
    const result = await run({ rows, rpc: make_rpc({ states }), store })

    expect(store.marked).to.deep.equal(rows.map((r) => r.hash))
    expect(result.counts.blocks_marked_confirmed_count).to.equal(2)
    expect(result.counts.oldest_unconfirmed_block_age_seconds).to.equal(0)
    expect(result.failure_reason).to.equal(null)
  })

  it('splits mixed confirmed, unconfirmed and missing rows', async () => {
    const confirmed = make_row({ label: 'c1' })
    const unconfirmed = make_row({ label: 'u1', age: 120 })
    const missing = make_row({ label: 'm1', account: ACCOUNT_B, height: 9 })
    const states = {
      [confirmed.hash]: 'confirmed',
      [unconfirmed.hash]: 'unconfirmed',
      [missing.hash]: 'missing'
    }
    const store = make_store()
    const result = await run({
      rows: [confirmed, unconfirmed, missing],
      rpc: make_rpc({ states }),
      store
    })

    expect(store.marked).to.deep.equal([confirmed.hash])
    expect(store.deleted).to.deep.equal([])
    expect(result.counts).to.include({
      blocks_checked_count: 3,
      blocks_marked_confirmed_count: 1,
      blocks_still_unconfirmed_count: 1,
      blocks_unresolved_missing_from_node_count: 1,
      blocks_deleted_lost_fork_count: 0,
      oldest_unconfirmed_block_age_seconds: 120
    })
  })

  it('accepts "blocks": "" with every hash in blocks_not_found', () => {
    const hashes = [hash_of('x1'), hash_of('x2')]
    const { blocks, blocks_not_found } = validate_blocks_info_response({
      response: { blocks: '', blocks_not_found: hashes },
      hashes
    })
    expect(blocks).to.deep.equal({})
    expect([...blocks_not_found]).to.deep.equal(hashes)
  })

  it('accepts "blocks_not_found": "" when every hash is found', () => {
    const hash = hash_of('y1')
    const { blocks_not_found } = validate_blocks_info_response({
      response: {
        blocks: { [hash]: { confirmed: 'true' } },
        blocks_not_found: ''
      },
      hashes: [hash]
    })
    expect(blocks_not_found.size).to.equal(0)
  })

  it('fails on a top-level error body and never classifies it as missing', async () => {
    const row = make_row({ label: 'e1' })
    const store = make_store()
    const rpc = make_rpc({
      states: {},
      blocks_info_override: () => ({ error: 'Bad hash number' })
    })
    let failure
    try {
      await run({ rows: [row], rpc, store })
    } catch (error) {
      failure = error
    }
    expect(failure).to.be.instanceOf(RecheckFailure)
    expect(failure.reason).to.equal(FAILURE_REASONS.node_response_invalid)
    expect(rpc.calls.account_info).to.equal(0)
    expect(store.marked).to.deep.equal([])
    expect(store.deleted).to.deep.equal([])
  })

  it('fails when the response omits a requested hash', () => {
    const hashes = [hash_of('o1'), hash_of('o2')]
    expect(() =>
      validate_blocks_info_response({
        response: {
          blocks: { [hashes[0]]: { confirmed: 'true' } },
          blocks_not_found: ''
        },
        hashes
      })
    )
      .to.throw(RecheckFailure)
      .with.property('reason', FAILURE_REASONS.node_response_invalid)
  })

  it('proves a height-1 row a lost fork when the open block differs', async () => {
    const fork = make_row({ label: 'o3', height: 1, previous: ZERO_HASH })
    const store = make_store()
    const rpc = make_rpc({
      states: { [fork.hash]: 'missing' },
      accounts: {
        [ACCOUNT_A]: { confirmed_height: 3, open_block: hash_of('w0') }
      }
    })
    const result = await run({ rows: [fork], rpc, store })

    expect(store.deleted).to.deep.equal([fork.hash])
    expect(result.lost_forks[0].node_hash).to.equal(hash_of('w0'))
    expect(result.failure_reason).to.equal(null)
  })

  it('leaves a height-1 row unresolved when it is the open block', () => {
    const row = make_row({ label: 'o4', height: 1, previous: ZERO_HASH })
    expect(
      decide_lost_fork({
        row,
        account_info: { confirmed_height: '3', open_block: row.hash }
      }).lost_fork
    ).to.equal(false)
  })

  it('proves a lost fork when the previous block has a different successor', async () => {
    const fork = make_row({ label: 'f1', height: 7 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [fork.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 6, successor: hash_of('w1') }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [fork], rpc, store })

    expect(store.deleted).to.deep.equal([fork.hash])
    expect(result.lost_forks[0].node_hash).to.equal(hash_of('w1'))
    expect(result.counts.blocks_deleted_lost_fork_count).to.equal(1)
    expect(result.failure_reason).to.equal(null)
  })

  it('looks up every previous hash in one blocks_info call', async () => {
    const first = make_row({ label: 'l1', height: 7 })
    const second = make_row({
      label: 'l2',
      account: ACCOUNT_B,
      height: 7,
      previous: hash_of('p9')
    })
    const rpc = make_rpc({
      states: { [first.hash]: 'missing', [second.hash]: 'missing' },
      ledger: {
        ...parent_ledger({ parent_height: 6, successor: hash_of('w1') }),
        [hash_of('p9')]: {
          height: 6,
          successor: hash_of('w2'),
          block_account: ACCOUNT_B
        }
      },
      accounts: {
        [ACCOUNT_A]: { confirmed_height: 10 },
        [ACCOUNT_B]: { confirmed_height: 10 }
      }
    })
    const result = await run({
      rows: [first, second],
      rpc,
      store: make_store()
    })

    expect(rpc.calls.blocks_info).to.equal(2)
    expect(rpc.calls.account_info).to.equal(2)
    // Cemented heights are read before successors, never after.
    expect(rpc.calls.order).to.deep.equal([
      'blocks_info',
      'account_info',
      'account_info',
      'blocks_info'
    ])
    expect(result.counts.blocks_proven_lost_fork_count).to.equal(2)
  })

  it('leaves a row unresolved when the successor is the row itself', async () => {
    const row = make_row({ label: 's1', height: 7 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 6, successor: row.hash }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [row], rpc, store })

    expect(store.deleted).to.deep.equal([])
    expect(result.unresolved_rows).to.deep.equal([row])
  })

  it('leaves a row unresolved when the previous block has no successor', async () => {
    const row = make_row({ label: 's2', height: 7 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 6, successor: ZERO_HASH }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [row], rpc, store })

    expect(store.deleted).to.deep.equal([])
    expect(result.unresolved_rows).to.deep.equal([row])
  })

  it('leaves a row unresolved when the previous block sits at the wrong height', async () => {
    const row = make_row({ label: 's3', height: 7 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 5, successor: hash_of('w3') }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [row], rpc, store })

    expect(store.deleted).to.deep.equal([])
    expect(result.unresolved_rows).to.deep.equal([row])
  })

  it('leaves a missing row unresolved when its account is cemented below its height', async () => {
    const row = make_row({ label: 'b1', height: 12 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 11, successor: hash_of('w4') }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 11 } }
    })
    const result = await run({ rows: [row], rpc, store })

    expect(store.deleted).to.deep.equal([])
    expect(result.counts.blocks_unresolved_missing_from_node_count).to.equal(1)
  })

  it('proves descendants of a fork proven earlier in the run, in height order', async () => {
    const fork = make_row({ label: 'd1', height: 7 })
    const child = make_row({ label: 'd2', height: 8, previous: fork.hash })
    const grandchild = make_row({
      label: 'd3',
      height: 9,
      previous: child.hash
    })
    const store = make_store()
    const rpc = make_rpc({
      states: {
        [fork.hash]: 'missing',
        [child.hash]: 'missing',
        [grandchild.hash]: 'missing'
      },
      ledger: parent_ledger({ parent_height: 6, successor: hash_of('w5') }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    // Rows arrive out of height order; the proof must still see the parent first.
    const result = await run({ rows: [grandchild, child, fork], rpc, store })

    expect(result.lost_forks.map((f) => f.hash)).to.deep.equal([
      fork.hash,
      child.hash,
      grandchild.hash
    ])
    expect(result.lost_forks.map((f) => f.node_hash)).to.deep.equal([
      hash_of('w5'),
      null,
      null
    ])
    expect(store.deleted).to.have.length(3)
  })

  it('leaves a height-1 row unresolved when it has a non-zero previous', () => {
    const row = make_row({ label: 'o6', height: 1 })
    expect(
      decide_lost_fork({
        row,
        account_info: { confirmed_height: '3', open_block: hash_of('w0') }
      }).lost_fork
    ).to.equal(false)
  })

  it('leaves a height-1 row unresolved when the account is not cemented', () => {
    const row = make_row({ label: 'o5', height: 1, previous: ZERO_HASH })
    expect(
      decide_lost_fork({
        row,
        account_info: { confirmed_height: '0', open_block: hash_of('w7') }
      }).lost_fork
    ).to.equal(false)
  })

  it('leaves a descendant unresolved when the account is cemented below it', async () => {
    const fork = make_row({ label: 'h2', height: 7 })
    const child = make_row({ label: 'h3', height: 8, previous: fork.hash })
    const store = make_store()
    const rpc = make_rpc({
      states: { [fork.hash]: 'missing', [child.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 6, successor: hash_of('w8') }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 7 } }
    })
    const result = await run({ rows: [fork, child], rpc, store })

    expect(store.deleted).to.deep.equal([fork.hash])
    expect(result.unresolved_rows).to.deep.equal([child])
  })

  it('leaves a row unresolved when its previous belongs to another account', async () => {
    const row = make_row({ label: 'h4', height: 7 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      ledger: {
        [PARENT_HASH]: {
          height: 6,
          successor: hash_of('w9'),
          block_account: ACCOUNT_B
        }
      },
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [row], rpc, store })

    expect(store.deleted).to.deep.equal([])
    expect(result.unresolved_rows).to.deep.equal([row])
  })

  it('leaves a row unresolved when its previous is unconfirmed on the node', async () => {
    const row = make_row({ label: 'h5', height: 7 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      ledger: {
        [PARENT_HASH]: {
          height: 6,
          successor: hash_of('wa'),
          confirmed: 'false'
        }
      },
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [row], rpc, store })

    expect(store.deleted).to.deep.equal([])
    expect(result.unresolved_rows).to.deep.equal([row])
  })

  it('fails with no writes when account_info is not an object', async () => {
    const row = make_row({ label: 'h6', height: 7 })
    const confirmed = make_row({ label: 'h7' })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing', [confirmed.hash]: 'confirmed' }
    })
    rpc.account_info = async () => 'Internal server error'
    let failure
    try {
      await run({ rows: [row, confirmed], rpc, store })
    } catch (error) {
      failure = error
    }
    expect(failure.reason).to.equal(FAILURE_REASONS.node_response_invalid)
    expect(store.marked).to.deep.equal([])
  })

  it('leaves a descendant unresolved when its parent is not proven', async () => {
    // The parent is missing too, but the node lacks the parent's previous,
    // so the parent stays unresolved and so does the child.
    const parent = make_row({ label: 'e2', height: 7, previous: hash_of('x9') })
    const child = make_row({ label: 'e3', height: 8, previous: parent.hash })
    const store = make_store()
    const rpc = make_rpc({
      states: { [parent.hash]: 'missing', [child.hash]: 'missing' },
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [parent, child], rpc, store })

    expect(store.deleted).to.deep.equal([])
    expect(result.unresolved_rows).to.deep.equal([parent, child])
  })

  it('refuses deletion over the guard but still applies confirmed marks', async () => {
    const fork_count = MAXIMUM_DELETIONS_PER_RUN + 1
    // One proven by successor, the rest as its chain of descendants.
    const forks = []
    for (let index = 0; index < fork_count; index += 1) {
      forks.push(
        make_row({
          label: `f${index}x`,
          height: index + 2,
          previous: index === 0 ? PARENT_HASH : forks[index - 1].hash
        })
      )
    }
    const confirmed = make_row({ label: 'c9' })
    const states = Object.fromEntries(forks.map((f) => [f.hash, 'missing']))
    states[confirmed.hash] = 'confirmed'
    const store = make_store()
    const rpc = make_rpc({
      states,
      ledger: parent_ledger({ parent_height: 1, successor: hash_of('n1x') }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 1000 } }
    })

    const result = await run({ rows: [...forks, confirmed], rpc, store })
    expect(store.deleted).to.deep.equal([])
    expect(store.marked).to.deep.equal([confirmed.hash])
    expect(result.counts.blocks_proven_lost_fork_count).to.equal(fork_count)
    expect(result.failure_reason).to.equal(
      FAILURE_REASONS.lost_fork_deletion_guard_tripped
    )

    const allowed_store = make_store()
    const allowed = await run({
      rows: [...forks, confirmed],
      rpc,
      store: allowed_store,
      allow_mass_deletion: true
    })
    expect(allowed_store.deleted).to.have.length(fork_count)
    expect(allowed.failure_reason).to.equal(null)
  })

  it('fails with node rpc failed and writes nothing when the RPC throws', async () => {
    const store = make_store()
    const rpc = make_rpc({
      states: {},
      blocks_info_override: () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:1')
      }
    })
    let failure
    try {
      await run({ rows: [make_row({ label: 'r1' })], rpc, store })
    } catch (error) {
      failure = error
    }
    expect(failure.reason).to.equal(FAILURE_REASONS.node_rpc_failed)
    expect(store.marked).to.deep.equal([])
  })

  it('writes nothing without apply', async () => {
    const row = make_row({ label: 'd1' })
    const store = make_store()
    const result = await run({
      rows: [row],
      rpc: make_rpc({ states: { [row.hash]: 'confirmed' } }),
      store,
      apply: false
    })
    expect(store.marked).to.deep.equal([])
    expect(result.counts.blocks_marked_confirmed_count).to.equal(1)
    expect(result.counts.apply).to.equal(false)
  })

  it('fails the age oracle for a row unconfirmed longer than 24 hours', async () => {
    const row = make_row({ label: 'g1', age: 86401 })
    const result = await run({
      rows: [row],
      rpc: make_rpc({ states: { [row.hash]: 'unconfirmed' } }),
      store: make_store()
    })
    expect(result.failure_reason).to.equal(
      FAILURE_REASONS.unconfirmed_block_too_old
    )
  })

  it('holds a known network stall out of the age oracle while the node reports it unconfirmed', async () => {
    const stalled = make_row({ label: 'k5', age: 86401 * 30 })
    const fresh = make_row({ label: 'k6', age: 120 })
    const result = await run({
      rows: [stalled, fresh],
      rpc: make_rpc({
        states: { [stalled.hash]: 'unconfirmed', [fresh.hash]: 'unconfirmed' }
      }),
      store: make_store(),
      known_network_stall_hashes: new Set([stalled.hash])
    })
    expect(result.counts).to.include({
      blocks_still_unconfirmed_count: 2,
      blocks_known_network_stall_count: 1,
      oldest_unconfirmed_block_age_seconds: 120
    })
    expect(result.failure_reason).to.equal(null)
  })

  it('still fails the age oracle for an old block outside the known stall', async () => {
    const stalled = make_row({ label: 'k7', age: 86401 * 30 })
    const other = make_row({ label: 'k8', age: 86401 })
    const result = await run({
      rows: [stalled, other],
      rpc: make_rpc({
        states: { [stalled.hash]: 'unconfirmed', [other.hash]: 'unconfirmed' }
      }),
      store: make_store(),
      known_network_stall_hashes: new Set([stalled.hash])
    })
    expect(result.failure_reason).to.equal(
      FAILURE_REASONS.unconfirmed_block_too_old
    )
  })

  it('judges a known stall hash like any row once the node no longer holds it', async () => {
    const stalled = make_row({ label: 'k9', age: 86401 })
    const result = await run({
      rows: [stalled],
      rpc: make_rpc({ states: { [stalled.hash]: 'missing' } }),
      store: make_store(),
      known_network_stall_hashes: new Set([stalled.hash])
    })
    expect(result.counts.blocks_known_network_stall_count).to.equal(0)
    expect(result.counts.blocks_unresolved_missing_from_node_count).to.equal(1)
    expect(result.failure_reason).to.equal(
      FAILURE_REASONS.unconfirmed_block_too_old
    )
  })

  it('stops at the deadline and writes what it classified', async () => {
    const row = make_row({ label: 'h1' })
    const store = make_store()
    const result = await run({
      rows: [row],
      rpc: make_rpc({ states: { [row.hash]: 'confirmed' } }),
      store,
      deadline_ms: 0,
      clock_ms: () => 1
    })
    expect(result.failure_reason).to.equal(
      FAILURE_REASONS.run_deadline_exceeded
    )
    expect(result.counts.blocks_checked_count).to.equal(0)
  })

  it('checks the deadline between fork proofs', async () => {
    const confirmed = make_row({ label: 'k1' })
    const missing = make_row({ label: 'k2', height: 7 })
    const store = make_store()
    let now = 0
    const rpc = make_rpc({
      states: { [confirmed.hash]: 'confirmed', [missing.hash]: 'missing' },
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const blocks_info = rpc.blocks_info
    rpc.blocks_info = async (args) => {
      const response = await blocks_info(args)
      now = 2
      return response
    }
    const result = await run({
      rows: [confirmed, missing],
      rpc,
      store,
      deadline_ms: 1,
      clock_ms: () => now
    })
    expect(rpc.calls.account_info).to.equal(0)
    expect(store.marked).to.deep.equal([confirmed.hash])
    expect(result.failure_reason).to.equal(
      FAILURE_REASONS.run_deadline_exceeded
    )
  })

  it('leaves a row unresolved when the node errors on its account', async () => {
    const row = make_row({ label: 'q1', height: 4 })
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 3, successor: hash_of('w6') })
    })
    const store = make_store()
    const result = await run({ rows: [row], rpc, store })
    expect(store.deleted).to.deep.equal([])
    expect(result.unresolved_rows).to.deep.equal([row])
    expect(result.failure_reason).to.equal(null)
  })

  it('leaves a row with no height unresolved without asking the node', async () => {
    const row = { ...make_row({ label: 'n1' }), height: null }
    const rpc = make_rpc({ states: { [row.hash]: 'missing' } })
    const result = await run({ rows: [row], rpc, store: make_store() })
    expect(rpc.calls.account_info).to.equal(0)
    expect(result.counts.blocks_unresolved_missing_from_node_count).to.equal(1)
  })

  it('reports what it wrote when a later write fails', async () => {
    const confirmed = make_row({ label: 'w2' })
    const fork = make_row({ label: 'w3', height: 7 })
    const store = make_store()
    store.archive_and_delete_lost_forks = async () => {
      throw new Error('EACCES: archive')
    }
    const rpc = make_rpc({
      states: { [confirmed.hash]: 'confirmed', [fork.hash]: 'missing' },
      ledger: parent_ledger({ parent_height: 6, successor: hash_of('v1') }),
      accounts: { [ACCOUNT_A]: { confirmed_height: 10 } }
    })
    const result = await run({ rows: [confirmed, fork], rpc, store })
    expect(result.counts.blocks_marked_confirmed_count).to.equal(1)
    expect(result.counts.blocks_deleted_lost_fork_count).to.equal(0)
    expect(result.failure_reason).to.equal(
      `${FAILURE_REASONS.write_failed}: EACCES: archive`
    )
  })
})
