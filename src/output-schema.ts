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
  if (isObjectSchema(src)) out.additionalProperties = false;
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

type SchemaNode = Record<string, unknown>;

function schemaNode(value: unknown): SchemaNode | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as SchemaNode)
    : undefined;
}

/** Follows local references (`#`, `#/$defs/name`) from a schema to the one they name, if there is one. */
function deref(schema: unknown, root: unknown): SchemaNode | undefined {
  let node = schemaNode(schema);
  for (let hops = 0; typeof node?.$ref === 'string'; hops++) {
    if (hops === 32 || !/^#(?:\/|$)/.test(node.$ref)) return undefined;
    let target: unknown = root;
    for (const part of node.$ref.split('/').slice(1)) {
      const name = part.replaceAll('~1', '/').replaceAll('~0', '~');
      const parent = target as SchemaNode | undefined;
      target =
        parent !== null && typeof parent === 'object' && Object.hasOwn(parent, name)
          ? parent[name]
          : undefined;
    }
    node = schemaNode(target);
  }
  return node;
}

/**
 * Whether the schema names null as one of its values. A schema that leaves the type open does not: there
 * null is only how a model says that it leaves an optional property out.
 */
function allowsNull(schema: unknown, root: unknown, seen = new Set<unknown>()): boolean {
  const s = deref(schema, root);
  if (!s || seen.has(s)) return false;
  seen.add(s);
  const checks: boolean[] = [];
  if (s.type !== undefined)
    checks.push(s.type === 'null' || (Array.isArray(s.type) && s.type.includes('null')));
  if (Array.isArray(s.enum)) checks.push(s.enum.includes(null));
  if ('const' in s) checks.push(s.const === null);
  for (const list of [s.anyOf, s.oneOf])
    if (Array.isArray(list)) checks.push(list.some((sub) => allowsNull(sub, root, seen)));
  if (Array.isArray(s.allOf)) checks.push(s.allOf.every((sub) => allowsNull(sub, root, seen)));
  seen.delete(s);
  return checks.length > 0 && checks.every(Boolean);
}

function makeNullable(schema: unknown): unknown {
  const s = schemaNode(schema);
  if (!s) return schema;
  // Next to these keywords, null in the type list alone would not be enough.
  const limits = ['enum', 'const', 'anyOf', 'oneOf', 'allOf', '$ref'].filter((keyword) => keyword in s);
  if (s.type !== undefined && limits.length === 0)
    return { ...s, type: [...(Array.isArray(s.type) ? s.type : [s.type]), 'null'] };
  if (s.type === undefined && limits.length === 1 && Array.isArray(s.anyOf))
    return { ...s, anyOf: [...s.anyOf, { type: 'null' }] };
  return { anyOf: [s, { type: 'null' }] };
}

/**
 * Converts a workflow output schema for providers that want every property in `required` (strict tools,
 * OpenAI and Codex structured output). An optional property may be null instead, so the model does not have
 * to make a value up; `stripSyntheticNulls` takes those nulls out of the answer again.
 */
export function toStrictToolInputSchema(schema: unknown): JSONSchema {
  return strictToolNode(toStructuredOutputSchema(schema), schema, schema) as JSONSchema;
}

/** `orig` is the same place in the script's schema: only that one says what is optional. */
function strictToolNode(node: unknown, orig: unknown, root: unknown): unknown {
  const src = schemaNode(node);
  if (!src) return node;
  const origNode = schemaNode(orig) ?? {};
  const out: SchemaNode = { ...src };
  if (src.items && typeof src.items === 'object') {
    out.items = Array.isArray(src.items)
      ? src.items.map((sub, i) => strictToolNode(sub, (origNode.items as unknown[])?.[i], root))
      : strictToolNode(src.items, origNode.items, root);
  }
  for (const keyword of ['anyOf', 'allOf', 'prefixItems'] as const) {
    const list = src[keyword];
    if (!Array.isArray(list)) continue;
    // A oneOf became this anyOf (strictify).
    const origList = keyword === 'anyOf' ? (origNode.anyOf ?? origNode.oneOf) : origNode[keyword];
    out[keyword] = list.map((sub, i) => strictToolNode(sub, (origList as unknown[])?.[i], root));
  }
  for (const keyword of ['$defs', 'definitions'] as const) {
    const defs = schemaNode(src[keyword]);
    if (!defs) continue;
    const origDefs = schemaNode(origNode[keyword]) ?? {};
    out[keyword] = Object.fromEntries(
      Object.entries(defs).map(([name, sub]) => [name, strictToolNode(sub, origDefs[name], root)]),
    );
  }
  if (isObjectSchema(src)) {
    const origProps = schemaNode(origNode.properties) ?? {};
    const required = new Set(Array.isArray(origNode.required) ? origNode.required : []);
    out.properties = Object.fromEntries(
      Object.entries(schemaNode(src.properties) ?? {}).map(([name, sub]) => {
        const strict = strictToolNode(sub, origProps[name], root);
        return [
          name,
          required.has(name) || allowsNull(origProps[name], root) ? strict : makeNullable(strict),
        ];
      }),
    );
    out.required = Object.keys(out.properties as SchemaNode);
    out.additionalProperties = false;
  }
  return out;
}

function isObjectSchema({ type, ...rest }: SchemaNode): boolean {
  return type === undefined
    ? 'properties' in rest
    : type === 'object' || (Array.isArray(type) && type.includes('object'));
}

/** Drops the nulls that only say "this optional property is left out" (see `toStrictToolInputSchema`). */
export function stripSyntheticNulls(origSchema: unknown, value: unknown): unknown {
  return stripNode(origSchema, value, origSchema);
}

function stripNode(schema: unknown, value: unknown, root: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const s = deref(schema, root);
  if (!s) return value;
  let out: unknown;
  if (Array.isArray(value)) {
    const first = Array.isArray(s.prefixItems) ? s.prefixItems : Array.isArray(s.items) ? s.items : [];
    out = value.map((item, i) => stripNode(i < first.length ? first[i] : s.items, item, root));
  } else {
    const props = schemaNode(s.properties) ?? {};
    const required = new Set(Array.isArray(s.required) ? s.required : []);
    out = Object.fromEntries(
      Object.entries(value).flatMap(([name, item]) => {
        if (!Object.hasOwn(props, name)) return [[name, item]];
        if (item === null && !required.has(name) && !allowsNull(props[name], root)) return [];
        return [[name, stripNode(props[name], item, root)]];
      }),
    );
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) out = stripNode(sub, out, root);
  for (const list of [s.anyOf, s.oneOf]) {
    if (!Array.isArray(list)) continue;
    for (const sub of list) {
      const candidate = stripNode(sub, out, root);
      if (validateValue(deref(sub, root) ?? sub, candidate).length > 0) continue;
      out = candidate;
      break;
    }
  }
  return out;
}

/**
 * Where the schema leaves the keys of an object open: a map (`additionalProperties` with a schema) or an
 * object without properties. Structured output closes every object, so there an agent can only answer with
 * the listed properties, which for a map means `{}`, and that passes the check.
 */
export function openObjects(schema: unknown, at = '$'): string[] {
  const s = schemaNode(schema);
  if (!s) return [];
  const props = schemaNode(s.properties) ?? {};
  const map = Object.keys(schemaNode(s.additionalProperties) ?? {}).length > 0;
  const found: string[] = [];
  if (isObjectSchema(s) && (Object.keys(props).length === 0 ? s.additionalProperties !== false : map))
    found.push(at);
  for (const [name, sub] of Object.entries(props)) found.push(...openObjects(sub, `${at}.${name}`));
  for (const keyword of ['items', 'prefixItems', 'anyOf', 'oneOf', 'allOf'] as const) {
    const list = Array.isArray(s[keyword]) ? s[keyword] : [s[keyword]];
    const place = keyword === 'items' || keyword === 'prefixItems' ? `${at}[]` : at;
    for (const sub of list) found.push(...openObjects(sub, place));
  }
  for (const keyword of ['$defs', 'definitions'] as const)
    for (const [name, sub] of Object.entries(schemaNode(s[keyword]) ?? {}))
      found.push(...openObjects(sub, `#/${keyword}/${name}`));
  return [...new Set(found)];
}
