import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const card = await readFile(join(projectRoot, 'components/ads/PaidAdSponsoredCard.tsx'), 'utf8')

test('visible sponsored videos autoplay muted and inline unless reduced motion is preferred', () => {
  const videoElementStart = card.indexOf('<video')
  const videoElementEnd = card.indexOf('/>', videoElementStart)
  const videoElement = card.slice(videoElementStart, videoElementEnd)
  const playbackStart = card.indexOf('const video = videoRef.current')
  const playbackEnd = card.indexOf('\n  const handleClick', playbackStart)
  const playbackEffect = card.slice(playbackStart, playbackEnd)

  assert.notEqual(videoElementStart, -1)
  assert.notEqual(videoElementEnd, -1)
  assert.match(videoElement, /ref=\{videoRef\}/)
  assert.match(videoElement, /controls/)
  assert.match(videoElement, /muted/)
  assert.match(videoElement, /playsInline/)
  assert.match(playbackEffect, /prefers-reduced-motion: reduce/)
  assert.match(playbackEffect, /entry\.intersectionRatio >= 0\.25/)
  assert.match(playbackEffect, /document\.visibilityState === 'visible'/)
  assert.match(playbackEffect, /video\.play\(\)\.catch\(\(\) => \{\}\)/)
  assert.match(playbackEffect, /video\.pause\(\)/)
})

test('video playback does not initiate or alter ad impression accounting', () => {
  const playbackStart = card.indexOf('const video = videoRef.current')
  const playbackEnd = card.indexOf('\n  const handleClick', playbackStart)
  const playbackEffect = card.slice(playbackStart, playbackEnd)

  assert.doesNotMatch(playbackEffect, /recordImpression|\/api\/ads\/impressions/)
  assert.doesNotMatch(card, /onPlay=|onPlaying=/)
  assert.match(card, /entry\.intersectionRatio >= 0\.25[\s\S]*?recordImpression\(\)/)
})
