import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const readSource = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const statusMigration = readSource('../supabase/migrations/20261201115900_expand_orders_status_for_held_payouts.sql')
const schemaMigration = readSource('../supabase/migrations/20261201120000_marketplace_held_payouts.sql')
const disputeMigration = readSource('../supabase/migrations/20261201121000_held_payout_dispute_reconciliation.sql')
const externalRefundMigration = readSource('../supabase/migrations/20261201122000_external_refund_reconciliation.sql')
const customOrderAcceptanceMigration = readSource('../supabase/migrations/20261204190000_held_payout_extensions.sql')
const customOrderFeeAcceptanceMigration = readSource('../supabase/migrations/20261211190000_custom_order_fee_v2_acceptance.sql')
const chargebackLockMigration = readSource('../supabase/migrations/20261206230000_held_payout_chargeback_lock.sql')
const customOrderDryRun = readSource('../docs/held-payout-extensions-dry-run.sql')
const customOrderDryRunGenerator = readSource('../scripts/generate-custom-order-held-payout-dry-run.mjs')

function maskSqlCommentsAndLiterals(sql) {
  const chars = sql.split('')
  const mask = (start, end) => {
    for (let index = start; index < end; index += 1) {
      if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' '
    }
  }

  for (let index = 0; index < sql.length;) {
    if (sql[index] === '-' && sql[index + 1] === '-') {
      let end = index + 2
      while (end < sql.length && sql[end] !== '\n') end += 1
      mask(index, end)
      index = end
      continue
    }

    if (sql[index] === '/' && sql[index + 1] === '*') {
      let end = index + 2
      let depth = 1
      while (end < sql.length && depth > 0) {
        if (sql[end] === '/' && sql[end + 1] === '*') {
          depth += 1
          end += 2
        } else if (sql[end] === '*' && sql[end + 1] === '/') {
          depth -= 1
          end += 2
        } else {
          end += 1
        }
      }
      mask(index, end)
      index = end
      continue
    }

    if (sql[index] === "'" || sql[index] === '"') {
      const quote = sql[index]
      let end = index + 1
      while (end < sql.length) {
        if (sql[end] === quote && sql[end + 1] === quote) {
          end += 2
        } else if (sql[end] === quote) {
          end += 1
          break
        } else if (quote === "'" && sql[end] === '\\') {
          end += 2
        } else {
          end += 1
        }
      }
      mask(index, end)
      index = end
      continue
    }

    if (sql[index] === '$') {
      const delimiter = sql.slice(index).match(/^\$[A-Za-z0-9_]*\$/)?.[0]
      if (delimiter) {
        const closing = sql.indexOf(delimiter, index + delimiter.length)
        const end = closing < 0 ? sql.length : closing + delimiter.length
        mask(index, end)
        index = end
        continue
      }
    }

    index += 1
  }

  return chars.join('')
}

function extractPlpgsqlBodies(sql) {
  const functions = Array.from(sql.matchAll(
    /\bCREATE\s+FUNCTION\s+(public\.[a-z_][\w$]*)\s*\([\s\S]*?\)\s*RETURNS[\s\S]*?\bAS\s+(\$function_body\$)([\s\S]*?)\2\s*;/gi,
  ), match => ({ label: `function ${match[1]}`, source: match[3] }))
  const anonymousBlocks = Array.from(sql.matchAll(
    /\bDO\s+(\$[A-Za-z0-9_]*\$)([\s\S]*?)\1\s*;/gi,
  ), (match, index) => ({ label: `DO block ${index + 1}`, source: match[2] }))
  return { functions, anonymousBlocks }
}

function skipSqlWhitespace(sql, offset) {
  while (offset < sql.length && /\s/.test(sql[offset])) offset += 1
  return offset
}

function splitSqlTopLevelCommaList(sql) {
  const entries = []
  let start = 0
  let parentheses = 0
  let brackets = 0
  for (let index = 0; index < sql.length; index += 1) {
    if (sql[index] === '(') parentheses += 1
    else if (sql[index] === ')') parentheses -= 1
    else if (sql[index] === '[') brackets += 1
    else if (sql[index] === ']') brackets -= 1
    else if (sql[index] === ',' && parentheses === 0 && brackets === 0) {
      entries.push(sql.slice(start, index).trim())
      start = index + 1
    }
  }
  entries.push(sql.slice(start).trim())
  return entries
}

function readSqlParenthesizedList(sql, openIndex) {
  assert.equal(sql[openIndex], '(', 'expected an opening parenthesis')
  let depth = 0
  for (let index = openIndex; index < sql.length; index += 1) {
    if (sql[index] === '(') depth += 1
    else if (sql[index] === ')') {
      depth -= 1
      if (depth === 0) {
        const contents = sql.slice(openIndex + 1, index)
        return { entries: splitSqlTopLevelCommaList(contents), end: index + 1 }
      }
    }
  }
  assert.fail('unterminated parenthesized SQL list')
}

function readSqlParenthesizedEnd(sql, openIndex) {
  assert.equal(sql[openIndex], '(', 'expected an opening parenthesis')
  let depth = 0
  let inString = false
  for (let index = openIndex; index < sql.length; index += 1) {
    if (inString) {
      if (sql[index] === "'" && sql[index + 1] === "'") index += 1
      else if (sql[index] === "'") inString = false
      continue
    }
    if (sql[index] === "'") inString = true
    else if (sql[index] === '(') depth += 1
    else if (sql[index] === ')') {
      depth -= 1
      if (depth === 0) return index + 1
    }
  }
  assert.fail('unterminated parenthesized SQL comparison')
}

function readSqlStringLiteral(sql, offset) {
  let index = skipSqlWhitespace(sql, offset)
  if (sql[index] !== "'") return null
  index += 1
  let value = ''
  while (index < sql.length) {
    if (sql[index] === "'" && sql[index + 1] === "'") {
      value += "'"
      index += 2
    } else if (sql[index] === "'") {
      return { value, end: index + 1 }
    } else {
      value += sql[index]
      index += 1
    }
  }
  assert.fail('unterminated SQL string literal in normalized comparison')
}

function readSqlStringLiterals(sql) {
  const values = []
  for (let index = 0; index < sql.length;) {
    if (sql[index] !== "'") {
      index += 1
      continue
    }
    const literal = readSqlStringLiteral(sql, index)
    values.push(literal.value)
    index = literal.end
  }
  return values
}

