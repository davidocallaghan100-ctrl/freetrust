import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const {
  CJ_CRO_COMPANY_NUMBER,
  CJ_CRO_DATASTORE_SEARCH_URL,
  CJ_CRO_RESOURCE_ID,
  verifyCjSellerIdentity,
} = await import('../lib/fulfillment/cj-seller-identity.ts')

function croRecord(overrides = {}) {
  return {
    company_num: 772361,
    company_name: 'AIRPAL TECHNOLOGY LIMITED',
    company_status: 'Normal ',
    company_address_1: 'GURRANES',
    company_address_2: null,
    company_address_3: null,
    company_address_4: 'INNISHANNON,CORK',
    eircode: 'T12DN79',
    ...overrides,
  }
}

function croResponse(record = croRecord(), { total = 1, estimated = false, success = true, status = 200 } = {}) {
  return new Response(JSON.stringify({
    success,
    result: { total, total_was_estimated: estimated, records: Array.isArray(record) ? record : [record] },
  }), { status, headers: { 'content-type': 'application/json' } })
}

test('CRO verifier queries the pinned official CKAN record and formats its verified address', async () => {
  let requestUrl
  let requestInit
  const identity = await verifyCjSellerIdentity(async (input, init) => {
    requestUrl = new URL(String(input))
    requestInit = init
    return croResponse()
  })

  assert.equal(requestUrl.origin + requestUrl.pathname, CJ_CRO_DATASTORE_SEARCH_URL)
  assert.equal(requestUrl.searchParams.get('resource_id'), CJ_CRO_RESOURCE_ID)
  assert.deepEqual(JSON.parse(requestUrl.searchParams.get('filters')), { company_num: Number(CJ_CRO_COMPANY_NUMBER) })
  assert.equal(requestUrl.searchParams.get('limit'), '2')
  assert.equal(requestUrl.searchParams.get('include_total'), 'true')
  assert.equal(requestInit.method, 'GET')
  assert.equal(requestInit.cache, 'no-store')
  assert.equal(requestInit.headers.accept, 'application/json')

  assert.deepEqual(identity, {
    legalName: 'Airpal Technology Limited',
    companyNumber: '772361',
    tradingName: 'FreeTrust',
    displayName: 'Airpal Technology Limited trading as FreeTrust',
    registeredAddress: 'Gurranes, Innishannon, Cork, T12 DN79, Ireland',
    source: 'cro_open_data',
  })
})

test('CRO address title casing preserves Unicode initials across spaces and hyphens', async () => {
  const identity = await verifyCjSellerIdentity(async () => croResponse(croRecord({ company_address_1: 'rue ÉIRE-hall' })))
  assert.equal(identity?.registeredAddress, 'Rue Éire-Hall, Innishannon, Cork, T12 DN79, Ireland')
})

test('CRO verifier rejects a mismatched name, number, non-Normal status, or ambiguous record set', async (t) => {
  const invalidCases = [
    ['company name mismatch', croRecord({ company_name: 'AIRPAL HOLDINGS LIMITED' })],
    ['company number mismatch', croRecord({ company_num: 772362 })],
    ['inactive company', croRecord({ company_status: 'Dissolved' })],
  ]

  for (const [label, row] of invalidCases) {
    await t.test(label, async () => {
      assert.equal(await verifyCjSellerIdentity(async () => croResponse(row)), null)
    })
  }

  await t.test('duplicate rows', async () => {
    assert.equal(await verifyCjSellerIdentity(async () => croResponse([croRecord(), croRecord()], { total: 2 })), null)
  })
  await t.test('estimated result count', async () => {
    assert.equal(await verifyCjSellerIdentity(async () => croResponse(croRecord(), { estimated: true })), null)
  })
})

test('CRO verifier fails closed on missing or malformed registered address fields', async (t) => {
  const invalidRecords = [
    ['no Eircode', croRecord({ eircode: null })],
    ['no locality/county address line', croRecord({ company_address_4: null })],
    ['missing optional address field from schema response', (() => {
      const row = croRecord()
      delete row.company_address_2
      return row
    })()],
    ['malformed Eircode', croRecord({ eircode: 'not-an-eircode' })],
  ]

  for (const [label, row] of invalidRecords) {
    await t.test(label, async () => {
      assert.equal(await verifyCjSellerIdentity(async () => croResponse(row)), null)
    })
  }
})

test('CRO verifier fails closed on HTTP errors, invalid JSON, and transport exceptions', async (t) => {
  await t.test('HTTP error', async () => {
    assert.equal(await verifyCjSellerIdentity(async () => croResponse(croRecord(), { status: 503 })), null)
  })
  await t.test('invalid JSON', async () => {
    assert.equal(await verifyCjSellerIdentity(async () => new Response('{', { status: 200 })), null)
  })
  await t.test('transport exception', async () => {
    assert.equal(await verifyCjSellerIdentity(async () => { throw new Error('network unavailable') }), null)
  })
  await t.test('CKAN success flag false', async () => {
    assert.equal(await verifyCjSellerIdentity(async () => croResponse(croRecord(), { success: false })), null)
  })
})
