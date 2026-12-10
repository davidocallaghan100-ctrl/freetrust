/** Server-only encryption for customer address data sent to CJ after payment. */
import 'server-only'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export type CjShippingRecipient = {
  name: string
  address1: string
  address2: string
  city: string
  province: string
  county: string
  postalCode: string
  countryCode: 'IE'
  phone: string
  email: string
}

function encryptionKey(): Buffer {
  const raw = process.env.CJ_RECIPIENT_ENCRYPTION_KEY?.trim()
  if (!raw) throw new Error('CJ recipient encryption is not configured')

  let key: Buffer
  if (/^[a-f0-9]{64}$/i.test(raw)) {
    key = Buffer.from(raw, 'hex')
  } else {
    try {
      key = Buffer.from(raw, 'base64')
    } catch {
      throw new Error('CJ recipient encryption key is invalid')
    }
  }
  if (key.length !== 32) throw new Error('CJ recipient encryption key is invalid')
  return key
}

/** Lets checkout stay closed unless the configured key can actually encrypt recipient data. */
export function isCjRecipientEncryptionConfigured(): boolean {
  try {
    encryptionKey()
    return true
  } catch {
    return false
  }
}

function bounded(value: unknown, max: number, label: string, required = false): string {
  if (typeof value !== 'string') {
    if (required) throw new Error(`CJ shipping ${label} is missing`)
    return ''
  }
  const cleaned = value.trim()
  if (required && !cleaned) throw new Error(`CJ shipping ${label} is missing`)
  if (cleaned.length > max) throw new Error(`CJ shipping ${label} is invalid`)
  return cleaned
}

export function normalizeCjRecipient(value: unknown): CjShippingRecipient {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CJ shipping address is invalid')
  const input = value as Record<string, unknown>
  const countryCode = bounded(input.countryCode, 2, 'country', true).toUpperCase()
  if (countryCode !== 'IE') throw new Error('CJ shipping destination must be Ireland')

  return {
    name: bounded(input.name, 50, 'name', true),
    address1: bounded(input.address1, 500, 'address line', true),
    address2: bounded(input.address2, 500, 'address line 2'),
    city: bounded(input.city, 50, 'city', true),
    province: bounded(input.province, 50, 'province'),
    county: bounded(input.county, 50, 'county'),
    postalCode: bounded(input.postalCode, 20, 'postal code'),
    countryCode: 'IE',
    phone: bounded(input.phone, 20, 'phone', true),
    email: bounded(input.email, 50, 'email'),
  }
}

export function encryptCjRecipient(value: unknown): string {
  const recipient = normalizeCjRecipient(value)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(recipient), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`
}

export function decryptCjRecipient(value: unknown): CjShippingRecipient {
  if (typeof value !== 'string') throw new Error('Encrypted CJ shipping address is missing')
  const [version, ivValue, tagValue, ciphertextValue, extra] = value.split('.')
  if (version !== 'v1' || !ivValue || !tagValue || !ciphertextValue || extra !== undefined) {
    throw new Error('Encrypted CJ shipping address is invalid')
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivValue, 'base64url'))
    decipher.setAuthTag(Buffer.from(tagValue, 'base64url'))
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextValue, 'base64url')),
      decipher.final(),
    ]).toString('utf8')
    return normalizeCjRecipient(JSON.parse(plaintext))
  } catch {
    throw new Error('Encrypted CJ shipping address could not be decrypted')
  }
}
