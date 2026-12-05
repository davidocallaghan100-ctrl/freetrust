export interface StripeAccountOnboardingState {
  id: string
  charges_enabled: boolean
  payouts_enabled: boolean
}

type ProfileUpdateResult = { error: unknown | null }

export interface StripeAccountUpdatedDatabase {
  from: (table: 'profiles') => {
    update: (values: { stripe_onboarded: true }) => {
      eq: (column: 'stripe_account_id', value: string) => {
        eq: (column: 'stripe_onboarded', value: false) => PromiseLike<ProfileUpdateResult>
      }
    }
  }
}

export async function handleStripeAccountUpdated(
  db: StripeAccountUpdatedDatabase,
  account: StripeAccountOnboardingState,
): Promise<void> {
  // Preserve the existing onboarding signal: both card charges and payouts
  // must be enabled before the seller is marked as fully onboarded.
  if (!account.charges_enabled || !account.payouts_enabled) return

  try {
    const { error } = await db.from('profiles')
      .update({ stripe_onboarded: true })
      .eq('stripe_account_id', account.id)
      .eq('stripe_onboarded', false)

    if (error) {
      console.error('[Webhook] handleAccountUpdated: failed to mark onboarded', error)
    } else {
      console.log(`[Webhook] Seller onboarded: stripe_account=${account.id}`)
    }
  } catch (error) {
    console.error('[Webhook] handleAccountUpdated error:', error)
  }
}
