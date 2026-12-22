// Providers that want every property in `required` must not make a model invent a value for an optional one:
// it may say null, and the script never sees that null. These tests fix both directions.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatInspectMarkdown, inspectRun } from '../src/inspect.js';
import { modelLabel } from '../src/models.js';
import {
  openObjects,
  stripSyntheticNulls,
  toStrictToolInputSchema,
  toStructuredOutputSchema,
  unlistedRequirements,
  validateValue,
} from '../src/output-schema.js';
import { FakeRunner } from '../src/testing/fake-runner.js';
import type { RunRequest, RunResult } from '../src/types.js';
import { run } from '../src/workflow.js';

const strict = (properties: object, required: string[] = [], rest: object = {}): any =>
  toStrictToolInputSchema({ type: 'object', properties, required, ...rest });

describe('a strict schema', () => {
  it('leaves a schema without optional properties as structured output has it', () => {
    const schema = {
      type: 'object',
      required: ['findings'],
      properties: {
        findings: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title', 'severity', 'line'],
            properties: {
              title: { type: 'string', minLength: 3 },
              severity: { enum: ['high', 'low'] },
              line: { type: ['integer', 'null'] },
            },
          },
        },
      },
    };
    expect(toStrictToolInputSchema(schema)).toEqual(toStructuredOutputSchema(schema));
  });

  it.each([
    [{ type: 'string' }, { type: ['string', 'null'] }],
    [{ type: ['string', 'integer'] }, { type: ['string', 'integer', 'null'] }],
    // Null in the type list would still be refused by the list of values.
    [
      { type: 'string', enum: ['a', 'b'] },
      { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] },
    ],
    [
      { type: ['string', 'null'], enum: ['a'] },
      { anyOf: [{ type: ['string', 'null'], enum: ['a'] }, { type: 'null' }] },
    ],
    [{ const: 1 }, { anyOf: [{ const: 1 }, { type: 'null' }] }],
    [{ $ref: '#/$defs/x' }, { anyOf: [{ $ref: '#/$defs/x' }, { type: 'null' }] }],
    [
      { description: 'd', anyOf: [{ type: 'string' }, { type: 'integer' }] },
      { description: 'd', anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
    ],
    // These say themselves that null is a value.
    [{ type: ['string', 'null'] }, { type: ['string', 'null'] }],
    [{ enum: ['a', null] }, { enum: ['a', null] }],
    [{ $ref: '#/$defs/maybe' }, { $ref: '#/$defs/maybe' }],
  ])('an optional %j may be null', (property, expected) => {
    const $defs = { x: { type: 'string' }, maybe: { type: ['string', 'null'] } };
    const schema = strict({ property }, [], { $defs });
    expect(schema.properties.property).toEqual(expected);
    expect(schema.required).toEqual(['property']);
    expect(strict({ property }, ['property'], { $defs }).properties.property).toEqual(property);
  });

  it('knows what is required inside anyOf, oneOf, arrays and definitions', () => {
    const part = {
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      required: ['a'],
    };
    const schema = strict(
      { any: { anyOf: [part] }, one: { oneOf: [part] }, list: { type: 'array', items: part } },
      ['any', 'one', 'list'],
      { $defs: { part } },
    );
    const expected = { a: { type: 'string' }, b: { type: ['string', 'null'] } };
    for (const place of [
      schema.properties.any.anyOf[0],
      schema.properties.one.anyOf[0],
      schema.properties.list.items,
      schema.$defs.part,
    ])
      expect(place).toMatchObject({
        properties: expected,
        required: ['a', 'b'],
        additionalProperties: false,
      });
  });
});

