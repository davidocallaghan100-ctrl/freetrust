function escapeCsvCell(value: unknown): string {
  const text = value == null ? '' : String(value)
  const formulaSafe = /^[\u0000-\u0020]*[=+@-]/.test(text) ? `'${text}` : text
  return `"${formulaSafe.replace(/"/g, '""')}"`
}

/** Serialise bounded report rows while neutralising spreadsheet formula prefixes. */
export function toCsv(rows: readonly (readonly unknown[])[]): string {
  return rows.map(row => row.map(escapeCsvCell).join(',')).join('\r\n')
}
