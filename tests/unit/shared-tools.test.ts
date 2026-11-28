// The tools contract's parsers and the argument check (src/shared/tools.ts): every refusal of
// parseToolParameters, parseToolParameterSchema, parseImageManifest and moduleToolWireName, and every arm of
// argumentsProblem.

import { describe, expect, it } from 'vitest';

import {
  argumentsProblem,
  ImageManifestInvalid,
  moduleToolWireName,
  ModuleToolNameInvalid,
  parseImageManifest,
  parseToolParameters,
  ToolSchemaInvalid,
} from '../../src/shared/tools.js';

/** What `run` throws, whole: a ToolSchemaInvalid's name and problem, or an ImageManifestInvalid's name, file and problem. */
function thrown(run: () => unknown): Record<string, string> {
  try {
    run();
  } catch (error) {
    if (error instanceof ToolSchemaInvalid) return { name: error.name, problem: error.problem };
    if (error instanceof ImageManifestInvalid) return { name: error.name, file: error.file, problem: error.problem };
    throw error;
  }
  throw new Error('nothing was thrown');
}

describe('parseToolParameters', () => {
  it('parses a closed schema with a required list', () => {
    expect(
      parseToolParameters({
        type: 'object',
        properties: { name: { type: 'string', description: 'who' }, n: { type: 'integer', minimum: 1 } },
        required: ['name'],
      }),
    ).toEqual({
      type: 'object',
      properties: { name: { type: 'string', description: 'who' }, n: { type: 'integer', minimum: 1 } },
      required: ['name'],
    });
  });

  it('every refusal names its key; the error is ToolSchemaInvalid', () => {
    expect(() => parseToolParameters([])).toThrow(ToolSchemaInvalid);
    expect(() => parseToolParameters('x')).toThrow('parameters must be an object');
    expect(() => parseToolParameters({ type: 'object', extra: 1 })).toThrow('unknown field parameters.extra');
    expect(() => parseToolParameters({ type: 'array', properties: {} })).toThrow('parameters.type must be "object"');
    expect(() => parseToolParameters({ type: 'object', properties: 'x' })).toThrow(
      'parameters.properties must be an object',
    );
    expect(() => parseToolParameters({ type: 'object', properties: {}, required: ['nope'] })).toThrow(
      'parameters.required must list properties it declares',
    );
    expect(() => parseToolParameters({ type: 'object', properties: {}, required: [42] })).toThrow(
      'parameters.required must list properties it declares',
    );
  });

  it('one property schema is checked wholly: type, description, minimum, enum, unknown field, non-object', () => {
    const p = (schema: unknown): unknown =>
      (() => parseToolParameters({ type: 'object', properties: { a: schema } }))();
    expect(() => p('x')).toThrow('parameters.properties.a must be an object');
    expect(() => p({ type: 'object', bogus: 1 })).toThrow('unknown field parameters.properties.a.bogus');
    expect(() => p({ type: 'list' })).toThrow(
      'parameters.properties.a.type must be "string", "integer", "number", "boolean" or "array"',
    );
    expect(() => p({ type: 'string', description: 3 })).toThrow('parameters.properties.a.description must be a string');
    expect(() => p({ type: 'string', minimum: 1 })).toThrow(
      'parameters.properties.a.minimum must be a number, on an integer or number',
    );
    expect(() => p({ type: 'integer', minimum: 'x' })).toThrow('minimum must be a number');
    expect(() => p({ type: 'integer', enum: ['a'] })).toThrow(
      'parameters.properties.a.enum must be a non-empty list of strings, on a string',
    );
    expect(() => p({ type: 'string', enum: [] })).toThrow('enum must be a non-empty list');
    expect(() => p({ type: 'string', enum: [1] })).toThrow('enum must be a non-empty list of strings');
    // The valid forms carry through: minimum on a number, enum on a string, both optional fields absent.
    expect(p({ type: 'number', minimum: 0.5 })).toEqual({
      type: 'object',
      properties: { a: { type: 'number', minimum: 0.5 } },
    });
    expect(p({ type: 'string', enum: ['a', 'b'] })).toEqual({
      type: 'object',
      properties: { a: { type: 'string', enum: ['a', 'b'] } },
    });
    expect(p({ type: 'boolean' })).toEqual({ type: 'object', properties: { a: { type: 'boolean' } } });
  });

  it("takes a maximum on an integer or a number — alone, equal to its minimum or above it — and names one on a string or a boolean, one not a number and one below its minimum (the cleanup review's R2-SEM-104)", () => {
    const p = (schema: unknown): unknown => parseToolParameters({ type: 'object', properties: { a: schema } });
    expect([
      p({ type: 'integer', minimum: 1, maximum: 10 }),
      p({ type: 'integer', maximum: 10 }),
      p({ type: 'integer', minimum: 3, maximum: 3 }),
      p({ type: 'number', minimum: -0.5, maximum: 0.5, description: 'x' }),
    ]).toStrictEqual([
      { type: 'object', properties: { a: { type: 'integer', minimum: 1, maximum: 10 } } },
      { type: 'object', properties: { a: { type: 'integer', maximum: 10 } } },
      { type: 'object', properties: { a: { type: 'integer', minimum: 3, maximum: 3 } } },
      { type: 'object', properties: { a: { type: 'number', minimum: -0.5, maximum: 0.5, description: 'x' } } },
    ]);
    const NOT_A_BOUND = {
      name: 'ToolSchemaInvalid',
      problem: 'parameters.properties.a.maximum must be a number, on an integer or number',
    };
    expect({
      string: thrown(() => p({ type: 'string', maximum: 1 })),
      boolean: thrown(() => p({ type: 'boolean', maximum: 1 })),
      text: thrown(() => p({ type: 'integer', maximum: '1' })),
      below: thrown(() => p({ type: 'integer', minimum: 2, maximum: 1 })),
      belowOnNumber: thrown(() => p({ type: 'number', minimum: 0.5, maximum: 0.25 })),
    }).toStrictEqual({
      string: NOT_A_BOUND,
      boolean: NOT_A_BOUND,
      text: NOT_A_BOUND,
      below: { name: 'ToolSchemaInvalid', problem: 'parameters.properties.a.maximum must be at least its minimum, 2' },
      belowOnNumber: {
        name: 'ToolSchemaInvalid',
        problem: 'parameters.properties.a.maximum must be at least its minimum, 0.5',
      },
    });
  });
});