describe('validateValue', () => {
  it('follows references, as the schema that is sent does', () => {
    const node = {
      type: 'object',
      properties: { score: { $ref: '#/$defs/score' }, next: { $ref: '#' } },
      required: ['score'],
      $defs: { score: { type: 'integer', minimum: 1, maximum: 10 } },
    };
    expect(validateValue(node, { score: 3, next: { score: 10 } })).toEqual([]);
    expect(validateValue(node, { score: 99 })).toEqual(['$.score: above maximum']);
    expect(validateValue(node, { score: 3, next: { score: 'high' } })).toEqual([
      '$.next.score: expected integer',
    ]);
    // What stands next to a reference counts too, and one that leads nowhere says nothing.
    const list = { anyOf: [{ $ref: '#/$defs/word', maxLength: 3 }], $defs: { word: { type: 'string' } } };
    expect(validateValue(list, 'abc')).toEqual([]);
    expect(validateValue(list, 'abcd')).toEqual(['$: matches no alternative']);
    expect(validateValue({ $ref: '#/$defs/none' }, 1)).toEqual([]);
  });

  it('ends for a schema that only leads back to itself', () => {
    const loop = { $ref: '#/$defs/a', $defs: { a: { anyOf: [{ $ref: '#/$defs/a' }, { type: 'string' }] } } };
    expect(validateValue(loop, 1)).toEqual([]);
  });

  it.each([
    [{ exclusiveMinimum: 0 }, 1, 0],
    [{ exclusiveMaximum: 1 }, 0.5, 1],
    [{ multipleOf: 0.01 }, 0.07, 0.075],
    [{ multipleOf: 0.01 }, 111848.18, 111848.185],
    [{ multipleOf: 0.000001 }, 41.008238, 41.0082385],
    [
      { uniqueItems: true },
      [{ a: 1, b: 2 }, 1],
      [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ],
    ],
    [{ properties: { a: {} }, minProperties: 1 }, { a: 1 }, {}],
    [{ maxProperties: 1 }, { a: 1 }, { a: 1, b: 2 }],
  ])('checks %j, which providers are not sent', (schema, good, bad) => {
    expect(JSON.stringify(toStructuredOutputSchema(schema))).toContain('description');
    expect(validateValue(schema, good)).toEqual([]);
    expect(validateValue(schema, bad)).toHaveLength(1);
  });

  it('refuses no amount of money for the way that computers divide', () => {
    for (let cents = 1; cents < 1e11; cents = Math.ceil(cents * 1.001))
      expect([cents, validateValue({ multipleOf: 0.01 }, cents / 100)]).toEqual([cents, []]);
  });

  it('reads patterns that JavaScript only takes without its u flag, and skips those of other languages', () => {
    const phone = {
      $ref: '#/$defs/phone',
      $defs: { phone: { type: 'string', pattern: '^\\d{3}\\-\\d{4}$' } },
    };
    expect(validateValue(phone, '555-1234')).toEqual([]);
    expect(validateValue(phone, '5551234')).toEqual(['$: pattern']);
    expect(validateValue({ pattern: '^\\p{Lu}' }, 'Éa')).toEqual([]);
    expect(validateValue({ pattern: '(?i)^yes$' }, 'no')).toEqual([]);
  });

  it('holds an item to the schema of its place', () => {
    const pair = { prefixItems: [{ type: 'string' }], items: { type: 'integer' } };
    expect(validateValue(pair, ['a', 1, 2])).toEqual([]);
    expect(validateValue(pair, ['a', 'b'])).toEqual(['$[1]: expected integer']);
    expect(validateValue({ ...pair, items: false }, ['a', 1])).toEqual(['$[1]: not allowed']);
  });

  it('does not ask for more properties than an agent can give', () => {
    const map = { type: 'object', additionalProperties: { type: 'integer' }, minProperties: 1 };
    expect(validateValue(map, {})).toEqual([]);
    expect(validateValue({ $ref: '#/$defs/map', minProperties: 1, $defs: { map } }, {})).toEqual([]);
  });

  const patch = { $ref: '#/$defs/patch' };
  it.each([
    { ...patch, minProperties: 1 },
    { allOf: [patch, { minProperties: 1 }] },
    { allOf: [patch], minProperties: 1 },
    { anyOf: [patch, { type: 'null' }], minProperties: 1 },
  ])('asks for a property wherever the schema lists them: %j', (part) => {
    const properties = { title: { type: 'string' }, body: { type: 'string' } };
    const schema = { ...part, $defs: { patch: { type: 'object', properties } } };
    expect(validateValue(schema, { title: 'a' })).toEqual([]);
    expect(validateValue(schema, {})).toEqual(['$: fewer than minProperties']);
  });
});

