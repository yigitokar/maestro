import type { JSONSchema } from './types.js';

const UNSUPPORTED_KEYWORDS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'patternProperties',
]);

/**
 * A COPY of the script's schema made acceptable to structured outputs: additionalProperties:false on
 * every object, oneOf → anyOf, unsupported constraints moved into the description (they are still
 * enforced client-side by validateValue against the original schema).
 */
export function toStructuredOutputSchema(schema: unknown): JSONSchema {
  return strictify(schema) as JSONSchema;
}

function strictify(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictify);
  if (node === null || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const moved: string[] = [];
  for (const [k, v] of Object.entries(src)) {
    if ((k === 'properties' || k === '$defs' || k === 'definitions') && v && typeof v === 'object') {
      out[k] = Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([p, s]) => [p, strictify(s)]),
      );
    } else if (k === 'items' || k === 'not') {
      out[k] = strictify(v);
    } else if (k === 'anyOf' || k === 'allOf' || k === 'prefixItems') {
      out[k] = strictify(v);
    } else if (k === 'oneOf') {
      // With an anyOf next to it the node means "one of these AND one of those". Structured outputs
      // cannot say that (allOf over anyOf is refused), so the model is held to the anyOf and told the
      // oneOf in the description; validateValue checks both.
      if ('anyOf' in src) moved.push(`oneOf: ${JSON.stringify(v)}`);
      else out.anyOf = strictify(v);
    } else if (k === 'additionalProperties') {
      // replaced below for objects
    } else if (UNSUPPORTED_KEYWORDS.has(k) || (k === 'minItems' && typeof v === 'number' && v > 1)) {
      moved.push(`${k}: ${JSON.stringify(v)}`);
    } else {
      out[k] = v;
    }
  }
  const type = src.type;
  const isObject =
    type === 'object' ||
    (Array.isArray(type) && type.includes('object')) ||
    (type === undefined && 'properties' in src);
  if (isObject) out.additionalProperties = false;
  if (moved.length > 0) {
    const desc = typeof out.description === 'string' ? `${out.description}\n\n` : '';
    out.description = `${desc}{${moved.join(', ')}}`;
  }
  return out;
}

function typeMatches(t: string, v: unknown): boolean {
  switch (t) {
    case 'object':
      return v !== null && typeof v === 'object' && !Array.isArray(v);
    case 'array':
      return Array.isArray(v);
    case 'string':
      return typeof v === 'string';
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v);
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'boolean':
      return typeof v === 'boolean';
    case 'null':
      return v === null;
    default:
      return true;
  }
}