describe('array schemas (the code review R1-DESIGN-003)', () => {
  const p = (schema: unknown): unknown => parseToolParameters({ type: 'object', properties: { a: schema } });
  const A = 'parameters.properties.a';

  it('refuses minItems and maxItems on anything but an array, naming the key, as it refuses items', () => {
    const refusals = ['string', 'integer', 'number', 'boolean'].flatMap((type) => [
      thrown(() => p({ type, minItems: 1 })),
      thrown(() => p({ type, maxItems: 1 })),
      thrown(() => p({ type, items: { type: 'string' } })),
    ]);
    const each = [
      { name: 'ToolSchemaInvalid', problem: `${A}.minItems belongs on an array` },
      { name: 'ToolSchemaInvalid', problem: `${A}.maxItems belongs on an array` },
      { name: 'ToolSchemaInvalid', problem: `${A}.items belongs on an array` },
    ];
    expect(refusals).toStrictEqual([...each, ...each, ...each, ...each]);
  });

  it("refuses them on an array's element too, which is never an array", () => {
    expect([
      thrown(() => p({ type: 'array', items: { type: 'string', minItems: 1 } })),
      thrown(() => p({ type: 'array', items: { type: 'string', maxItems: 1 } })),
      thrown(() => p({ type: 'array', items: { type: 'array' } })),
    ]).toStrictEqual([
      { name: 'ToolSchemaInvalid', problem: `${A}.items.minItems belongs on an array` },
      { name: 'ToolSchemaInvalid', problem: `${A}.items.maxItems belongs on an array` },
      { name: 'ToolSchemaInvalid', problem: `${A}.items.type must not be "array"` },
    ]);
  });

  it('refuses a length that is not a positive integer, and a maxItems below its minItems', () => {
    expect([
      thrown(() => p({ type: 'array', minItems: 0 })),
      thrown(() => p({ type: 'array', minItems: 1.5 })),
      thrown(() => p({ type: 'array', minItems: '1' })),
      thrown(() => p({ type: 'array', maxItems: 0 })),
      thrown(() => p({ type: 'array', maxItems: 1.5 })),
      thrown(() => p({ type: 'array', maxItems: '1' })),
      thrown(() => p({ type: 'array', minItems: 3, maxItems: 2 })),
    ]).toStrictEqual([
      { name: 'ToolSchemaInvalid', problem: `${A}.minItems must be a positive integer` },
      { name: 'ToolSchemaInvalid', problem: `${A}.minItems must be a positive integer` },
      { name: 'ToolSchemaInvalid', problem: `${A}.minItems must be a positive integer` },
      { name: 'ToolSchemaInvalid', problem: `${A}.maxItems must be a positive integer` },
      { name: 'ToolSchemaInvalid', problem: `${A}.maxItems must be a positive integer` },
      { name: 'ToolSchemaInvalid', problem: `${A}.maxItems must be a positive integer` },
      { name: 'ToolSchemaInvalid', problem: `${A}.maxItems must not be below minItems` },
    ]);
  });

  it('carries an array with its items and either length, alone or equal, and an array with none', () => {
    const items = { type: 'string', description: 'One' };
    expect([
      p({ type: 'array' }),
      p({ type: 'array', items }),
      p({ type: 'array', items, minItems: 1 }),
      p({ type: 'array', items, maxItems: 2 }),
      p({ type: 'array', items, minItems: 2, maxItems: 2 }),
    ]).toStrictEqual(
      [
        { type: 'array' },
        { type: 'array', items },
        { type: 'array', items, minItems: 1 },
        { type: 'array', items, maxItems: 2 },
        { type: 'array', items, minItems: 2, maxItems: 2 },
      ].map((a) => ({ type: 'object', properties: { a } })),
    );
  });

  it("holds an array's length and each element to its schema: its type, enum, minimum and maximum", () => {
    const parameters = parseToolParameters({
      type: 'object',
      properties: {
        words: { type: 'array', items: { type: 'string', enum: ['a', 'b'] }, minItems: 1, maxItems: 2 },
        counts: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 5 } },
        any: { type: 'array' },
      },
    });
    expect(
      [
        { words: [] },
        { words: ['a', 'b', 'a'] },
        { words: 'a' },
        { words: [1] },
        { words: ['a', 'c'] },
        { counts: [1, 0] },
        { counts: [5, 6] },
        { counts: [1.5] },
        { words: ['a'] },
        { words: ['b', 'a'], counts: [1, 5], any: [1, 'x', null] },
        { counts: [] },
      ].map((args) => argumentsProblem(parameters, args)),
    ).toStrictEqual([
      'argument "words" must have at least 1 item(s)',
      'argument "words" must have at most 2 item(s)',
      'argument "words" must be a array',
      'argument "words" must be a array',
      'argument "words[1]" must be one of a, b',
      'argument "counts[1]" must be at least 1',
      'argument "counts[1]" must be at most 5',
      'argument "counts" must be a array',
      null,
      null,
      null,
    ]);
  });
});