describe('a required property that a definition does not list', () => {
  const ref = { $ref: '#/$defs/tag' };
  const $defs = {
    tag: { type: 'object', properties: { id: { type: 'string' } }, required: ['id', 'name'] },
    box: { type: 'object', properties: { tags: { type: 'array', items: ref } } },
    named: { type: 'object', properties: { name: { type: 'string' } } },
  };
  const using = (part: unknown) => ({ type: 'object', properties: { part }, $defs });

  const requiredOf = (schema: unknown) =>
    (toStructuredOutputSchema(schema) as { $defs: typeof $defs }).$defs.tag.required;

  it.each([
    ref,
    { type: 'array', items: ref },
    { $ref: '#/$defs/box' },
    { prefixItems: [ref] },
    { anyOf: [ref, { type: 'null' }] },
  ])('is named, and the model is not asked for it: %j', (part) => {
    expect(unlistedRequirements(using(part))).toEqual(['#/$defs/tag requires "name"']);
    expect(requiredOf(using(part))).toEqual(['id']);
  });

  it('is not missed in an answer', () => {
    const schema = using({ type: 'array', items: { anyOf: [ref, { type: 'null' }] } });
    expect(validateValue(schema, { part: [{ id: 'a' }, null] })).toEqual([]);
    expect(validateValue(schema, { part: [{}] })).toEqual(['$.part[0]: matches no alternative']);
  });

  it.each([
    { allOf: [ref, { $ref: '#/$defs/named' }] },
    { ...ref, properties: { name: { type: 'string' } } },
    { ...ref, anyOf: [{ $ref: '#/$defs/named' }] },
  ])('is asked for where another part lists it: %j', (part) => {
    expect(unlistedRequirements(using(part))).toEqual([]);
    expect(requiredOf(using(part))).toEqual(['id', 'name']);
    expect(validateValue(using(part), { part: { id: 'a', name: 'b' } })).toEqual([]);
    expect(validateValue(using(part), { part: { id: 'a' } })).toEqual(['$.part.name: required']);
  });

  it('is left alone where nothing uses the definition', () => {
    expect(unlistedRequirements(using({ type: 'string' }))).toEqual([]);
  });

  it('is found at the end of a long chain of definitions', () => {
    const next = (i: number) => ({ type: 'object', properties: { next: { $ref: `#/$defs/d${i + 1}` } } });
    const chain = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`d${i}`, next(i)]));
    const last = { type: 'object', properties: {}, required: ['name'] };
    const schema = { ...next(-1), $defs: { ...chain, d5000: last } };
    expect(unlistedRequirements(schema)).toEqual(['#/$defs/d5000 requires "name"']);
  });

  it('is told apart in the parts of one definition', () => {
    const contact = {
      type: 'object',
      properties: { email: { type: 'string' }, phone: { type: 'string' } },
      anyOf: [
        { type: 'object', required: ['email'] },
        { type: 'object', required: ['phone', 'fax'] },
      ],
    };
    const schema = { type: 'object', properties: { c: { $ref: '#/$defs/contact' } }, $defs: { contact } };
    expect(unlistedRequirements(schema)).toEqual(['#/$defs/contact requires "fax"']);
    expect(toStructuredOutputSchema(schema)).toMatchObject({
      $defs: { contact: { anyOf: [{ required: ['email'] }, { required: ['phone'] }] } },
    });
  });
});

it('a deep tree of alternatives takes no longer than a flat one', () => {
  const ref = { $ref: '#/$defs/expr' };
  const node = (op: object, parts: object) => ({
    type: 'object',
    properties: { op, ...parts },
    required: ['op', ...Object.keys(parts)],
  });
  const schema = {
    ...node({ const: 'root' }, { of: ref }),
    $defs: {
      expr: {
        anyOf: [
          { type: 'number' },
          node({ enum: ['sum', 'max'] }, { left: ref, right: ref }),
          node({ const: '-' }, { left: ref, right: ref }),
        ],
      },
    },
  };
  let tree: unknown = 1;
  for (let i = 0; i < 18; i++) tree = { op: '-', left: tree, right: i };
  const started = performance.now();
  const answer = stripSyntheticNulls(schema, { op: 'root', of: tree });
  expect(answer).toEqual({ op: 'root', of: tree });
  expect(validateValue(schema, answer)).toEqual([]);
  expect(performance.now() - started).toBeLessThan(1_000);
});

