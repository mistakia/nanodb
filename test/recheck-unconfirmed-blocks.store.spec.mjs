/* global describe before after it */
import chai from 'chai'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'

import knex from '#db'
import { mocha_global_setup } from './global.mjs'
import { create_store } from '../scripts/recheck-unconfirmed-blocks.mjs'

const expect = chai.expect

describe('recheck-unconfirmed-blocks database store', () => {
  const STORE_ACCOUNT = `nano_1${'9'.repeat(59)}`
  const store_hash = (label) => label.padEnd(64, 'C').toUpperCase()
  let archive_path

  before(async () => {
    await mocha_global_setup()
    archive_path = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), 'lost-fork-archive-')),
      'lost-fork-blocks.jsonl'
    )
    await knex('blocks').where('account', STORE_ACCOUNT).del()
    await knex('blocks').insert([
      {
        hash: store_hash('S1'),
        account: STORE_ACCOUNT,
        height: 1,
        confirmed: 0
      },
      {
        hash: store_hash('S2'),
        account: STORE_ACCOUNT,
        height: 2,
        confirmed: 0
      },
      {
        hash: store_hash('S3'),
        account: STORE_ACCOUNT,
        height: 3,
        confirmed: 1
      },
      {
        hash: store_hash('S4'),
        account: STORE_ACCOUNT,
        height: 4,
        confirmed: 0
      }
    ])
  })

  after(async () => {
    await knex('blocks').where('account', STORE_ACCOUNT).del()
    await fs.rm(path.dirname(archive_path), { recursive: true, force: true })
  })

  it('marks only unconfirmed rows confirmed', async () => {
    const store = create_store({ knex, archive_path })
    const count = await store.mark_confirmed([
      store_hash('S1'),
      store_hash('S3')
    ])
    expect(count).to.equal(1)
    const row = await knex('blocks').where('hash', store_hash('S1')).first()
    expect(row.confirmed).to.equal(1)
  })

  it('archives each unconfirmed fork row before deleting it, and skips confirmed rows', async () => {
    const store = create_store({ knex, archive_path })
    const count = await store.archive_and_delete_lost_forks([
      { hash: store_hash('S2'), node_hash: store_hash('N2') },
      { hash: store_hash('S3'), node_hash: store_hash('N3') }
    ])
    expect(count).to.equal(1)

    const archived = (await fs.readFile(archive_path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(archived).to.have.length(1)
    expect(archived[0].block.hash).to.equal(store_hash('S2'))
    expect(archived[0].block.height).to.equal(2)
    expect(archived[0].node_hash_at_height).to.equal(store_hash('N2'))

    const remaining = await knex('blocks')
      .where('account', STORE_ACCOUNT)
      .orderBy('height')
      .pluck('hash')
    expect(remaining).to.deep.equal([
      store_hash('S1'),
      store_hash('S3'),
      store_hash('S4')
    ])
  })

  it('deletes nothing when the archive append fails', async () => {
    const store = create_store({
      knex,
      archive_path: path.join(archive_path, 'not-a-directory', 'x.jsonl')
    })
    let failure
    try {
      await store.archive_and_delete_lost_forks([
        { hash: store_hash('S4'), node_hash: store_hash('N4') }
      ])
    } catch (error) {
      failure = error
    }
    expect(failure).to.be.instanceOf(Error)
    const row = await knex('blocks').where('hash', store_hash('S4')).first()
    expect(row).to.not.equal(undefined)
  })
})