describe('names Object.prototype has (the code review R1-DESIGN-004)', () => {
  const NAMES = ['toString', 'constructor', 'valueOf', 'hasOwnProperty'];

  it('a required argument so named is missing until it is sent', () => {
    expect(
      NAMES.map((name) => {
        const parameters = parseToolParameters({
          type: 'object',
          properties: { [name]: { type: 'string' } },
          required: [name],
        });
        return [
          argumentsProblem(parameters, {}),
          argumentsProblem(parameters, { [name]: 'sent' }),
          argumentsProblem(parameters, { [name]: 1 }),
        ];
      }),
    ).toStrictEqual(
      NAMES.map((name) => [`missing required argument "${name}"`, null, `argument "${name}" must be a string`]),
    );
  });

  it('an argument so named that no property declares is unknown', () => {
    const parameters = parseToolParameters({ type: 'object', properties: {} });
    const sent = [...NAMES.map((name) => ({ [name]: 'x' })), JSON.parse('{"__proto__": "x"}') as unknown];
    expect(sent.map((args) => argumentsProblem(parameters, args))).toStrictEqual([
      ...NAMES.map((name) => `unknown argument "${name}"`),
      'unknown argument "__proto__"',
    ]);
  });

  it('a property named __proto__ stays a property, never the prototype of the rest', () => {
    const parameters = parseToolParameters(
      JSON.parse('{"type": "object", "properties": {"__proto__": {"type": "string"}}, "required": ["__proto__"]}'),
    );
    expect(Object.keys(parameters.properties)).toStrictEqual(['__proto__']);
    expect(Object.getPrototypeOf(parameters.properties)).toBe(Object.prototype);
    expect(
      [
        {},
        JSON.parse('{"__proto__": "x"}'),
        JSON.parse('{"__proto__": 1}'),
        JSON.parse('{"__proto__": "x", "type": 1}'),
      ].map((args) => argumentsProblem(parameters, args)),
    ).toStrictEqual([
      'missing required argument "__proto__"',
      null,
      'argument "__proto__" must be a string',
      'unknown argument "type"',
    ]);
  });
});