describe('the nulls of an answer', () => {
  const object = (properties: object, required: string[] = []) => ({ type: 'object', properties, required });
  const strip = (schema: object, value: unknown) => {
    const answer = stripSyntheticNulls(schema, value);
    expect(validateValue(schema, answer)).toEqual([]);
    return answer;
  };

  it('are taken out where the property is optional and has no null of its own', () => {
    const schema = object(
      {
        file: { type: 'string' },
        line: { type: 'integer' },
        level: { enum: ['high', 'low'] },
        fix: { type: ['string', 'null'] },
      },
      ['file'],
    );
    expect(strip(schema, { file: 'a', line: null, level: null, fix: null })).toEqual({
      file: 'a',
      fix: null,
    });
    expect(strip(schema, { file: 'a', line: 0, level: 'low', fix: '' })).toEqual({
      file: 'a',
      line: 0,
      level: 'low',
      fix: '',
    });
  });

  it('stay where the property is required, so the answer is refused', () => {
    const schema = object({ file: { type: 'string' } }, ['file']);
    const answer = stripSyntheticNulls(schema, { file: null });
    expect(answer).toEqual({ file: null });
    expect(validateValue(schema, answer)).toEqual(['$.file: expected string']);
  });

  it('are found inside arrays, alternatives and definitions', () => {
    const bug = object({ kind: { const: 'bug' }, line: { type: 'integer' } }, ['kind']);
    const note = object({ kind: { const: 'note' }, text: { type: 'string' } }, ['kind']);
    const answer = [
      { kind: 'bug', line: null },
      { kind: 'note', text: null },
    ];
    for (const items of [{ anyOf: [bug, note] }, { oneOf: [bug, note] }, { $ref: '#/$defs/item' }]) {
      const schema = {
        ...object({ items: { type: 'array', items } }, ['items']),
        $defs: { item: { anyOf: [{ $ref: '#/$defs/bug' }, { $ref: '#/$defs/note' }] }, bug, note },
      };
      expect(strip(schema, { items: answer })).toEqual({ items: [{ kind: 'bug' }, { kind: 'note' }] });
    }
    const tree = {
      ...object({ name: { type: 'string' }, child: { $ref: '#' } }, ['name']),
      allOf: [object({ size: { type: 'integer' } })],
    };
    expect(strip(tree, { name: 'a', size: null, child: { name: 'b', child: null, size: 1 } })).toEqual({
      name: 'a',
      child: { name: 'b', size: 1 },
    });
  });

  it('are taken out by the alternative that was answered, not by the first one that fits', () => {
    const file = { type: 'string' };
    const short = object({ file }, ['file']);
    const long = object({ file, line: { type: 'integer' } }, ['file']);
    const count = object({ n: { type: 'integer' }, m: { type: 'integer' } }, ['n']);
    const answer = { file: 'a', line: null };
    // An open object accepts keys it does not list, with any value.
    expect(strip({ anyOf: [short, long] }, answer)).toEqual({ file: 'a' });
    expect(strip({ oneOf: [short, long] }, answer)).toEqual({ file: 'a' });
    expect(strip({ type: 'array', items: { anyOf: [short, long] } }, [answer])).toEqual([{ file: 'a' }]);
    // The first alternative differs only behind a reference.
    const behind = (name: string) => object({ x: { $ref: `#/$defs/${name}` } }, ['x']);
    const schema = { anyOf: [behind('count'), behind('long')], $defs: { count, long } };
    expect(strip(schema, { x: answer })).toEqual({ x: { file: 'a' } });
    // An answer that the strict form would not allow is still read as well as possible.
    expect(strip({ anyOf: [count, long] }, { file: 'a', line: null, more: 1 })).toEqual({
      file: 'a',
      more: 1,
    });
  });

  it('survive references that lead nowhere', () => {
    for (const $ref of ['#/$defs/none', 'https://example.com/s.json', '#/$defs/loop']) {
      const schema = { ...object({ x: { $ref } }), $defs: { loop: { $ref: '#/$defs/loop' } } };
      expect(stripSyntheticNulls(schema, { x: { y: null } })).toEqual({ x: { y: null } });
      expect(stripSyntheticNulls(schema, { x: null })).toEqual({});
    }
  });
});

it('openObjects names the places where other keys than the listed ones were expected', () => {
  const properties = { a: { type: 'string' } };
  expect(openObjects({ type: 'object', properties, additionalProperties: true })).toEqual([]);
  expect(openObjects({ type: 'object', properties: {}, additionalProperties: false })).toEqual([]);
  expect(openObjects({ type: 'object' })).toEqual(['$']);
  expect(
    openObjects({
      type: 'object',
      properties: {
        counts: { type: 'object', additionalProperties: { type: 'integer' } },
        mixed: { type: 'object', properties, additionalProperties: { type: 'string' } },
        rows: {
          type: 'array',
          items: { type: 'object', properties: { meta: { type: ['object', 'null'] } } },
        },
        either: { anyOf: [{ type: 'string' }, { type: 'object' }] },
      },
      $defs: { free: { type: 'object' } },
    }),
  ).toEqual(['$.counts', '$.mixed', '$.rows[].meta', '$.either', '#/$defs/free']);
});

