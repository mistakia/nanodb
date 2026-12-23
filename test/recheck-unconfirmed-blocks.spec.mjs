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

const make_row = ({ label, account = ACCOUNT_A, height = 5, age = 60 }) => ({
  hash: hash_of(label),
  account,
  height,
  local_timestamp: NOW_SECONDS - age
})

// Builds a fake node from per-hash states: 'confirmed', 'unconfirmed' or
// 'missing'. accounts maps account -> { confirmed_height, hash_by_height }.
const make_rpc = ({ states, accounts = {}, blocks_info_override }) => {
  const calls = { blocks_info: 0, account_info: 0, account_history: 0 }
  return {
    calls,
    blocks_info: async ({ hashes }) => {
      calls.blocks_info += 1
      if (blocks_info_override) return blocks_info_override({ hashes })
      const blocks = {}
      const blocks_not_found = []
      for (const hash of hashes) {
        if (states[hash] === 'missing') blocks_not_found.push(hash)
        else blocks[hash] = { confirmed: String(states[hash] === 'confirmed') }
      }
      return {
        blocks: Object.keys(blocks).length ? blocks : '',
        blocks_not_found: blocks_not_found.length ? blocks_not_found : ''
      }
    },
    account_info: async ({ account }) => {
      calls.account_info += 1
      const node_account = accounts[account]
      if (!node_account) return { error: 'Account not found' }
      return { confirmed_height: String(node_account.confirmed_height) }
    },
    account_history: async ({ account, offset }) => {
      calls.account_history += 1
      const height = offset + 1
      const hash = accounts[account].hash_by_height[height]
      if (!hash) return { account, history: '' }
      return { account, history: [{ height: String(height), hash }] }
    }
  }
}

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

  it('deletes a missing row whose height holds a different cemented hash', async () => {
    const fork = make_row({ label: 'f1', height: 7 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [fork.hash]: 'missing' },
      accounts: {
        [ACCOUNT_A]: {
          confirmed_height: 10,
          hash_by_height: { 7: hash_of('w1') }
        }
      }
    })
    const result = await run({ rows: [fork], rpc, store })

    expect(store.deleted).to.deep.equal([fork.hash])
    expect(result.lost_forks[0].node_hash).to.equal(hash_of('w1'))
    expect(result.counts.blocks_deleted_lost_fork_count).to.equal(1)
    expect(result.failure_reason).to.equal(null)
  })

  it('leaves a missing row unresolved when its account is behind its height', async () => {
    const row = make_row({ label: 'b1', height: 12 })
    const store = make_store()
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      accounts: { [ACCOUNT_A]: { confirmed_height: 11, hash_by_height: {} } }
    })
    const result = await run({ rows: [row], rpc, store })

    expect(rpc.calls.account_history).to.equal(0)
    expect(store.deleted).to.deep.equal([])
    expect(result.counts.blocks_unresolved_missing_from_node_count).to.equal(1)
  })

  it('refuses a fork proof when the node returns the same hash or the wrong height', () => {
    const row = make_row({ label: 's1', height: 3 })
    const account_info = { confirmed_height: '5' }
    expect(
      decide_lost_fork({
        row,
        account_info,
        account_history: { history: [{ height: '3', hash: row.hash }] }
      }).lost_fork
    ).to.equal(false)
    expect(
      decide_lost_fork({
        row,
        account_info,
        account_history: { history: [{ height: '4', hash: hash_of('z1') }] }
      }).lost_fork
    ).to.equal(false)
  })

  it('refuses deletion over the guard but still applies confirmed marks', async () => {
    const fork_count = MAXIMUM_DELETIONS_PER_RUN + 1
    const forks = Array.from({ length: fork_count }, (_, index) =>
      make_row({ label: `f${index}x`, height: index + 1 })
    )
    const confirmed = make_row({ label: 'c9' })
    const hash_by_height = Object.fromEntries(
      forks.map((fork) => [fork.height, hash_of(`n${fork.height}x`)])
    )
    const states = Object.fromEntries(forks.map((f) => [f.hash, 'missing']))
    states[confirmed.hash] = 'confirmed'
    const store = make_store()
    const rpc = make_rpc({
      states,
      accounts: { [ACCOUNT_A]: { confirmed_height: 1000, hash_by_height } }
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
      accounts: { [ACCOUNT_A]: { confirmed_height: 10, hash_by_height: {} } }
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

  it('leaves a row unresolved when the node errors on its account history', async () => {
    const row = make_row({ label: 'q1', height: 4 })
    const rpc = make_rpc({
      states: { [row.hash]: 'missing' },
      accounts: { [ACCOUNT_A]: { confirmed_height: 9, hash_by_height: {} } }
    })
    rpc.account_history = async () => ({ error: 'Internal server error' })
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
      accounts: {
        [ACCOUNT_A]: {
          confirmed_height: 10,
          hash_by_height: { 7: hash_of('v1') }
        }
      }
    })
    const result = await run({ rows: [confirmed, fork], rpc, store })
    expect(result.counts.blocks_marked_confirmed_count).to.equal(1)
    expect(result.counts.blocks_deleted_lost_fork_count).to.equal(0)
    expect(result.failure_reason).to.equal(
      `${FAILURE_REASONS.write_failed}: EACCES: archive`
    )
  })
})
