import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { multiTenantPlugin } from '@payloadcms/plugin-multi-tenant'
import { buildConfig } from 'payload'

/**
 * Three tenant-enabled collections:
 *   - tenants    (the tenant collection itself)
 *   - items      (tenant-scoped, target of the relationship)
 *   - holders    (tenant-scoped, has rows: array of relationship -> items)
 *
 * The plugin auto-injects filterOptions on the holders.rows.item relationship,
 * because it points at a tenant-enabled collection. That filterOptions runs
 * one payload.find per row inside the create's transaction — N concurrent
 * finds on the same Mongo session = transaction-number collision.
 */
export const buildReproConfig = (mongoUrl: string) =>
  buildConfig({
    secret: 'repro-secret-not-for-production',
    // Use the synchronous pino-pretty destination (same one Payload uses for
    // its bin scripts). Default is async, which buffers writes via libuv —
    // those buffered writes can be truncated if the process exits before
    // they drain, and they show up as lingering FSReqCallback requests at
    // shutdown. Sync writes eliminate both issues for a CLI reproducer.
    logger: 'sync',
    db: mongooseAdapter({
      url: mongoUrl,
      // Disable lazy index building. Without this, Mongoose may try to build an
      // index on a collection right while we're inserting into it, causing a
      // LockTimeout. Indexes are not relevant to this reproducer.
      connectOptions: { autoIndex: false },
      transactionOptions: {
        // Defaults are fine; transactions are enabled because we're on a replica set.
      },
    }),
    // Disable Admin UI bundling — we only use the local API.
    admin: {
      disable: true,
    },
    typescript: {
      outputFile: false as unknown as string,
    },
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [],
      },
      {
        slug: 'tenants',
        fields: [
          { name: 'name', type: 'text', required: true },
        ],
      },
      {
        slug: 'items',
        fields: [
          { name: 'name', type: 'text', required: true },
        ],
      },
      {
        slug: 'holders',
        fields: [
          { name: 'name', type: 'text' },
          {
            name: 'rows',
            type: 'array',
            fields: [
              {
                name: 'item',
                type: 'relationship',
                relationTo: 'items',
                required: true,
                // Uncomment this to make the repro script pass
                // validate: async (): Promise<true> => true,
              },
            ],
          },
        ],
      },
    ],
    plugins: [
      multiTenantPlugin({
        // Tenant-enable items + holders. The plugin will auto-add a `tenant`
        // relationship field to each, and (the bug) auto-inject filterOptions
        // on every relationship anywhere in the schema that points at one of
        // these collections — including holders.rows.item.
        collections: {
          items: {},
          holders: {},
        },
        // Skip adding the tenants array field to users — we don't need it for
        // this reproducer because we run with overrideAccess.
        tenantsArrayField: {
          includeDefaultField: false,
        },
        // Treat any user as having access to all tenants so overrideAccess
        // isn't strictly required, but we still pass it everywhere for clarity.
        userHasAccessToAllTenants: () => true,
      }),
    ],
  })
