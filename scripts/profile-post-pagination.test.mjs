import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const [profilePage, feedPostsRoute] = await Promise.all([
  readFile(join(projectRoot, 'components/profile/ProfilePage.tsx'), 'utf8'),
  readFile(join(projectRoot, 'app/api/feed/posts/route.ts'), 'utf8'),
])

test('member profiles request and append every page from the existing feed API', () => {
  assert.match(profilePage, /const PROFILE_POSTS_PAGE_SIZE = 12/)
  assert.match(profilePage, /new URLSearchParams\(\{[\s\S]*authorId: userId,[\s\S]*page: String\(page\),[\s\S]*limit: String\(PROFILE_POSTS_PAGE_SIZE\)/)
  assert.match(profilePage, /setProfilePostsHasMore\(data\.hasMore === true\)/)
  assert.match(profilePage, /const existingIds = new Set\(current\.map\(post => post\.id\)\)/)
  assert.match(profilePage, /Load more posts/)

  assert.match(feedPostsRoute, /const offset = \(page - 1\) \* limit/)
  assert.match(feedPostsRoute, /query = query\.eq\('user_id', authorId\)\.is\('posted_as_organisation_id', null\)/)
  assert.match(feedPostsRoute, /const blockedUserIds = await getBlockedUserIds\(supabase, user\?\.id \?\? null\)/)
  assert.match(feedPostsRoute, /query = query\.not\('user_id', 'in'/)
  assert.match(feedPostsRoute, /query = query\.range\(offset, offset \+ limit - 1\)/)
  assert.match(feedPostsRoute, /hasMore: enriched\.length === limit/)
})

test('profile Overview keeps its media grid and exposes every page without an 18-tile cap', () => {
  assert.match(profilePage, /const PROFILE_PHOTO_GRID_PAGE_SIZE = 18/)
  assert.match(profilePage, /authorId: userId,[\s\S]*filter: 'media',[\s\S]*page: String\(page\),[\s\S]*limit: String\(PROFILE_PHOTO_GRID_PAGE_SIZE\)/)
  assert.match(profilePage, /setProfilePhotoGridHasMore\(data\.hasMore === true\)/)
  assert.match(profilePage, /const existingIds = new Set\(current\.map\(post => post\.id\)\)/)
  assert.doesNotMatch(profilePage, /\.slice\(0,\s*18\)/)
  assert.match(profilePage, /ref=\{profilePhotoGridLoadMoreRef\}/)
  assert.match(profilePage, /profilePhotoGridHasMore \|\| profilePhotoGridError/)
  assert.match(profilePage, /profilePhotoGridLoading \|\| profilePhotoGridError \|\| typeof IntersectionObserver/)
  assert.match(profilePage, /Load more photos/)
  assert.match(profilePage, /Retry loading more/)
  assert.match(profilePage, /profilePhotoGridLoading && photoGridTiles\.length === 0/)

  assert.match(feedPostsRoute, /if \(filter === 'media'\)/)
  assert.match(feedPostsRoute, /query = query\.range\(offset, offset \+ limit - 1\)/)
  assert.match(feedPostsRoute, /hasMore: enriched\.length === limit/)
})

test('changing the viewed member resets paging and invalidates stale requests', () => {
  assert.match(profilePage, /profilePostsRequestGenerationRef\.current \+= 1/)
  assert.match(profilePage, /setProfilePostsPage\(0\)/)
  assert.match(profilePage, /setProfilePostsHasMore\(false\)/)
  assert.match(profilePage, /requestGeneration !== profilePostsRequestGenerationRef\.current/)

  assert.match(profilePage, /profilePhotoGridRequestGenerationRef\.current \+= 1/)
  assert.match(profilePage, /setProfilePhotoGridPage\(0\)/)
  assert.match(profilePage, /setProfilePhotoGridHasMore\(false\)/)
  assert.match(profilePage, /requestGeneration !== profilePhotoGridRequestGenerationRef\.current/)
})
