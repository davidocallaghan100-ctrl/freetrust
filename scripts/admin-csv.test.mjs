import assert from 'node:assert/strict'
import test from 'node:test'
import { toCsv } from '../lib/admin/csv.ts'

test('CSV quotes cells and escapes embedded quotes', () => {
  assert.equal(toCsv([['Name', 'Note'], ['Jane Doe', 'said "hello", then left']]), '"Name","Note"\r\n"Jane Doe","said ""hello"", then left"')
})

test('CSV neutralises spreadsheet formula prefixes, including whitespace prefixes', () => {
  assert.equal(toCsv([['=1+1', '  @SUM(A1:A2)', '-2', '+3']]), '"\'=1+1","\'  @SUM(A1:A2)","\'-2","\'+3"')
})

test('CSV maps nullish values to empty cells', () => {
  assert.equal(toCsv([[null, undefined, 0, false]]), '"","","0","false"')
})
