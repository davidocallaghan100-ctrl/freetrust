const DASH_CHARACTERS = '\u002d\u00ad\u058a\u05be\u1400\u1806\u2010-\u2015\u2e17\u2e1a\u2e3a\u2e3b\u2e40\u301c\u3030\u30a0\ufe31-\ufe32\ufe58\ufe63\uff0d\u2212'
const DASH_PATTERN = new RegExp(`[${DASH_CHARACTERS}]`, 'gu')
const SPACED_DASH_PATTERN = new RegExp(`\\s+[${DASH_CHARACTERS}]\\s+`, 'gu')
const NUMBER_RANGE_PATTERN = new RegExp(`(\\d[\\d.,]*)([^\\d\\s]{0,2})\\s*[${DASH_CHARACTERS}]\\s*([^\\d\\s]{0,2})(\\d[\\d.,]*)`, 'gu')
const ROUTE_OR_URL_PATTERN = /https?:\/\/[^\s<>"'`]+|(?<![\p{L}\p{N}_])\/[^\s<>"'`]+/gu
const NON_COPY_KEYS = new Set(['id', 'href', 'url', 'src', 'srcKey', 'slug'])

export function removeLandingDashes(text: string): string {
  const protectedRoutes: string[] = []
  const protectedText = text.replace(ROUTE_OR_URL_PATTERN, (route) => {
    const token = `\uE000${protectedRoutes.length}\uE001`
    protectedRoutes.push(route)
    return token
  })

  let cleaned = protectedText
    .replace(NUMBER_RANGE_PATTERN, '$1$2 to $3$4')
    .replace(SPACED_DASH_PATTERN, ', ')
    .replace(DASH_PATTERN, ' ')
    .replace(/,{2,}/gu, ',')
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/\s+([,.;:!?])/gu, '$1')
    .trim()

  for (let index = 0; index < protectedRoutes.length; index += 1) {
    cleaned = cleaned.split(`\uE000${index}\uE001`).join(protectedRoutes[index])
  }

  return cleaned
}

export function cleanLandingCopyValue<T>(value: T, key = ''): T {
  if (typeof value === 'string') {
    if (NON_COPY_KEYS.has(key) || /^(?:https?:\/\/|\/)/u.test(value)) return value
    return removeLandingDashes(value) as T
  }

  if (Array.isArray(value)) {
    return value.map((item) => cleanLandingCopyValue(item)) as T
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, child]) => [
        childKey,
        NON_COPY_KEYS.has(childKey) ? child : cleanLandingCopyValue(child, childKey),
      ]),
    ) as T
  }

  return value
}

export function withDashFreeCopyTranslator<T>(translator: T): T {
  const callable = translator as unknown as (...args: unknown[]) => unknown

  return new Proxy(callable, {
    apply(target, thisArg, args: unknown[]) {
      const forwardedArgs = [...args]
      const values = forwardedArgs[1]
      const originalValues = new Map<string, string>()

      if (values && typeof values === 'object' && !Array.isArray(values)) {
        const markedValues = { ...(values as Record<string, unknown>) }
        let markerIndex = 0

        for (const [name, value] of Object.entries(markedValues)) {
          if (typeof value !== 'string') continue
          const marker = `\uE000FT_COPY_${markerIndex}\uE001`
          markerIndex += 1
          markedValues[name] = marker
          originalValues.set(marker, value)
        }

        forwardedArgs[1] = markedValues
      }

      const translated = Reflect.apply(target, thisArg, forwardedArgs)
      if (typeof translated !== 'string') return translated

      let cleaned = removeLandingDashes(translated)
      for (const [marker, originalValue] of originalValues) {
        cleaned = cleaned.split(marker).join(originalValue)
      }
      return cleaned
    },
    get(target, property, receiver) {
      if (property !== 'raw') return Reflect.get(target, property, receiver)

      const raw = Reflect.get(target, property, target)
      if (typeof raw !== 'function') return raw
      return (key: string) => cleanLandingCopyValue(Reflect.apply(raw, target, [key]))
    },
  }) as unknown as T
}
