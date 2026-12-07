import assert from 'node:assert/strict'
import test from 'node:test'
import { uploadToSupabaseStorageDirect } from '../lib/storage/directUpload.ts'

function installUploadMocks(t) {
  const originalWindow = globalThis.window
  const originalXhr = globalThis.XMLHttpRequest
  const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const originalKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const timers = new Map()
  const instances = []
  let nextTimer = 1
  let clearedTimers = 0

  globalThis.window = {
    setTimeout(callback) {
      const id = nextTimer++
      timers.set(id, callback)
      return id
    },
    clearTimeout(id) {
      if (timers.delete(id)) clearedTimers += 1
    },
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key'

  class MockXhr {
    upload = {}
    headers = {}
    status = 0
    statusText = ''
    responseText = ''
    sendCount = 0
    abortCount = 0

    constructor() {
      instances.push(this)
    }

    open(method, url, async) {
      this.request = { method, url, async }
    }

    setRequestHeader(name, value) {
      this.headers[name] = value
    }

    send(body) {
      this.sendCount += 1
      this.body = body
    }

    abort() {
      this.abortCount += 1
      this.onabort?.()
    }
  }
  globalThis.XMLHttpRequest = MockXhr

  t.after(() => {
    globalThis.window = originalWindow
    globalThis.XMLHttpRequest = originalXhr
    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL
    else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl
    if (originalKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalKey
  })

  return {
    instances,
    timers,
    get clearedTimers() { return clearedTimers },
  }
}

function uploadParams(signal) {
  return {
    bucket: 'feed-media',
    storagePath: 'photo/user-1/test.jpg',
    file: new Blob(['image']),
    contentType: 'image/jpeg',
    accessToken: 'test-access-token',
    timeoutMs: 1000,
    signal,
  }
}

test('an already-aborted request rejects without creating an XHR', async (t) => {
  const mocks = installUploadMocks(t)
  const controller = new AbortController()
  controller.abort()

  await assert.rejects(uploadToSupabaseStorageDirect(uploadParams(controller.signal)), /Upload cancelled/)
  assert.equal(mocks.instances.length, 0)
})

test('abort signal cancels an active upload and clears its timeout once', async (t) => {
  const mocks = installUploadMocks(t)
  const controller = new AbortController()
  const promise = uploadToSupabaseStorageDirect(uploadParams(controller.signal))
  const xhr = mocks.instances[0]

  assert.equal(xhr.sendCount, 1)
  controller.abort()

  await assert.rejects(promise, /Upload cancelled/)
  assert.equal(xhr.abortCount, 1)
  assert.equal(mocks.timers.size, 0)
  assert.equal(mocks.clearedTimers, 1)
})

test('a late load event cannot resolve a request after cancellation', async (t) => {
  const mocks = installUploadMocks(t)
  const controller = new AbortController()
  const promise = uploadToSupabaseStorageDirect(uploadParams(controller.signal))
  const xhr = mocks.instances[0]
  controller.abort()
  xhr.status = 200
  xhr.onload?.()

  await assert.rejects(promise, /Upload cancelled/)
})

test('a successful response resolves with the public URL and removes cancellation listeners', async (t) => {
  const mocks = installUploadMocks(t)
  const controller = new AbortController()
  const promise = uploadToSupabaseStorageDirect(uploadParams(controller.signal))
  const xhr = mocks.instances[0]
  xhr.status = 201
  xhr.onload?.()

  assert.deepEqual(await promise, {
    publicUrl: 'https://example.supabase.co/storage/v1/object/public/feed-media/photo/user-1/test.jpg',
    storagePath: 'photo/user-1/test.jpg',
  })
  assert.equal(mocks.timers.size, 0)
  controller.abort()
  assert.equal(xhr.abortCount, 0)
})

test('an HTTP upload error reports the provider message and clears its timeout', async (t) => {
  const mocks = installUploadMocks(t)
  const promise = uploadToSupabaseStorageDirect(uploadParams())
  const xhr = mocks.instances[0]
  xhr.status = 400
  xhr.statusText = 'Bad Request'
  xhr.responseText = JSON.stringify({ error: 'upload rejected' })
  xhr.onload?.()

  await assert.rejects(promise, /upload rejected/)
  assert.equal(mocks.timers.size, 0)
})

test('a timeout aborts the request and preserves the timeout error', async (t) => {
  const mocks = installUploadMocks(t)
  const promise = uploadToSupabaseStorageDirect(uploadParams())
  const xhr = mocks.instances[0]
  const timeout = mocks.timers.values().next().value
  timeout()

  await assert.rejects(promise, /Upload timed out after 1s/)
  assert.equal(xhr.abortCount, 1)
  assert.equal(mocks.timers.size, 0)
})

test('a network error rejects and clears the timeout', async (t) => {
  const mocks = installUploadMocks(t)
  const promise = uploadToSupabaseStorageDirect(uploadParams())
  const xhr = mocks.instances[0]
  xhr.onerror?.()

  await assert.rejects(promise, /Network error during upload/)
  assert.equal(mocks.timers.size, 0)
})
