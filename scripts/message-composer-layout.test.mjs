import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const messagesPage = readFileSync(new URL('../app/messages/page.tsx', import.meta.url), 'utf8')
const messageDrawer = readFileSync(new URL('../components/profile/MessageDrawer.tsx', import.meta.url), 'utf8')

function cssRule(source, selector) {
  const start = source.indexOf(`${selector} {`)
  assert.notEqual(start, -1, `missing CSS rule: ${selector}`)
  const end = source.indexOf('}', start)
  assert.notEqual(end, -1, `unterminated CSS rule: ${selector}`)
  return source.slice(start, end + 1)
}

test('desktop message composer lets the input shrink but reserves the send button', () => {
  assert.match(cssRule(messagesPage, '.msg-thread'), /min-width:\s*0/)
  assert.match(cssRule(messagesPage, '.msg-thread-scroll'), /min-height:\s*0/)
  assert.match(cssRule(messagesPage, '.msg-thread-scroll'), /overflow-x:\s*hidden/)
  assert.match(cssRule(messagesPage, '.msg-input-area'), /min-width:\s*0/)
  assert.match(cssRule(messagesPage, '.msg-textarea'), /flex:\s*1\s+1\s+0%/)
  assert.match(cssRule(messagesPage, '.msg-textarea'), /min-width:\s*0/)
  assert.match(cssRule(messagesPage, '.msg-send-btn'), /flex:\s*0\s+0\s+46px/)
  assert.match(cssRule(messagesPage, '.msg-send-btn'), /min-width:\s*46px/)
  assert.match(messagesPage, /aria-label="Send message"/)
})

test('long message content cannot widen the thread past its viewport', () => {
  assert.match(cssRule(messagesPage, '.msg-bubble-wrap'), /max-width:\s*100%/)
  assert.match(cssRule(messagesPage, '.msg-bubble'), /overflow-wrap:\s*anywhere/)
})

test('profile message drawer applies the same shrink and fixed-send safeguards', () => {
  assert.match(cssRule(messageDrawer, '.drawer-input-row'), /min-width:\s*0/)
  assert.match(cssRule(messageDrawer, '.drawer-textarea'), /flex:\s*1\s+1\s+0%/)
  assert.match(cssRule(messageDrawer, '.drawer-textarea'), /min-width:\s*0/)
  assert.match(cssRule(messageDrawer, '.drawer-send'), /flex:\s*0\s+0\s+44px/)
  assert.match(cssRule(messageDrawer, '.drawer-bubble'), /overflow-wrap:\s*anywhere/)
})