/** Small structural validator against the script's ORIGINAL schema (final check of stage 2). */
export function validateValue(schema: unknown, value: unknown, at = '$'): string[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${at}: not allowed`];
  if (schema === null || typeof schema !== 'object') return [];
  const s = schema as Record<string, any>;
  const errs: string[] = [];
  if (s.type !== undefined) {
    const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => typeMatches(t, value))) return [`${at}: expected ${types.join('|')}`];
  }
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(value))) {
    errs.push(`${at}: not in enum`);
  }
  if ('const' in s && JSON.stringify(s.const) !== JSON.stringify(value)) errs.push(`${at}: const mismatch`);
  // oneOf is checked like anyOf: structured outputs gets it as anyOf (toStructuredOutputSchema).
  for (const alts of [s.anyOf, s.oneOf]) {
    if (Array.isArray(alts) && !alts.some((alt) => validateValue(alt, value, at).length === 0)) {
      errs.push(`${at}: matches no alternative`);
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) errs.push(...validateValue(sub, value, at));
  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength)
      errs.push(`${at}: shorter than minLength`);
    if (typeof s.maxLength === 'number' && value.length > s.maxLength)
      errs.push(`${at}: longer than maxLength`);
    if (typeof s.pattern === 'string' && !new RegExp(s.pattern, 'u').test(value)) errs.push(`${at}: pattern`);
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum) errs.push(`${at}: below minimum`);
    if (typeof s.maximum === 'number' && value > s.maximum) errs.push(`${at}: above maximum`);
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems) errs.push(`${at}: fewer than minItems`);
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) errs.push(`${at}: more than maxItems`);
    if (s.items && typeof s.items === 'object' && !Array.isArray(s.items)) {
      value.forEach((item, i) => {
        errs.push(...validateValue(s.items, item, `${at}[${i}]`));
      });
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (s.properties ?? {}) as Record<string, unknown>;
    if (Array.isArray(s.required)) {
      for (const key of s.required) if (!Object.hasOwn(obj, key)) errs.push(`${at}.${key}: required`);
    }
    for (const [key, v] of Object.entries(obj)) {
      if (Object.hasOwn(props, key)) errs.push(...validateValue(props[key], v, `${at}.${key}`));
      else if (s.additionalProperties === false) errs.push(`${at}.${key}: additional property`);
      else if (s.additionalProperties && typeof s.additionalProperties === 'object') {
        errs.push(...validateValue(s.additionalProperties, v, `${at}.${key}`));
      }
    }
  }
  return errs;
}

function schemaAllowsNull(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  const s = schema as Record<string, unknown>;
  if (s.type === 'null' || (Array.isArray(s.type) && s.type.includes('null'))) return true;
  if (s.const === null || (Array.isArray(s.enum) && s.enum.includes(null))) return true;
  if (Array.isArray(s.anyOf) && s.anyOf.some(schemaAllowsNull)) return true;
  if (Array.isArray(s.oneOf) && s.oneOf.some(schemaAllowsNull)) return true;
  return false;
}

function makeNullableSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  if (schemaAllowsNull(schema)) return schema;
  const s = schema as Record<string, unknown>;
  if (typeof s.type === 'string') return { ...s, type: [s.type, 'null'] };
  if (Array.isArray(s.type)) return { ...s, type: [...s.type, 'null'] };
  return { anyOf: [s, { type: 'null' }] };
}

/**
 * Converts a workflow output schema into a strict tool `input_schema` (every object property listed in
 * `required`; optional properties wrapped as nullable and stripped back out by `stripSyntheticNulls`).
 */
export function toStrictToolInputSchema(schema: unknown): JSONSchema {
  return strictToolNode(toStructuredOutputSchema(schema), schema) as JSONSchema;
}

function strictToolNode(node: unknown, orig: unknown): unknown {
  if (Array.isArray(node))
    return node.map((item, i) => strictToolNode(item, Array.isArray(orig) ? orig[i] : undefined));
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const origObj =
    orig && typeof orig === 'object' && !Array.isArray(orig) ? (orig as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...src };
  if (src.items && typeof src.items === 'object') out.items = strictToolNode(src.items, origObj.items);
  for (const kw of ['anyOf', 'allOf', 'prefixItems'] as const) {
    if (Array.isArray(src[kw])) {
      const origList = Array.isArray(origObj[kw]) ? (origObj[kw] as unknown[]) : [];
      out[kw] = (src[kw] as unknown[]).map((sub, i) => strictToolNode(sub, origList[i]));
    }
  }
  for (const defsKey of ['$defs', 'definitions'] as const) {
    if (src[defsKey] && typeof src[defsKey] === 'object') {
      const origDefs = (origObj[defsKey] as Record<string, unknown> | undefined) ?? {};
      out[defsKey] = Object.fromEntries(
        Object.entries(src[defsKey] as Record<string, unknown>).map(([k, v]) => [
          k,
          strictToolNode(v, origDefs[k]),
        ]),
      );
    }
  }
  const type = src.type;
  const isObject =
    type === 'object' ||
    (Array.isArray(type) && type.includes('object')) ||
    (type === undefined && 'properties' in src);
  if (isObject) {
    const props = (src.properties ?? {}) as Record<string, unknown>;
    const origProps = (origObj.properties ?? {}) as Record<string, unknown>;
    const origReq = new Set(Array.isArray(origObj.required) ? (origObj.required as string[]) : []);
    const nextProps: Record<string, unknown> = {};
    for (const [k, propSchema] of Object.entries(props)) {
      const converted = strictToolNode(propSchema, origProps[k]);
      nextProps[k] = origReq.has(k) ? converted : makeNullableSchema(converted);
    }
    out.properties = nextProps;
    out.required = Object.keys(nextProps);
    out.additionalProperties = false;
  }
  return out;
}

/** Drops `null` values introduced only to satisfy strict-tool `required` on optional properties. */
export function stripSyntheticNulls(origSchema: unknown, value: unknown): unknown {
  if (!origSchema || typeof origSchema !== 'object' || Array.isArray(origSchema)) return value;
  const s = origSchema as Record<string, unknown>;
  if (Array.isArray(value)) {
    if (s.items && typeof s.items === 'object' && !Array.isArray(s.items)) {
      return value.map((el) => stripSyntheticNulls(s.items, el));
    }
    return value;
  }
  if (value !== null && typeof value === 'object') {
    const props = (s.properties ?? {}) as Record<string, unknown>;
    const reqSet = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const propSchema = props[k];
      if (v === null && k in props && !reqSet.has(k) && !schemaAllowsNull(propSchema)) continue;
      out[k] = propSchema !== undefined ? stripSyntheticNulls(propSchema, v) : v;
    }
    return out;
  }
  return value;
}
