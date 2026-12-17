// A validator for the small subset of JSON Schema the AIM ledger schema uses:
// type, enum, const, required, properties, additionalProperties:false, oneOf,
// items, and $ref to `#/$defs/*`. No dependencies; errors carry their path.

const typeOk = (t, v) =>
  t === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v)
  : t === 'array' ? Array.isArray(v)
  : t === 'integer' ? Number.isInteger(v)
  : t === 'number' ? typeof v === 'number' && Number.isFinite(v)
  : t === 'null' ? v === null
  : typeof v === t

/** @returns {string[]} one message per violation, `<path>: <what>`; empty = valid. */
export function validate(schema, value, root = schema, path = '$') {
  if (schema.$ref) {
    const m = /^#\/\$defs\/(.+)$/.exec(schema.$ref)
    const target = m && root.$defs?.[m[1]]
    return target ? validate(target, value, root, path) : [`${path}: unresolved ${schema.$ref}`]
  }
  const errs = []
  if (schema.type && !typeOk(schema.type, value)) return [`${path}: expected ${schema.type}`]
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) errs.push(`${path}: expected const ${JSON.stringify(schema.const)}`)
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) errs.push(`${path}: not one of ${JSON.stringify(schema.enum)}`)
  if (schema.type === 'object' || schema.properties) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const r of schema.required ?? []) if (!(r in value)) errs.push(`${path}.${r}: missing`)
      for (const [k, v] of Object.entries(value)) {
        if (schema.properties && k in schema.properties) errs.push(...validate(schema.properties[k], v, root, `${path}.${k}`))
        else if (schema.additionalProperties === false) errs.push(`${path}.${k}: unexpected property`)
      }
    }
  }
  if (schema.items && Array.isArray(value)) value.forEach((v, i) => errs.push(...validate(schema.items, v, root, `${path}[${i}]`)))
  if (schema.oneOf) {
    const results = schema.oneOf.map((s) => validate(s, value, root, path))
    const ok = results.filter((r) => r.length === 0).length
    if (ok !== 1) {
      // Report the branch the value's own `type`/`kind` discriminator picked, if any; else all counts.
      const best = results.reduce((a, b) => (b.length < a.length ? b : a))
      errs.push(...(ok === 0 ? best : [`${path}: matches ${ok} alternatives of oneOf`]))
    }
  }
  return errs
}