function comparisonExpectedLiterals(sql, offset) {
  const tail = sql.slice(skipSqlWhitespace(sql, offset))
  const operator = /^(NOT\s+(?:LIKE|IN)|IS\s+DISTINCT\s+FROM|LIKE|IN|<>|!=|=)(?![\w])/i.exec(tail)
  if (!operator) return []
  const valueOffset = skipSqlWhitespace(sql, skipSqlWhitespace(sql, offset) + operator[0].length)
  if (/\bIN$/i.test(operator[0])) {
    const end = readSqlParenthesizedEnd(sql, valueOffset)
    return readSqlStringLiterals(sql.slice(valueOffset + 1, end - 1))
  }
  const literal = readSqlStringLiteral(sql, valueOffset)
  return literal ? [literal.value] : []
}

function normalizedComparisonExpectedLiterals(source) {
  const expected = []
  const normalizedVariables = new Set()
  const calls = /\bregexp_replace\s*\(/gi
  for (const match of source.matchAll(calls)) {
    const openIndex = match.index + match[0].lastIndexOf('(')
    const end = readSqlParenthesizedEnd(source, openIndex)
    const call = source.slice(openIndex, end)
    if (!call.includes("'[[:space:]()]'")) continue

    const lineStart = source.lastIndexOf('\n', match.index) + 1
    const assignment = /^\s*([a-z_][\w$]*)\s*:=\s*$/i.exec(source.slice(lineStart, match.index))
    if (assignment) {
      normalizedVariables.add(assignment[1])
    } else {
      const literals = comparisonExpectedLiterals(source, end)
      const comparisonTail = source.slice(end, end + 120)
      if (literals.length === 0 && /^\s*IS\s+DISTINCT\s+FROM\s+expected\.[a-z_][\w$]*/i.test(comparisonTail)) {
        // These migration guards compare normalized catalog output against a
        // value supplied by a typed VALUES row, rather than a direct literal.
        continue
      }
      assert.ok(literals.length > 0, 'a whitespace/parentheses normalizer must be followed by a literal comparison')
      expected.push(...literals)
    }
  }

  for (const variable of normalizedVariables) {
    const reference = new RegExp(`\\b${variable}\\s+(?:NOT\\s+(?:LIKE|IN)|IS\\s+DISTINCT\\s+FROM|LIKE|IN|<>|!=|=)`, 'gi')
    let compared = false
    for (const match of source.matchAll(reference)) {
      const operatorOffset = match.index + match[0].lastIndexOf(variable) + variable.length
      const literals = comparisonExpectedLiterals(source, operatorOffset)
      if (literals.length > 0) {
        compared = true
        expected.push(...literals)
      }
    }
    assert.ok(compared, `normalized variable ${variable} must be compared with expected string literals`)
  }
  return expected
}

test('previously applied held-payout migrations are tracked as sources and marked do-not-rerun', () => {
  const appliedMigrations = [
    ['20261201115900_expand_orders_status_for_held_payouts.sql', statusMigration],
    ['20261201120000_marketplace_held_payouts.sql', schemaMigration],
    ['20261201121000_held_payout_dispute_reconciliation.sql', disputeMigration],
    ['20261201122000_external_refund_reconciliation.sql', externalRefundMigration],
  ]
  for (const [filename, source] of appliedMigrations) {
    assert.match(source, /^-- ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN\n/, `${filename} is missing the historical migration warning`)
    assert.ok(source.length > '-- ALREADY APPLIED TO PRODUCTION — DO NOT RE-RUN\n'.length, `${filename} has no migration body`)
  }
})

test('expected literals are paren- and whitespace-free wherever SQL normalization strips them', () => {
  for (const [label, source] of [
    ['extension migration', customOrderAcceptanceMigration],
    ['generated extension dry-run', customOrderDryRun],
    ['extension dry-run generator', customOrderDryRunGenerator],
  ]) {
    const expected = normalizedComparisonExpectedLiterals(source)
    assert.ok(expected.length > 0, `${label}: no normalized comparison literals were audited`)
    for (const literal of expected) {
      assert.doesNotMatch(literal, /[\s()]/, `${label}: normalized comparison expected literal still contains stripped characters: ${literal}`)
    }
  }
})

test('privileged held-payout RPCs explicitly revoke PUBLIC and client-role execution', () => {
  const routines = [
    [schemaMigration, 'public.refund_service_discount_after_payment(uuid, text)'],
    [schemaMigration, 'public.set_held_order_refund_state(uuid, text, text, text, text, text, jsonb)'],
    [schemaMigration, 'public.finalize_held_settlement_refund(uuid, text, text, text)'],
    [schemaMigration, 'public.finalize_held_order_payout(uuid, text, text)'],
    [disputeMigration, 'public.claim_held_dispute_resolution(text, text, text, text, text, text)'],
    [disputeMigration, 'public.complete_held_dispute_resolution(text, uuid, jsonb)'],
    [disputeMigration, 'public.fail_held_dispute_resolution(text, text)'],
  ]

  for (const [source, signature] of routines) {
    const revoke = `revoke all on function ${signature.toLowerCase()} from public, anon, authenticated`
    assert.ok(source.toLowerCase().includes(revoke), `missing client-role revoke for ${signature}`)
  }
  for (const signature of [
    'public.held_chargeback_restore_authorized(uuid)',
    'public.held_chargeback_blocks_release(uuid)',
    'public.assert_held_order_release_allowed(uuid)',
    'public.claim_held_order_release(uuid, text, text, text)',
    'public.guard_held_chargeback_release_mutation()',
     'public.lock_held_charge_for_dispute(text, text, text, boolean)',
     'public.claim_held_dispute_resolution(text, text, text, text, text, text)',
     'public.claim_held_chargeback_reversal_attempt(uuid, text, text)',
    'public.record_held_chargeback_reversal_attempt(uuid, text, integer, text, text, text)',
    'public.record_held_connect_chargeback_reversal(uuid, text, text, text, text, integer)',
  ]) {
    const normalized = signature.toLowerCase()
    assert.ok(chargebackLockMigration.toLowerCase().includes(`revoke all on function ${normalized} from public, anon, authenticated`), `missing client-role revoke for ${signature}`)
    assert.ok(chargebackLockMigration.toLowerCase().includes(`grant execute on function ${normalized} to service_role`), `missing service-role grant for ${signature}`)
  }
})

test('chargeback forward migration is additive, locks before reversal, and guards settlement writes', () => {
  assert.match(chargebackLockMigration, /ALTER TABLE public\.settlement_ledger\s+ADD COLUMN IF NOT EXISTS chargeback_reversal_status/i)
  assert.match(chargebackLockMigration, /CREATE TABLE IF NOT EXISTS public\.settlement_dispute_reversal_attempts/i)
  assert.match(chargebackLockMigration, /state text NOT NULL CHECK \(state IN \('processing', 'uncertain', 'failed', 'succeeded'\)\)/i)
  assert.match(chargebackLockMigration, /ALTER TABLE public\.settlement_dispute_reversal_attempts ENABLE ROW LEVEL SECURITY/i)
  assert.match(chargebackLockMigration, /REVOKE ALL ON TABLE public\.settlement_dispute_reversal_attempts FROM PUBLIC, anon, authenticated/i)
  assert.match(chargebackLockMigration, /GRANT ALL ON TABLE public\.settlement_dispute_reversal_attempts TO service_role/i)
  assert.match(chargebackLockMigration, /FOR UPDATE[\s\S]*?UPDATE public\.settlement_ledger[\s\S]*?UPDATE public\.orders/)
  assert.match(chargebackLockMigration, /CREATE TRIGGER held_chargeback_blocks_order_release/)
  assert.match(chargebackLockMigration, /CREATE TRIGGER held_chargeback_blocks_ledger_release/)
  assert.match(chargebackLockMigration, /p_reversal_amount IS DISTINCT FROM v_ledger\.amount_cents/)
  assert.match(chargebackLockMigration, /event\.event_type = 'charge\.dispute\.closed' AND event\.status IN \('won', 'warning_closed'\)/)
  assert.match(chargebackLockMigration, /event\.event_type = 'charge\.dispute\.updated' AND event\.status = 'prevented'/)
  assert.match(chargebackLockMigration, /CREATE OR REPLACE FUNCTION public\.claim_held_dispute_resolution\(/)
  assert.match(chargebackLockMigration, /attempt\.state IN \('processing', 'uncertain'\)/)
  assert.match(chargebackLockMigration, /v_attempt\.created_at < now\(\) - interval '23 hours'/)
  assert.match(chargebackLockMigration, /'status', 'manual_review'/)
  assert.match(chargebackLockMigration, /SET state = 'processing', updated_at = now\(\)[\s\S]*?v_attempt\.idempotency_key/)
  assert.match(chargebackLockMigration, /SET state = 'succeeded', reversal_id = p_reversal_id, error = NULL/)
  assert.match(chargebackLockMigration, /v_attempt\.state IN \('processing', 'uncertain', 'failed'\)/)
  assert.match(chargebackLockMigration, /WHEN p_state = 'uncertain' THEN 'uncertain'/)
  assert.match(chargebackLockMigration, /v_event\.event_type = 'charge\.dispute\.closed' AND v_event\.status IN \('won', 'warning_closed'\)/)
  assert.match(chargebackLockMigration, /v_event\.event_type = 'charge\.dispute\.updated' AND v_event\.status = 'prevented'/)
  assert.doesNotMatch(chargebackLockMigration, /DROP\s+(?:TABLE|COLUMN|CONSTRAINT)|DELETE\s+FROM|TRUNCATE\s+/i)
  assert.doesNotMatch(chargebackLockMigration, /orders_status_check/i)
})

test('chargeback reversal completion is scoped to the current dispute and transfer, not generic refund reversals', () => {
  const lockStart = chargebackLockMigration.indexOf('CREATE OR REPLACE FUNCTION public.lock_held_charge_for_dispute(')
  const lockEnd = chargebackLockMigration.indexOf('$function_body$;', lockStart)
  const lockFunction = chargebackLockMigration.slice(lockStart, lockEnd)
  const claimStart = chargebackLockMigration.indexOf('CREATE OR REPLACE FUNCTION public.claim_held_chargeback_reversal_attempt(')
  const claimEnd = chargebackLockMigration.indexOf('$function_body$;', claimStart)
  const claimFunction = chargebackLockMigration.slice(claimStart, claimEnd)
  const recordStart = chargebackLockMigration.indexOf('CREATE OR REPLACE FUNCTION public.record_held_chargeback_reversal_attempt(')
  const recordEnd = chargebackLockMigration.indexOf('$function_body$;', recordStart)
  const recordFunction = chargebackLockMigration.slice(recordStart, recordEnd)
  const connectStart = chargebackLockMigration.indexOf('CREATE OR REPLACE FUNCTION public.record_held_connect_chargeback_reversal(')
  const connectEnd = chargebackLockMigration.indexOf('$function_body$;', connectStart)
  const connectFunction = chargebackLockMigration.slice(connectStart, connectEnd)

  for (const [name, start, end] of [
    ['lock', lockStart, lockEnd], ['claim', claimStart, claimEnd],
    ['record', recordStart, recordEnd], ['Connect record', connectStart, connectEnd],
  ]) assert.ok(start >= 0 && end > start, `${name} routine must be present`)

  assert.match(lockFunction, /attempt\.dispute_id = p_dispute_id[\s\S]*?attempt\.ledger_id = v_ledger\.id[\s\S]*?attempt\.transfer_id = v_ledger\.transfer_id[\s\S]*?attempt\.state = 'succeeded'/)
  assert.match(lockFunction, /v_ledger\.state IN \('held', 'release_pending', 'chargeback'\)/)
  assert.doesNotMatch(lockFunction, /v_ledger\.transfer_reversal_id\s+IS\s+NOT\s+NULL/)
  assert.match(claimFunction, /attempt_no DESC LIMIT 1 FOR UPDATE/)
  assert.match(claimFunction, /transfer_id = v_ledger\.transfer_id[\s\S]*?v_attempt\.state = 'succeeded'[\s\S]*?v_attempt\.reversal_id/)
  assert.doesNotMatch(claimFunction, /v_ledger\.transfer_reversal_id\s+IS\s+NOT\s+NULL/)
  assert.doesNotMatch(recordFunction, /SET\s+transfer_reversal_id\s*=/i)
  assert.match(connectFunction, /transfer_id = p_transfer_id[\s\S]*?v_attempt\.state = 'succeeded'/)
  assert.match(connectFunction, /held-chargeback-observed-/)
  assert.doesNotMatch(connectFunction, /v_ledger\.transfer_reversal_id\s+IS\s+NOT\s+NULL/)
  assert.doesNotMatch(connectFunction, /SET\s+state = 'chargeback',\s*transfer_reversal_id\s*=/i)
})

test('status expansion only replaces the verified original check or leaves the expanded check intact', () => {
  assert.match(statusMigration, /DO \$held_payouts_expand_orders_status\$/)
  assert.match(statusMigration, /regexp_replace\(lower\(v_constraint_definition\), '\[\[:space:\]\(\)\]', '', 'g'\)/)
  assert.match(statusMigration, /regexp_replace\(lower\(v_expanded_definition\), '\[\[:space:\]\(\)\]', '', 'g'\)/)
  assert.match(statusMigration, /regexp_replace\(lower\(v_legacy_definition\), '\[\[:space:\]\(\)\]', '', 'g'\)/)
  assert.match(statusMigration, /DROP CONSTRAINT orders_status_check/)
  assert.match(statusMigration, /ADD CONSTRAINT orders_status_check[\s\S]*?NOT VALID/)
  assert.doesNotMatch(statusMigration, /DROP CONSTRAINT IF EXISTS/)
})

test('refund status check is preserved when matching and never dropped or narrowed', () => {
  const verifiedLiveDefinition = "CHECK ((refund_status = ANY (ARRAY['none'::text, 'pending'::text, 'reconciliation_required'::text, 'refunded'::text])))"
  const normalizedLiveDefinition = verifiedLiveDefinition.toLowerCase().replace(/[\s()]/g, '')

  assert.match(schemaMigration, /DO \$held_payouts_refund_status_constraint\$/)
  assert.match(schemaMigration, /regexp_replace\(lower\(v_constraint_definition\), '\[\[:space:\]\(\)\]', '', 'g'\)/)
  assert.match(schemaMigration, /checkrefund_status=anyarray\[''none''::text,''pending''::text,''reconciliation_required''::text,''refunded''::text\]/)
  assert.match(schemaMigration, /orders_refund_status_check[\s\S]*?CHECK \(refund_status IN \('none', 'pending', 'reconciliation_required', 'refunded'\)\)/)
  assert.doesNotMatch(schemaMigration, /DROP CONSTRAINT[^;]*orders_refund_status_check/i)
  assert.equal(normalizedLiveDefinition, "checkrefund_status=anyarray['none'::text,'pending'::text,'reconciliation_required'::text,'refunded'::text]")
})

test('non-repeatable DDL is guarded and existing function definitions are not replaced', () => {
  assert.doesNotMatch(schemaMigration, /CREATE OR REPLACE FUNCTION/i)
  for (const signature of [
    'public.audit_order_trust_discount_status_change()',
    'public.refund_service_discount_after_payment(uuid, text)',
    'public.set_held_order_refund_state(uuid, text, text, text, text, text, jsonb)',
    'public.finalize_held_settlement_refund(uuid, text, text, text)',
    'public.finalize_held_order_payout(uuid, text, text)',
  ]) {
    assert.ok(schemaMigration.includes(`to_regprocedure('${signature}')`), `missing guard for ${signature}`)
  }
  assert.match(schemaMigration, /DO \$held_payouts_audit_trigger\$/)
  assert.match(schemaMigration, /DO \$held_payouts_refunds_read_policy\$/)
  assert.match(schemaMigration, /DO \$held_payouts_ledger_read_policy\$/)
  assert.match(schemaMigration, /CREATE TABLE IF NOT EXISTS public\.settlement_ledger/i)
  assert.match(schemaMigration, /CREATE INDEX IF NOT EXISTS settlement_ledger_order_idx/i)
})

test('every settlement CHECK constraint has an explicit deterministic name', () => {
  for (const constraintName of [
    'settlement_ledger_amount_cents_check',
    'settlement_ledger_original_amount_cents_check',
    'settlement_ledger_seller_reversed_cents_check',
    'settlement_ledger_gross_amount_cents_check',
    'settlement_ledger_buyer_fee_cents_check',
    'settlement_ledger_buyer_refunded_cents_check',
    'settlement_ledger_platform_fee_cents_check',
    'settlement_ledger_payout_attempt_check',
    'settlement_ledger_gross_refunded_cents_check',
    'settlement_ledger_state_check',
    'settlement_ledger_actor_check',
    'settlement_refunds_amount_cents_check',
    'settlement_refunds_seller_reversal_amount_cents_check',
    'settlement_refunds_state_check',
    'orders_refund_status_check',
    'orders_fulfilment_type_check',
  ]) {
    const namedConstraint = new RegExp(`CONSTRAINT\\s+${constraintName}\\s+CHECK\\s*\\(`, 'i')
    assert.match(schemaMigration, namedConstraint, `missing explicit CHECK name ${constraintName}`)
  }
  const withoutNamedChecks = schemaMigration.replace(/\bCONSTRAINT\s+[a-z_]+\s+CHECK\s*\(/gi, '')
  assert.doesNotMatch(withoutNamedChecks, /\bcheck\s*\(/i)
})

test('custom-order acceptance has a new-migration-only rollback bundle', () => {
  assert.ok(customOrderDryRun.includes(customOrderAcceptanceMigration.trimEnd()))
  assert.match(customOrderDryRun, /^-- Rollback-only[\s\S]*?\nBEGIN;\n\nSET LOCAL lock_timeout = '3s';\n\nSET LOCAL statement_timeout = '60s';/)
  assert.match(customOrderDryRun, /DRY RUN OK: validated custom-order acceptance, item-scoped settlement keys, release-batch identity, basket-line finalization and seller-reward idempotency, single-item and basket refund provider gates, pending external-refund settlement locks, typed basket-item dispute schema\/index, and restricted service-role RPCs/)
  assert.match(customOrderDryRun, /DRY RUN FAILED/)
  assert.doesNotMatch(customOrderDryRun, /^\s*COMMIT\s*;/im)
  for (const priorMigration of [statusMigration, schemaMigration, disputeMigration, externalRefundMigration]) {
    assert.equal(customOrderDryRun.includes(priorMigration.trimEnd()), false)
  }
  assert.match(customOrderDryRunGenerator, /20261204190000_held_payout_extensions\.sql/)
  assert.match(customOrderDryRunGenerator, /custom_order_acceptance_pair_check/)
  assert.match(customOrderDryRunGenerator, /reject_custom_order_terms_snapshot_mutation/)
  assert.match(customOrderDryRunGenerator, /raise_held_basket_item_dispute/)
  assert.match(customOrderDryRunGenerator, /claim_held_order_line_release/)
  assert.match(customOrderDryRunGenerator, /settlement_ledger_order_line_order_fkey/)
  assert.match(customOrderDryRunGenerator, /settlement_ledger_release_batch_key_check/)
  for (const contract of [
    'settlement_basket_line_finalizations',
    'settlement_basket_order_finalizations',
    'settlement_basket_one_reward_per_seller',
    'finalize_held_basket_line_payout(uuid, uuid, text, text, text)',
    'basket payout finalization tables are missing or do not have RLS enabled',
    'basket payout finalization table privileges are unexpected',
    'one-reward-per-seller unique index is missing or mismatched',
    'basket line payout finalization RPC definition, search_path, or grants are unexpected',
    'external-refund lock table is missing, has RLS disabled, or has mismatched columns',
    'pending external-refund settlement guard triggers are missing or disabled',
    'pending external-refund observation RPC definition, search_path, or grants are unexpected',
  ]) {
    assert.ok(customOrderDryRunGenerator.includes(contract), `dry-run generator does not validate ${contract}`)
    assert.ok(customOrderDryRun.includes(contract), `generated rollback bundle does not validate ${contract}`)
  }
})

test('custom-order acceptance migration validates and freezes the exact accepted proposal', () => {
  assert.match(customOrderAcceptanceMigration, /orders_custom_order_acceptance_pair_check/)
  assert.match(customOrderAcceptanceMigration, /custom_order_acceptance_snapshot_does_not_match_proposal/)
  assert.match(customOrderAcceptanceMigration, /custom_order_accepted_terms_are_immutable/)
  assert.match(customOrderAcceptanceMigration, /NEW\.buyer_id IS DISTINCT FROM OLD\.buyer_id/)
  assert.match(customOrderAcceptanceMigration, /NEW\.seller_id IS DISTINCT FROM OLD\.seller_id/)
  assert.match(customOrderAcceptanceMigration, /NEW\.amount IS DISTINCT FROM OLD\.amount/)
  assert.match(customOrderAcceptanceMigration, /NEW\.currency IS DISTINCT FROM OLD\.currency/)
  assert.match(customOrderAcceptanceMigration, /NEW\.notes IS DISTINCT FROM OLD\.notes/)
  for (const column of ['type', 'payment_gateway', 'payment_amount_cents', 'fulfilment_type', 'review_extended']) {
    assert.match(customOrderAcceptanceMigration, new RegExp(`NEW\\.${column} IS DISTINCT FROM OLD\\.${column}`))
    assert.match(customOrderAcceptanceMigration, new RegExp(`currency, type, payment_gateway, payment_amount_cents, fulfilment_type, review_extended`))
  }
  assert.match(customOrderAcceptanceMigration, /REVOKE ALL ON FUNCTION public\.reject_custom_order_terms_snapshot_mutation\(\) FROM PUBLIC, anon, authenticated/)
  assert.match(customOrderAcceptanceMigration, /GRANT EXECUTE ON FUNCTION public\.reject_custom_order_terms_snapshot_mutation\(\) TO service_role/)
  assert.doesNotMatch(customOrderAcceptanceMigration, /CREATE OR REPLACE FUNCTION/i)
  assert.doesNotMatch(customOrderAcceptanceMigration, /DROP\s+(?:TABLE|COLUMN|CONSTRAINT)/i)
})

test('custom-order acceptance guard supports legacy v1 and new v2 fee snapshots and freezes fee columns', () => {
  assert.match(customOrderFeeAcceptanceMigration, /CREATE OR REPLACE FUNCTION public\.reject_custom_order_terms_snapshot_mutation\(\)/i)
  assert.match(customOrderFeeAcceptanceMigration, /v_snapshot->>'version' = '1'/)
  assert.match(customOrderFeeAcceptanceMigration, /v_snapshot->>'fee_rate_bps' IS DISTINCT FROM '800'/)
  assert.match(customOrderFeeAcceptanceMigration, /v_snapshot->>'version' = '2'/)
  assert.match(customOrderFeeAcceptanceMigration, /round\(v_amount_cents::numeric \* 500 \/ 10000\)::bigint/)
  assert.match(customOrderFeeAcceptanceMigration, /payment_amount_cents IS DISTINCT FROM \(v_amount_cents \+ v_buyer_fee_cents\)/)
  assert.match(customOrderFeeAcceptanceMigration, /NEW\.fee_policy_version IS DISTINCT FROM 'marketplace-fixed-5x5-v1'/)
  for (const column of [
    'item_subtotal_cents', 'buyer_fee_cents', 'seller_fee_cents', 'seller_payout_cents',
    'buyer_fee_rate_bps', 'seller_fee_rate_bps', 'fee_policy_version',
  ]) {
    assert.match(customOrderFeeAcceptanceMigration, new RegExp(`NEW\\.${column} IS DISTINCT FROM OLD\\.${column}`))
    assert.match(customOrderFeeAcceptanceMigration, new RegExp(`\\b${column}\\b`))
  }
  assert.match(customOrderFeeAcceptanceMigration, /BEFORE UPDATE OF[\s\S]*?item_subtotal_cents[\s\S]*?fee_policy_version/i)
  assert.match(customOrderFeeAcceptanceMigration, /REVOKE ALL ON FUNCTION public\.reject_custom_order_terms_snapshot_mutation\(\) FROM PUBLIC, anon, authenticated/i)
  assert.match(customOrderFeeAcceptanceMigration, /GRANT EXECUTE ON FUNCTION public\.reject_custom_order_terms_snapshot_mutation\(\) TO service_role/i)
  assert.doesNotMatch(customOrderFeeAcceptanceMigration, /DROP\s+(?:TABLE|COLUMN|CONSTRAINT)/i)
})

test('basket item dispute and release RPCs are line-scoped and service-role-only', () => {
  assert.match(customOrderAcceptanceMigration, /ALTER TABLE public\.disputes\s+ADD COLUMN IF NOT EXISTS order_item_id uuid;/i)
  assert.match(customOrderAcceptanceMigration, /ADD CONSTRAINT disputes_order_id_order_item_id_fkey\s+FOREIGN KEY \(order_id, order_item_id\)\s+REFERENCES public\.order_items\(order_id, id\) ON DELETE RESTRICT/i)
  assert.match(customOrderAcceptanceMigration, /ADD CONSTRAINT settlement_ledger_order_line_order_fkey\s+FOREIGN KEY \(order_id, order_line_id\)\s+REFERENCES public\.order_items\(order_id, id\) ON DELETE RESTRICT/i)
  assert.match(customOrderAcceptanceMigration, /settlement_ledger_release_batch_key_check[\s\S]*?CHECK \(\s*release_batch_key IS NULL\s+OR \(release_batch_key = btrim\(release_batch_key\) AND length\(release_batch_key\) BETWEEN 1 AND 64\)\s*\) NOT VALID/i)
  assert.match(customOrderAcceptanceMigration, /c\.confupdtype = 'a'[\s\S]*?c\.confmatchtype = 's'/)
  assert.match(customOrderAcceptanceMigration, /evidence_urls,\s*status\s*\)[\s\S]*?ARRAY\[\]::text\[\],\s*'open'/i)
  assert.match(customOrderAcceptanceMigration, /disputes_one_open_per_basket_item[\s\S]*WHERE order_item_id IS NOT NULL AND closed_at IS NULL/i)
  assert.match(customOrderAcceptanceMigration, /regexp_replace\(lower\(v_definition\), '\[\[:space:\]\(\)\]', '', 'g'\) NOT LIKE '%onpublic\.disputesusingbtreeorder_item_idwhereorder_item_idisnotnullandclosed_atisnull%'/)
  assert.equal((customOrderAcceptanceMigration.match(/NOTIFY pgrst, 'reload schema';/g) ?? []).length, 1)
  assert.ok(customOrderAcceptanceMigration.lastIndexOf("NOTIFY pgrst, 'reload schema';") > customOrderAcceptanceMigration.indexOf('$held_payout_extensions_release_rpc$;'))
  for (const { name, signature, returnType, guard } of [
    { name: 'raise_held_basket_item_dispute', signature: 'uuid, uuid, text', returnType: 'uuid', guard: 'basket_item_not_disputable' },
    { name: 'claim_held_order_line_release', signature: 'uuid, uuid, text, text, text, text', returnType: 'boolean', guard: 'unresolved_basket_item_dispute_blocks_release' },
    { name: 'finalize_held_basket_line_payout', signature: 'uuid, uuid, text, text, text', returnType: 'boolean', guard: 'complete_order' },
  ]) {
    const start = customOrderAcceptanceMigration.indexOf(`CREATE FUNCTION public.${name}(`)
    const end = customOrderAcceptanceMigration.indexOf('$function_body$;', start)
    const block = customOrderAcceptanceMigration.slice(start, end)
    assert.ok(start >= 0 && end > start, `missing function body for ${name}`)
    assert.match(block, new RegExp(`\\) RETURNS ${returnType}`, 'i'))
    assert.match(block, new RegExp(guard))
    assert.match(customOrderAcceptanceMigration, new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\(${signature.replaceAll(', ', ', ')}\\) FROM PUBLIC, anon, authenticated`, 'i'))
    assert.match(customOrderAcceptanceMigration, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\(${signature.replaceAll(', ', ', ')}\\) TO service_role`, 'i'))
    assert.match(block, /SECURITY DEFINER/)
    assert.match(block, /SET search_path = public, pg_temp/)
  }
  const releaseFunctionStart = customOrderAcceptanceMigration.indexOf('CREATE FUNCTION public.claim_held_order_line_release(')
  const releaseFunctionEnd = customOrderAcceptanceMigration.indexOf('$function_body$;', releaseFunctionStart)
  const releaseFunction = customOrderAcceptanceMigration.slice(releaseFunctionStart, releaseFunctionEnd)
  assert.match(releaseFunction, /state = 'held' AND payout_id IS NULL/)
  assert.match(releaseFunction, /p_actor IS NULL/)
  assert.match(releaseFunction, /state IN \('held', 'release_pending'\) AND payout_id IS NULL/)
  assert.match(releaseFunction, /p_release_batch_key text/)
  assert.match(releaseFunction, /release_batch_key = p_release_batch_key/)
  assert.match(releaseFunction, /v_order\.status IN \('delivered', 'paid_held', 'disputed', 'payout_failed'\)/)
  assert.match(releaseFunction, /v_item\.delivery_status IS NULL\s+OR\s*\(/)

  const lineFinalizerStart = customOrderAcceptanceMigration.indexOf('CREATE FUNCTION public.finalize_held_basket_line_payout(')
  const lineFinalizerEnd = customOrderAcceptanceMigration.indexOf('$function_body$;', lineFinalizerStart)
  const lineFinalizer = customOrderAcceptanceMigration.slice(lineFinalizerStart, lineFinalizerEnd)
  assert.ok(lineFinalizerStart >= 0 && lineFinalizerEnd > lineFinalizerStart)
  assert.match(customOrderAcceptanceMigration, /settlement_basket_one_reward_per_seller/)
  assert.match(customOrderAcceptanceMigration, /settlement_basket_order_finalizations/)
  assert.match(lineFinalizer, /PERFORM public\.issue_trust\([\s\S]*?'complete_order'/)
  assert.match(lineFinalizer, /NOT EXISTS \([\s\S]*prior\.reward_issued_at IS NOT NULL/)
  assert.match(lineFinalizer, /state NOT IN \('released', 'refunded', 'reversed'\)/)
  assert.match(lineFinalizer, /v_item\.delivery_status IS NULL\s+OR\s*\(/)
  assert.match(lineFinalizer, /v_order\.status IS DISTINCT FROM 'release_pending'/)
  assert.match(lineFinalizer, /public\.assert_held_order_release_allowed\(p_order_id\) IS DISTINCT FROM true/)
  assert.match(lineFinalizer, /count\(ledger\.id\) <> 1/)
  assert.match(lineFinalizer, /d\.closed_at IS NULL[\s\S]*?d\.resolved_in_favour_of IS DISTINCT FROM 'seller'/)
  assert.match(lineFinalizer, /WHERE id = p_order_id AND status = 'release_pending'\s+RETURNING id INTO v_parent_updated/)
  assert.match(lineFinalizer, /basket_order_all_lines_finalized/)
})

test('basket refund RPCs enforce untouched full-line amounts and service-role-only access', () => {
  const expectedRoutines = [
    {
      name: 'claim_held_basket_line_refund',
      signature: 'uuid, integer, text, text',
      returnType: 'jsonb',
      guards: [
        'basket_refund_must_equal_full_line_total_including_buyer_fee',
        'v_ledger.gross_amount_cents::bigint IS DISTINCT FROM v_item.subtotal_cents::bigint',
        'v_ledger.buyer_fee_cents::bigint IS DISTINCT FROM coalesce(v_item.buyer_fee_cents, 0)::bigint',
        "v_ledger.state IS DISTINCT FROM 'held'",
        "v_order.status NOT IN ('paid_held', 'release_pending')",
        'v_ledger.buyer_refunded_cents <> 0 OR v_ledger.gross_refunded_cents <> 0',
        'd.order_item_id IS NULL OR d.order_item_id = v_item.id',
      ],
    },
    {
      name: 'assert_held_basket_line_refund_allowed',
      signature: 'uuid',
      returnType: 'boolean',
      guards: [
        'v_ledger.gross_amount_cents::bigint IS DISTINCT FROM v_item.subtotal_cents::bigint',
        'v_ledger.buyer_fee_cents::bigint IS DISTINCT FROM coalesce(v_item.buyer_fee_cents, 0)::bigint',
        "v_order.status IS DISTINCT FROM 'refund_pending'",
        "v_refund.state IS DISTINCT FROM 'reversal_succeeded'",
        'v_refund.amount_cents::bigint <> v_ledger.gross_amount_cents::bigint + v_ledger.buyer_fee_cents::bigint',
        'd.order_item_id IS NULL OR d.order_item_id = v_item.id',
      ],
    },
    {
      name: 'finalize_held_basket_line_refund',
      signature: 'uuid, text, text, text',
      returnType: 'text',
      guards: [
        "state = 'refunded'",
        'v_ledger.gross_amount_cents::bigint IS DISTINCT FROM v_item.subtotal_cents::bigint',
        'v_ledger.buyer_fee_cents::bigint IS DISTINCT FROM coalesce(v_item.buyer_fee_cents, 0)::bigint',
        'v_item_count > 0 AND v_bad_line_count = 0',
        'count(ledger.id) <> 1',
        'settlement_basket_order_finalizations',
      ],
    },
  ]

  for (const routine of expectedRoutines) {
    const start = customOrderAcceptanceMigration.indexOf(`CREATE FUNCTION public.${routine.name}(`)
    const end = customOrderAcceptanceMigration.indexOf('$function_body$;', start)
    const block = customOrderAcceptanceMigration.slice(start, end)
    assert.ok(start >= 0 && end > start, `missing function body for ${routine.name}`)
    assert.match(block, new RegExp(`\\) RETURNS ${routine.returnType}`, 'i'))
    assert.match(block, /SECURITY DEFINER/)
    assert.match(block, /SET search_path = public, pg_temp/)
    for (const guard of routine.guards) assert.ok(block.includes(guard), `${routine.name} does not enforce ${guard}`)
    assert.match(customOrderAcceptanceMigration, new RegExp(`REVOKE ALL ON FUNCTION public\\.${routine.name}\\(${routine.signature}\\) FROM PUBLIC, anon, authenticated`, 'i'))
    assert.match(customOrderAcceptanceMigration, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${routine.name}\\(${routine.signature}\\) TO service_role`, 'i'))
  }

  for (const contract of [
    'basket_refund_must_equal_full_line_total_including_buyer_fee',
    'basket_refund_reconciliation_or_dispute_blocks_provider_refund',
    'basket_line_full_refund_succeeded',
  ]) {
    assert.ok(customOrderDryRun.includes(contract), `generated new-migration-only bundle omits ${contract}`)
  }
})

test('single-item refund provider gate locks and revalidates the current request', () => {
  const start = customOrderAcceptanceMigration.indexOf('CREATE FUNCTION public.assert_held_single_item_refund_allowed(')
  const end = customOrderAcceptanceMigration.indexOf('$function_body$;', start)
  const body = customOrderAcceptanceMigration.slice(start, end)

  assert.ok(start >= 0 && end > start, 'single-item provider gate function body is present')
  assert.match(body, /v_order\.status IS DISTINCT FROM 'refund_pending'/)
  assert.match(body, /v_refund\.state IS DISTINCT FROM 'reversal_succeeded'/)
  assert.match(body, /v_refund\.amount_cents::bigint IS DISTINCT FROM v_buyer_total/)
  assert.match(body, /v_refund\.seller_reversal_amount_cents::bigint IS DISTINCT FROM v_seller_reversal/)
  assert.match(body, /other_refund\.id <> p_refund_request_id/)
  assert.match(body, /settlement_unallocated_refund_resolutions/)
  assert.match(customOrderAcceptanceMigration, /REVOKE ALL ON FUNCTION public\.assert_held_single_item_refund_allowed\(uuid\) FROM PUBLIC, anon, authenticated/)
  assert.match(customOrderAcceptanceMigration, /GRANT EXECUTE ON FUNCTION public\.assert_held_single_item_refund_allowed\(uuid\) TO service_role/)
  assert.ok(customOrderDryRun.includes('single_item_refund_reconciliation_or_dispute_blocks_provider_refund'))
  assert.ok(customOrderDryRunGenerator.includes('assert_held_single_item_refund_allowed(uuid)'))
})

test('pending external refunds create a durable service-role settlement lock', () => {
  assert.match(customOrderAcceptanceMigration, /CREATE TABLE IF NOT EXISTS public\.settlement_external_refund_status/)
  assert.match(customOrderAcceptanceMigration, /provider_status IN \('pending', 'requires_action', 'succeeded', 'failed', 'canceled'\)/)
  assert.match(customOrderAcceptanceMigration, /ENABLE ROW LEVEL SECURITY/)
  assert.match(customOrderAcceptanceMigration, /REVOKE ALL ON TABLE public\.settlement_external_refund_status FROM PUBLIC, anon, authenticated/)
  assert.match(customOrderAcceptanceMigration, /CREATE FUNCTION public\.has_pending_held_external_refund\(p_order_id uuid\)/)
  assert.match(customOrderAcceptanceMigration, /provider_status IN \('pending', 'requires_action'\)/)
  assert.match(customOrderAcceptanceMigration, /CREATE FUNCTION public\.observe_pending_held_external_refund\(/)
  assert.match(customOrderAcceptanceMigration, /CREATE FUNCTION public\.close_pending_held_external_refund\(/)
  assert.match(customOrderAcceptanceMigration, /CREATE FUNCTION public\.complete_pending_held_external_refund\(/)
  assert.match(customOrderAcceptanceMigration, /PERFORM 1 FROM public\.orders WHERE id = v_order_id FOR UPDATE/)
  assert.match(customOrderAcceptanceMigration, /pending_external_held_refund_blocks_settlement_mutation/)
  assert.match(customOrderAcceptanceMigration, /BEFORE UPDATE OF status, refund_status ON public\.orders/)
  assert.match(customOrderAcceptanceMigration, /BEFORE UPDATE OF state, payout_id ON public\.settlement_ledger/)
  assert.match(customOrderAcceptanceMigration, /BEFORE INSERT OR UPDATE ON public\.settlement_refunds/)
  assert.match(customOrderAcceptanceMigration, /BEFORE UPDATE OF state ON public\.settlement_unallocated_refund_resolutions/)
  assert.match(customOrderAcceptanceMigration, /OR public\.has_pending_held_external_refund\(p_order_id\)/)
  assert.match(customOrderAcceptanceMigration, /OR public\.has_pending_held_external_refund\(v_order_id\)/)
  for (const routine of [
    'public.has_pending_held_external_refund(uuid)',
    'public.guard_held_external_refund_lock()',
    'public.observe_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, text, jsonb)',
    'public.close_pending_held_external_refund(text, text, text, jsonb)',
    'public.complete_pending_held_external_refund(text, text, uuid, integer, text, timestamptz, text, jsonb, text)',
  ]) {
    assert.ok(customOrderAcceptanceMigration.toLowerCase().includes(`revoke all on function ${routine.toLowerCase()} from public, anon, authenticated`), `${routine} is callable by a client role`)
    assert.ok(customOrderAcceptanceMigration.toLowerCase().includes(`grant execute on function ${routine.toLowerCase()} to service_role`), `${routine} is not granted to service_role`)
  }
  for (const contract of [
    'settlement_external_refund_status',
    'guard_held_external_refund_lock()',
    'pending_external_held_refund_blocks_settlement_mutation',
    'close_pending_held_external_refund(text, text, text, jsonb)',
    'complete_pending_held_external_refund',
  ]) {
    assert.ok(customOrderDryRunGenerator.includes(contract), `dry-run generator does not validate ${contract}`)
    assert.ok(customOrderDryRun.includes(contract), `generated rollback bundle does not validate ${contract}`)
  }
})

test('every INSERT in the held-payout migration PL/pgSQL bodies has matching columns and values', () => {
  const { functions, anonymousBlocks } = extractPlpgsqlBodies(customOrderAcceptanceMigration)
  const sourceFunctionCount = (customOrderAcceptanceMigration.match(/\bCREATE\s+FUNCTION\s+public\./gi) ?? []).length
  assert.ok(sourceFunctionCount > 0, 'migration contains no CREATE FUNCTION bodies to inspect')
  assert.equal(functions.length, sourceFunctionCount, 'all embedded function bodies must be extracted')
  assert.ok(anonymousBlocks.length > 0, 'migration contains no anonymous PL/pgSQL blocks to inspect')

  let checkedInserts = 0
  for (const block of [...functions, ...anonymousBlocks]) {
    const masked = maskSqlCommentsAndLiterals(block.source)
    const insertPattern = /\bINSERT\s+INTO\s+([a-z_][\w$]*(?:\.[a-z_][\w$]*)*)/gi
    for (const match of masked.matchAll(insertPattern)) {
      const line = block.source.slice(0, match.index).split('\n').length
      const location = `${block.label}, line ${line}, table ${match[1]}`
      let cursor = skipSqlWhitespace(masked, match.index + match[0].length)
      assert.equal(masked[cursor], '(', `${location}: INSERT must list its target columns`)

      const columns = readSqlParenthesizedList(masked, cursor)
      assert.ok(columns.entries.length > 0 && columns.entries.every(Boolean), `${location}: empty target column list`)
      cursor = skipSqlWhitespace(masked, columns.end)
      const valuesKeyword = /^VALUES\b/i.exec(masked.slice(cursor))
      assert.ok(valuesKeyword, `${location}: expected an explicit VALUES clause after the target columns`)
      cursor = skipSqlWhitespace(masked, cursor + valuesKeyword[0].length)

      let rows = 0
      while (masked[cursor] === '(') {
        const values = readSqlParenthesizedList(masked, cursor)
        assert.equal(
          values.entries.length,
          columns.entries.length,
          `${location}: ${columns.entries.length} target columns but ${values.entries.length} values in row ${rows + 1}`,
        )
        rows += 1
        cursor = skipSqlWhitespace(masked, values.end)
        if (masked[cursor] !== ',') break
        const next = skipSqlWhitespace(masked, cursor + 1)
        if (masked[next] !== '(') break
        cursor = next
      }

      assert.ok(rows > 0, `${location}: VALUES must contain at least one parenthesized row`)
      checkedInserts += 1
    }
  }

  const sourceInsertCount = (customOrderAcceptanceMigration.match(/\bINSERT\s+INTO\b/gi) ?? []).length
  assert.ok(checkedInserts > 0, 'migration has no INSERT statements in its PL/pgSQL bodies')
  assert.equal(checkedInserts, sourceInsertCount, 'every migration INSERT must be covered by the PL/pgSQL-body check')
})
