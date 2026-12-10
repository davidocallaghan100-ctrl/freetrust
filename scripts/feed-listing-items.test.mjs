import assert from 'node:assert/strict'
import test from 'node:test'
import { buildListingFeedCard, mergeUnifiedFeedPage } from '../lib/feed/listingItems.ts'

const seller = {
  id: 'seller-1',
  full_name: 'A Real Seller',
  avatar_url: 'https://cdn.example.test/seller.jpg',
  username: 'real-seller',
}

test('product listing becomes a virtual feed card with business branding and canonical links', () => {
  const card = buildListingFeedCard({
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'product',
    sellerId: seller.id,
    seller,
    title: 'Handmade bowl',
    description: 'A real handmade ceramic bowl.',
    category: 'Handmade',
    price: 24.5,
    currency: 'eur',
    coverImage: 'https://cdn.example.test/bowl-cover.jpg',
    images: ['https://cdn.example.test/bowl-cover.jpg', 'https://cdn.example.test/bowl-side.jpg'],
    createdAt: '2026-11-27T10:00:00.000Z',
    organisation: null,
    business: {
      id: 'business-1',
      name: 'Clay Studio',
      logo_url: 'https://cdn.example.test/clay-studio.jpg',
    },
    commentsCount: 2,
  })

  assert.equal(card.id, 'product-11111111-1111-4111-8111-111111111111')
  assert.equal(card.type, 'product')
  assert.equal(card.link_url, '/products/11111111-1111-4111-8111-111111111111')
  assert.equal(card.user_id, seller.id)
  assert.equal(card.profiles?.full_name, seller.full_name)
  assert.equal(card.posted_as_organisation, null)
  assert.equal(card.metadata?.feed_author_name, 'Clay Studio')
  assert.equal(card.metadata?.feed_author_avatar_url, 'https://cdn.example.test/clay-studio.jpg')
  assert.equal(card.metadata?.feed_author_href, '/business/business-1')
  assert.equal(card.metadata?.feed_author_subtitle, 'Business account')
  assert.equal(card.metadata?.listing_category, 'Handmade')
  assert.equal(card.metadata?.listing_price, 24.5)
  assert.equal(card.metadata?.listing_currency, 'EUR')
  assert.deepEqual(card.media_urls, [
    'https://cdn.example.test/bowl-cover.jpg',
    'https://cdn.example.test/bowl-side.jpg',
  ])
  assert.equal(card.comments_count, 2)
})

test('organisation attribution takes precedence while seller remains accountable', () => {
  const card = buildListingFeedCard({
    id: '22222222-2222-4222-8222-222222222222',
    kind: 'service',
    sellerId: seller.id,
    seller,
    title: 'Repair service',
    description: 'Repairs by appointment.',
    category: null,
    price: 0,
    currency: 'EUR',
    coverImage: null,
    images: ['javascript:alert(1)', 'https://cdn.example.test/repair.jpg'],
    createdAt: '2026-11-27T11:00:00.000Z',
    organisation: {
      id: 'organisation-1',
      name: 'Community Repair Co-op',
      slug: 'repair-coop',
      logo_url: 'https://cdn.example.test/repair-coop.jpg',
    },
    business: {
      id: 'business-1',
      name: 'Clay Studio',
      logo_url: null,
    },
  })

  assert.equal(card.id, 'service-22222222-2222-4222-8222-222222222222')
  assert.equal(card.link_url, '/services/22222222-2222-4222-8222-222222222222')
  assert.equal(card.user_id, seller.id)
  assert.equal(card.profiles?.id, seller.id)
  assert.equal(card.posted_as_organisation_id, 'organisation-1')
  assert.equal(card.posted_as_organisation?.slug, 'repair-coop')
  assert.equal(card.metadata?.feed_author_name, undefined)
  assert.deepEqual(card.media_urls, ['https://cdn.example.test/repair.jpg'])
})

test('unified feed merge sorts by time, de-duplicates IDs, and slices once globally', () => {
  const result = mergeUnifiedFeedPage([
    { id: 'post-1', created_at: '2026-11-27T09:00:00.000Z' },
    { id: 'product-1', created_at: '2026-11-27T11:00:00.000Z' },
    { id: 'service-1', created_at: '2026-11-27T10:00:00.000Z' },
    { id: 'product-1', created_at: '2026-11-27T11:00:00.000Z' },
  ], 1, 2)

  assert.deepEqual(result.posts.map(item => item.id), ['service-1', 'post-1'])
  assert.equal(result.hasMore, false)

  const firstPage = mergeUnifiedFeedPage([
    { id: 'post-1', created_at: '2026-11-27T09:00:00.000Z' },
    { id: 'product-1', created_at: '2026-11-27T11:00:00.000Z' },
    { id: 'service-1', created_at: '2026-11-27T10:00:00.000Z' },
  ], 0, 2)
  assert.deepEqual(firstPage.posts.map(item => item.id), ['product-1', 'service-1'])
  assert.equal(firstPage.hasMore, true)
})

test('equal timestamps use stable source-neutral ordering, independent of query order', () => {
  const createdAt = '2026-11-27T12:00:00.000Z'
  const sourceRows = [
    { id: 'article-00000002', created_at: createdAt },
    { id: 'service-00000003', created_at: createdAt },
    { id: 'product-00000001', created_at: createdAt },
  ]
  const expected = ['product-00000001', 'article-00000002', 'service-00000003']

  assert.deepEqual(mergeUnifiedFeedPage(sourceRows, 0, 3).posts.map(item => item.id), expected)
  assert.deepEqual(mergeUnifiedFeedPage([...sourceRows].reverse(), 0, 3).posts.map(item => item.id), expected)
})

test('unified feed lookahead distinguishes a full final page from a continuing feed', () => {
  const createdAt = '2026-11-27T12:00:00.000Z'
  const firstTwenty = Array.from({ length: 20 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    created_at: createdAt,
  }))

  assert.equal(mergeUnifiedFeedPage(firstTwenty, 0, 20).hasMore, false)
  assert.equal(mergeUnifiedFeedPage([...firstTwenty, { id: 'product-00000000-0000-4000-8000-000000000021', created_at: createdAt }], 0, 20).hasMore, true)
})
