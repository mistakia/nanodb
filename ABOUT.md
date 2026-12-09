---
title: nanodb Repository Graph Entry
type: text
description: >-
  Graph entry for nanodb, which provides nano cryptocurrency ledger data in SQL, Parquet, CSV
  formats plus IPFS/IPLD exploration; maps to sibling nano repos and the nano-cryptocurrency task
  umbrella.
base_uri: user:repository/active/nanodb/ABOUT.md
created_at: '2026-05-13T18:07:35.063Z'
entity_id: 80dd8071-6afb-4158-beff-253ba17dfcba
observations:
  - >-
    [incident] 2026-09-29 The nanodb API was dark from 2026-06-25 until fixed: a 2026-06-09 host git
    pull brought the jose dependency without yarn install, so server.mjs failed at ESM link time on
    the next restart while PM2 still showed nanodb-api online with no listener on 8084. Deploy only
    via yarn deploy, which runs yarn install; the public-route probe is
    scheduled-command/monitoring/check-nanodb-api.md.
  - >-
    [incident] 2026-09-29 Blocks carried no election_info from 2026-07-30 (and 2026-06-16 to
    2026-07-12), zeroing /api/blocks/confirmed/summary: pre-V28.2 Nano built each confirmation message
    once from the first subscribed session's options, and base-api's confirmation-subscriber omitted
    include_election_info, so nanodb lost it whenever that session sat ahead in the node's list.
    Fixed in base 554aa4a05; election data before the fix is unrecoverable. Since V28.2 the node
    builds each confirmation message per-session from that session's own options, so the
    first-subscriber coupling no longer exists; confirmation-subscriber.mjs keeps include_election_info
    true for its own messages.
  - >-
    [gotcha] 2026-09-29 Restarting base-api did not restore election_info: the node kept 13
    half-open websocket sessions from old base-api connections (account-filtered, so never written
    to and never reaped), and their old options still built the shared message. Closing them with
    sudo ss -K on base-worker-peer fixed it; any future subscriber that omits include_election_info
    reintroduces the fault.
  - >-
    [finding] 2026-09-29 Intermittent 20s proxy timeouts on /api/nanodb/* are pfSense dropping SYNs,
    not nanodb: the WAN rule 'NAT nanodb API' sets max-src-states 10 for the VPS source, and the
    nano-community proxy opens a fresh connection per request, so bursts exceed the cap (pf
    src-limit counter 11687). Routes answer in under 30ms on the host; port 7076 from the same VPS
    is clean.
  - >-
    [fixed] 2026-09-29 Raised max-src-states on the pfSense WAN rule 'NAT nanodb API' (tracker
    1625757338) from 10 to 200; 30 of 30 VPS connects to 8080 then completed in about 0.1s.
  - >-
    [declassification] Released to public (required = ∅) via base entity visibility set: Operator
    approved 2026-10-06: clean context-file tranche (classifier clean + recheck confirm), public
    tier.
  - >-
    [incident] 2026-11-07 17:15-17:36 the /api/nanodb/blocks/unconfirmed/summary route 500d then
    hung (probed by check-nanodb-api #150334) while nanodb-api on database host logged
    KnexTimeoutError pool-full from the /stats live-only path (stats.mjs:184, sql undefined); route
    recovered on its own by 17:36 and the signal resolved; the other 8 routes stayed up. Latent:
    Postgres pool exhaustion in nanodb-api may recur under a stats computation.
owner_identity_uri: user:identity/trashman.md
public_read: true
relations:
  - follows [[user:guideline/directory-markdown-standards.md]]
tags:
  - user:tag/nanodb-project.md
  - user:tag/nano-cryptocurrency.md
updated_at: '2026-11-07T19:38:07.242Z'
visibility_analyzed_at: '2026-10-07T01:22:59.169Z'
---

## Purpose

Nano cryptocurrency ledger data in multiple formats (SQL, Parquet, CSV) with IPFS/IPLD exploration. Provides import pipelines from the nano node's lmdb store, multi-format exporters, and a REST API for querying ledger state.

For public overview, see [[README.md]]. For agent-facing build, layout, and conventions, see [[CLAUDE.md]].

## Context

Part of the nano cryptocurrency ecosystem maintained here. Consumes lmdb dumps from the upstream nano node and produces SQL / Parquet / Neo4j artifacts for analysis. Implements the Nano IPFS-Log spec for distributed ledger exploration.

## Notable Context

**Tags**:

- [[user:tag/nanodb-project.md]] — entities for this project
- [[user:tag/nano-cryptocurrency.md]] — broader nano domain

**Task directory**: [[user:task/nano-cryptocurrency/]] — umbrella tasks; nanodb items typically live under this directory.

**Sibling repositories**:

- [[user:repository/active/nano-node-light/ABOUT.md]] — lightweight nano protocol implementation
- [[user:repository/active/nano-community/ABOUT.md]] — community site / monitoring
- [[user:repository/active/ed25519-blake2b/ABOUT.md]] — crypto bindings

**Governing guidelines**:

- [[user:guideline/directory-markdown-standards.md]] — structure for this file

## Scope

**Belongs in this repo**: ledger importers, exporters (SQL / Parquet / Neo4j), REST API, schema migrations, Python data pipelines, IPFS-Log spec implementation.

**Belongs elsewhere**:

- Protocol implementation → `nano-node-light/`
- Crypto primitives → `ed25519-blake2b/`
- Community site → `nano-community/`
- Open work → `task/nano-cryptocurrency/`
