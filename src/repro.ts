import { getPayload } from 'payload'

import { buildReproConfig } from '../payload.config.js'

const ROW_COUNT = 8
const TRIALS = 5

// Connects to the single-node replica set in docker-compose.yml. A unique db
// name per run keeps invocations isolated; nothing persists across runs unless
// you `docker compose down -v`.
const MONGO_URL = `mongodb://localhost:27117/payload_repro_${Date.now()}?replicaSet=rs0`

type TrialResult =
  | { trial: number; ok: true }
  | { trial: number; ok: false; error: string }

async function main() {
  console.log(`\n=== plugin-multi-tenant relationship validation race repro ===`)
  console.log(`Rows per holder: ${ROW_COUNT}`)
  console.log(`Trials: ${TRIALS}\n`)

  console.log(`Connecting to ${MONGO_URL}`)
  console.log('Initializing Payload...')
  const payload = await getPayload({ config: buildReproConfig(MONGO_URL) })

  try {
    // Pre-create all Mongo collections. Mongoose otherwise creates the collection
    // lazily on first insert, and that lazy create racing with the same
    // transaction's commit produces a different (unrelated) startup error
    // ("Collection namespace ... is already in use"). Pre-creating outside any
    // transaction keeps that out of the way so we can isolate the bug we're
    // actually reproducing.
    const dbCollections = (payload.db as unknown as {
      collections: Record<string, { createCollection: () => Promise<unknown> }>
    }).collections
    for (const slug of Object.keys(dbCollections)) {
      await dbCollections[slug].createCollection()
    }

    // Seed: one tenant + N items in that tenant.
    const tenant = await payload.create({
      collection: 'tenants',
      data: { name: 'Acme' },
      overrideAccess: true,
    })
    console.log(`Created tenant ${String(tenant.id)}`)

    // Seed items sequentially — the bug we're reproducing is about ONE
    // create with N relationship rows, not about parallel top-level creates.
    const items: Array<{ id: string | number }> = []
    for (let i = 0; i < ROW_COUNT; i++) {
      items.push(
        await payload.create({
          collection: 'items',
          data: { name: `item-${i}`, tenant: tenant.id },
          overrideAccess: true,
        }),
      )
    }
    console.log(`Created ${items.length} items in tenant ${String(tenant.id)}`)

    // Run TRIALS attempts to create a holder whose rows reference all N items.
    // Each row holds a relationship to a tenant-scoped collection, so the
    // multi-tenant plugin auto-injected a filterOptions on each row's relation.
    // Payload validates rows in parallel via Promise.all → N concurrent
    // payload.find calls share the create's transaction's Mongo session.
    const results: TrialResult[] = []

    for (let trial = 1; trial <= TRIALS; trial++) {
      try {
        const holder = await payload.create({
          collection: 'holders',
          data: {
            name: `holder-trial-${trial}`,
            tenant: tenant.id,
            rows: items.map((it) => ({ item: it.id })),
          },
          overrideAccess: true,
        })
        console.log(`  trial ${trial}: ok  (holder ${String(holder.id)})`)
        results.push({ trial, ok: true })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // Payload throws ValidationError with per-row details — log the lot.
        const data = (err as { data?: unknown })?.data
        const dataStr = data ? `\n      data: ${JSON.stringify(data)}` : ''
        console.log(`  trial ${trial}: FAIL ${msg}${dataStr}`)
        results.push({ trial, ok: false, error: msg })
      }
    }

    const failures = results.filter((r) => !r.ok)
    console.log(`\n=== Summary ===`)
    console.log(`Trials:    ${TRIALS}`)
    console.log(`Passed:    ${TRIALS - failures.length}`)
    console.log(`Failed:    ${failures.length}`)
    if (failures.length === 0) {
      console.log(`\nNo failures observed. The race is non-deterministic — try re-running, or bump ROW_COUNT in src/repro.ts.`)
      process.exitCode = 0
    } else {
      console.log(`\nReproduced. Each failed trial reports per-row validation errors ("This field has the following invalid selections: ...") even though every referenced id exists in the right tenant.`)
      console.log(`Above each failure you'll see the swallowed root cause: MongoServerError: Given transaction number X does not match any in-progress transactions.`)
      process.exitCode = 1
    }
  } finally {
    // Drop this run's database via mongoose's connection so docker mongo
    // doesn't accumulate per-run dbs. Must happen before payload.destroy()
    // closes the connection.
    const conn = (payload.db as unknown as { connection?: { dropDatabase?: () => Promise<unknown> } }).connection
    await conn?.dropDatabase?.()
    await payload.destroy?.()
  }
}

main().catch((err) => {
  console.error('[repro] main() rejected:', err)
  process.exit(2)
})