describe('argumentsProblem', () => {
  const parameters = parseToolParameters({
    type: 'object',
    properties: {
      name: { type: 'string' },
      count: { type: 'integer', minimum: 3 },
      ratio: { type: 'number' },
      flag: { type: 'boolean' },
      kind: { type: 'string', enum: ['a', 'b'] },
    },
    required: ['name'],
  });

  it('each problem names its argument; a good call is null', () => {
    expect(argumentsProblem(parameters, 'x')).toBe('the arguments are not a JSON object');
    expect(argumentsProblem(parameters, {})).toBe('missing required argument "name"');
    expect(argumentsProblem(parameters, { name: 'a', extra: 1 })).toBe('unknown argument "extra"');
    expect(argumentsProblem(parameters, { name: 3 })).toBe('argument "name" must be a string');
    expect(argumentsProblem(parameters, { name: 'a', count: 3.5 })).toBe('argument "count" must be a safe integer');
    // 2 ** 53 is an integer no file offset can take: refused, as a float count is.
    expect(argumentsProblem(parameters, { name: 'a', count: 2 ** 53 })).toBe('argument "count" must be a safe integer');
    expect(argumentsProblem(parameters, { name: 'a', count: 2 })).toBe('argument "count" must be at least 3');
    expect(argumentsProblem(parameters, { name: 'a', ratio: Number.NaN })).toBe('argument "ratio" must be a number');
    expect(argumentsProblem(parameters, { name: 'a', flag: 'yes' })).toBe('argument "flag" must be a boolean');
    expect(argumentsProblem(parameters, { name: 'a', kind: 'c' })).toBe('argument "kind" must be one of a, b');
    // A tool with no required list checks values only.
    expect(argumentsProblem(parseToolParameters({ type: 'object', properties: {} }), { x: 1 })).toBe(
      'unknown argument "x"',
    );
    expect(argumentsProblem(parameters, { name: 'a', count: 4, ratio: 0.5, flag: true, kind: 'b' })).toBeNull();
  });

  it("names a value above its maximum, an integer's or a number's, and takes one at either bound (the cleanup review's R2-SEM-104)", () => {
    const bounded = parseToolParameters({
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 5 }, share: { type: 'number', maximum: 0.5 } },
    });
    expect(
      [{ limit: 6 }, { limit: 0 }, { share: 0.51 }, { limit: 5 }, { limit: 1 }, { share: 0.5 }, { share: -1e9 }].map(
        (args) => argumentsProblem(bounded, args),
      ),
    ).toStrictEqual([
      'argument "limit" must be at most 5',
      'argument "limit" must be at least 1',
      'argument "share" must be at most 0.5',
      null,
      null,
      null,
      null,
    ]);
  });
});

const goodTool = {
  name: 'hold',
  description: 'Hold.',
  parameters: { type: 'object', properties: {} },
  class: 'files',
  timeoutMs: 5_000,
};