it('modelLabel names Claude only when Claude ran', () => {
  const claude = 'claude-opus-5-5';
  expect(modelLabel('AnthropicRunner', claude)).toBe(claude);
  expect(modelLabel('CodexRunner', claude)).toBe('Codex default');
  expect(modelLabel('CodexRunner', claude, 'gpt-6')).toBe('gpt-6');
  expect(modelLabel('CodexRunner', 'gpt-6', null)).toBe('Codex default');
  expect(modelLabel('GeminiRunner', claude)).toBe('Gemini default');
  expect(modelLabel('RoutingRunner', claude)).toBe(claude);
  expect(modelLabel('RoutingRunner', 'gpt-6', null)).toBe('Codex default');
  expect(modelLabel('MyRunner', claude, null)).toBeUndefined();
});

describe('in a run', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'megaswarm-schema-'));
  });
  afterEach(() => rm(cwd, { recursive: true, force: true }));

  it('a map in a schema is reported once, and does not fail the run', async () => {
    const script = `export const meta = { name: 's', description: 'd' };
const schema = { type: 'object', properties: { counts: { type: 'object', additionalProperties: { type: 'integer' } } } };
return parallel([1, 2, 3].map((n) => () => agent('count ' + n, { schema })));`;
    const handle = run({ cwd, runner: new FakeRunner(() => ({ result: { counts: {} } })), script });
    const logs: string[] = [];
    handle.events.on('log', (e) => logs.push(e.message));
    expect(await handle.promise).toEqual([{ counts: {} }, { counts: {} }, { counts: {} }]);
    expect(logs).toEqual([
      'schema: agents only return properties that the schema lists, so no other key can come back in ' +
        '$.counts. Ask for an array of { key, value } objects there instead',
    ]);
  });

  it('a definition that requires what it does not list is reported once, and does not fail the run', async () => {
    const script = `export const meta = { name: 's', description: 'd' };
const person = { type: 'object', properties: { name: { type: 'string' } }, required: ['name', 'email'] };
const people = { type: 'array', items: { $ref: '#/$defs/person' } };
const schema = { type: 'object', properties: { people }, required: ['people'], $defs: { person } };
return parallel([1, 2].map((n) => () => agent('find ' + n, { schema })));`;
    const answer = { people: [{ name: 'Ada' }] };
    const handle = run({ cwd, runner: new FakeRunner(() => ({ result: answer })), script });
    const logs: string[] = [];
    handle.events.on('log', (e) => logs.push(e.message));
    expect(await handle.promise).toEqual([answer, answer]);
    expect(logs).toEqual([
      'schema: agents only return properties that the schema lists, so this is not asked for: ' +
        '#/$defs/person requires "email"',
    ]);
  });

  /** Stands in for the real one: reports what it is told and fails, so that the input is recorded. */
  class CodexRunner extends FakeRunner {
    constructor(private readonly reported: string | null) {
      super(() => ({ result: null, error: 'boom' }));
    }
    override async run(req: RunRequest): Promise<RunResult> {
      return { ...(await super.run(req)), model: this.reported };
    }
  }

  it.each([
    [null, 'Codex default'],
    ['gpt-6', 'gpt-6'],
  ])('a Codex agent that reports %s is not shown as Claude', async (reported, shown) => {
    const script = `export const meta = { name: 's', description: 'd' };\nreturn agent('x', { label: 'one' });`;
    const handle = run({ cwd, runner: new CodexRunner(reported), script });
    await handle.promise;
    const report = await inspectRun(handle.runDir, handle.runId, { compact: true });
    expect(report).not.toHaveProperty('model');
    expect(report.models).toEqual(reported ? [reported] : undefined);
    expect(report.nodes[0]).toMatchObject({ model: reported });
    const text = formatInspectMarkdown(report);
    expect(text).toContain(`runner: \`CodexRunner\` · model: \`${shown}\``);
    expect(text).toContain(`- **meta:** model=\`${shown}\``);
    expect(JSON.stringify(report)).not.toContain('claude');
  });
});
