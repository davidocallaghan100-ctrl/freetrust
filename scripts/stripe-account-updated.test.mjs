import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { handleStripeAccountUpdated } = await import('../lib/stripe/account-updated.ts')
const platformRoute = readFileSync(new URL('../app/api/webhooks/stripe/route.ts', import.meta.url), 'utf8')
const connectRoute = readFileSync(new URL('../app/api/webhooks/stripe/connect/route.ts', import.meta.url), 'utf8')

function createDatabase({ error = null } = {}) {
  const calls = []
  const db = {
    from(table) {
      calls.push({ operation: 'from', table })
      return {
        update(values) {
          calls.push({ operation: 'update', values })
          return {
            eq(column, value) {
              calls.push({ operation: 'eq', column, value })
              return {
                eq: async (secondColumn, secondValue) => {
                  calls.push({ operation: 'eq', column: secondColumn, value: secondValue })
                  return { error }
                },
              }
            },
          }
        },
      }
    },
  }
  return { db, calls }
}

test('account updates only mark fully enabled Stripe sellers onboarded', async () => {
  const { db, calls } = createDatabase()

  await handleStripeAccountUpdated(db, { id: 'acct_charges_disabled', charges_enabled: false, payouts_enabled: true })
  await handleStripeAccountUpdated(db, { id: 'acct_partial', charges_enabled: true, payouts_enabled: false })
  assert.deepEqual(calls, [])

  await handleStripeAccountUpdated(db, { id: 'acct_ready', charges_enabled: true, payouts_enabled: true })
  assert.deepEqual(calls, [
    { operation: 'from', table: 'profiles' },
    { operation: 'update', values: { stripe_onboarded: true } },
    { operation: 'eq', column: 'stripe_account_id', value: 'acct_ready' },
    { operation: 'eq', column: 'stripe_onboarded', value: false },
  ])
})

test('account onboarding database errors are logged and do not escape the webhook handler', async () => {
  const { db } = createDatabase({ error: new Error('write rejected') })
  const originalError = console.error
  const logged = []
  console.error = (...args) => logged.push(args)
  try {
    await assert.doesNotReject(() => handleStripeAccountUpdated(db, {
      id: 'acct_error', charges_enabled: true, payouts_enabled: true,
    }))
  } finally {
    console.error = originalError
  }
  assert.equal(logged.length, 1)
  assert.match(logged[0][0], /failed to mark onboarded/)
})

test('both Stripe webhook routes share the same account.updated handler', () => {
  assert.match(platformRoute, /import \{ handleStripeAccountUpdated \} from '@\/lib\/stripe\/account-updated'/)
  assert.match(platformRoute, /case ["']account\.updated["'][\s\S]*?handleStripeAccountUpdated\(createAdminClient\(\), account\)/)
  assert.match(connectRoute, /import \{ handleStripeAccountUpdated \} from '@\/lib\/stripe\/account-updated'/)
  assert.match(connectRoute, /\['account\.updated', 'payout\.paid', 'payout\.failed', 'transfer\.reversed'\]/)
  assert.match(connectRoute, /if \(event\.type === 'account\.updated'\)[\s\S]*?handleStripeAccountUpdated\(createAdminClient\(\), event\.data\.object as Stripe\.Account\)/)
  assert.ok(
    connectRoute.indexOf("if (event.type === 'account.updated')") < connectRoute.indexOf('resolveConnectEventPilotIdentities'),
    'account.updated must use the shared onboarding handler before held-payout pilot filtering',
  )
})