describe('parseImageManifest', () => {
  it('parses a whole manifest, defaults omitted optional fields, and nulls an absent stateSchema', () => {
    expect(
      parseImageManifest(
        { tools: [goodTool], answerTools: ['reply'], keepsMemory: true, eraseUser: true, stateSchema: 2 },
        'm.json',
      ),
    ).toEqual({
      tools: [{ ...goodTool, class: 'files', timeoutMs: 5_000, parameters: { type: 'object', properties: {} } }],
      answerTools: ['reply'],
      keepsMemory: true,
      eraseUser: true,
      stateSchema: 2,
    });
    expect(parseImageManifest({ tools: [] }, 'm.json')).toEqual({
      tools: [],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
    });
  });

  it("takes a tool's integer parameter with both bounds, and names a maximum below its minimum or on a string by file and key (the cleanup review's R2-SEM-104)", () => {
    const withLimit = (limit: unknown) => ({
      ...goodTool,
      parameters: { type: 'object', properties: { limit } },
    });
    const bounded = withLimit({ type: 'integer', minimum: 1, maximum: 5, description: 'How many' });
    expect(parseImageManifest({ tools: [bounded] }, 'm.json')).toStrictEqual({
      tools: [bounded],
      answerTools: [],
      keepsMemory: false,
      eraseUser: false,
      stateSchema: null,
    });
    expect({
      below: thrown(() =>
        parseImageManifest({ tools: [withLimit({ type: 'integer', minimum: 5, maximum: 1 })] }, 'm.json'),
      ),
      string: thrown(() => parseImageManifest({ tools: [withLimit({ type: 'string', maximum: 1 })] }, 'm.json')),
    }).toStrictEqual({
      below: {
        name: 'ImageManifestInvalid',
        file: 'm.json',
        problem: 'tools[0].parameters.properties.limit.maximum must be at least its minimum, 5',
      },
      string: {
        name: 'ImageManifestInvalid',
        file: 'm.json',
        problem: 'tools[0].parameters.properties.limit.maximum must be a number, on an integer or number',
      },
    });
  });

  it('every refusal names the file and the key', () => {
    const bad = (raw: unknown, problem: string): void => {
      expect(() => parseImageManifest(raw, 'm.json')).toThrow(
        new RegExp(`^m\\.json: ${problem.replaceAll('.', '\\.')}`),
      );
    };
    bad([], 'top level must be an object');
    bad({ bogus: 1 }, 'unknown field bogus');
    bad({}, 'missing field tools \\(a list; \\[\\] for an image with no tools of its own\\)');
    bad({ tools: 'x' }, 'missing field tools');
    bad({ tools: [], answerTools: 'x' }, 'answerTools must be a list of tool names');
    bad({ tools: [], answerTools: ['9bad'] }, 'answerTools\\[0\\] must match');
    bad({ tools: [], answerTools: ['hold', 'hold'] }, 'answerTools\\[1\\] "hold" is declared twice');
    bad({ tools: [], keepsMemory: false }, 'keepsMemory must be true');
    bad({ tools: [], eraseUser: 1 }, 'eraseUser must be true');
    bad({ tools: [], stateSchema: 0 }, 'stateSchema must be a positive integer');
    bad({ tools: [], stateSchema: 1.5 }, 'stateSchema must be a positive integer');
    // The tool itself: non-object, closed keys, name, duplicate, description, class, timeout, nested parameters.
    bad({ tools: ['x'] }, 'tools\\[0\\] must be an object');
    bad({ tools: [{ ...goodTool, bogus: 1 }] }, 'unknown field tools\\[0\\].bogus');
    bad({ tools: [{ ...goodTool, name: '9bad' }] }, 'tools\\[0\\].name must match');
    bad({ tools: [goodTool, { ...goodTool }] }, 'tools\\[1\\].name "hold" is declared twice');
    bad({ tools: [{ ...goodTool, description: '' }] }, 'tools\\[0\\].description must be a non-empty string');
    bad({ tools: [{ ...goodTool, class: 'other' }] }, 'tools\\[0\\].class must be');
    bad({ tools: [{ ...goodTool, timeoutMs: 0 }] }, 'tools\\[0\\].timeoutMs must be an integer in 1..60000');
    bad({ tools: [{ ...goodTool, timeoutMs: 60_001 }] }, 'tools\\[0\\].timeoutMs must be an integer in 1..60000');
    bad({ tools: [{ ...goodTool, timeoutMs: 1.5 }] }, 'tools\\[0\\].timeoutMs must be an integer in 1..60000');
    bad({ tools: [{ ...goodTool, parameters: 'x' }] }, 'tools\\[0\\].parameters must be an object');
    // An ImageManifestInvalid, named so, with file and problem fields.
    try {
      parseImageManifest({ tools: [], bogus: 1 }, 'm.json');
      expect.unreachable('parseImageManifest threw nothing');
    } catch (error) {
      expect(error).toBeInstanceOf(ImageManifestInvalid);
      expect((error as ImageManifestInvalid).file).toBe('m.json');
      expect((error as ImageManifestInvalid).problem).toBe('unknown field bogus');
    }
  });
});

describe('moduleToolWireName', () => {
  it('joins module and command with a double underscore', () => {
    expect(moduleToolWireName('weather', 'current')).toBe('weather__current');
  });

  it('refuses a module or command outside the wire pattern, and a joined name over 64 characters, naming it', () => {
    expect(() => moduleToolWireName('9bad', 'current')).toThrow(ModuleToolNameInvalid);
    expect(() => moduleToolWireName('weather', 'Nine Lives')).toThrow(ModuleToolNameInvalid);
    try {
      moduleToolWireName('weather', 'BAD');
      expect.unreachable('moduleToolWireName threw nothing');
    } catch (error) {
      expect(error).toBeInstanceOf(ModuleToolNameInvalid);
      expect((error as ModuleToolNameInvalid).module).toBe('weather');
      expect((error as ModuleToolNameInvalid).command).toBe('BAD');
      expect((error as Error).message).toBe('module tool weather/BAD: the command name must match /^[a-z][a-z0-9_]*$/');
    }
    const long = `${'c'.repeat(30)}__${'m'.repeat(40)}`;
    expect(() => moduleToolWireName('c'.repeat(30), 'm'.repeat(40))).toThrow(
      `module tool ${'c'.repeat(30)}/${'m'.repeat(40)}: its wire name ${long} is ${long.length.toString()} characters, over 64`,
    );
  });
});
