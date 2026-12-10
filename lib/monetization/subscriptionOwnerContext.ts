import type { MonetizationOwnerType } from './plans'

type SubscriptionOwner = {
  ownerType: MonetizationOwnerType
  ownerId: string
}

type CheckoutIntentOwnerContext = {
  owner: SubscriptionOwner
  customerId: string
}

/**
 * Existing Stripe subscriptions can arrive without the checkout-intent
 * metadata used when they were first created. In that case, validate against
 * the subscription row's owner metadata and Stripe's current customer ID.
 */
export function expectedExistingSubscriptionOwnerContext(
  metadataOwner: SubscriptionOwner,
  customerId: string,
  intent: CheckoutIntentOwnerContext | null,
): { expectedOwner: SubscriptionOwner; expectedCustomerId: string } {
  return {
    expectedOwner: intent?.owner ?? metadataOwner,
    expectedCustomerId: intent?.customerId ?? customerId,
  }
}
