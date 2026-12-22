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
