// API documents for the tests of the daemon's side of an application's API (docs/plans/chat.md, step 7): the document a
// container describes itself with, as the daemon receives it, in the subset src/shared/api-document.ts accepts. One
// small counter API: a body in, a parameter, a query, and a stream, so a test of the route has an operation of each kind.

/** A JSON value a test builds a document from. */
type Json = { readonly [key: string]: unknown };

/** The longest an id and a name are, and the most a list holds. */
const ID_MAX = 64;
const NAME_MAX = 40;
const LIST_MAX = 50;

const ID: Json = { type: 'string', minLength: 1, maxLength: ID_MAX };
const NAME: Json = { type: 'string', minLength: 1, maxLength: NAME_MAX };
const COUNTER: Json = {
  type: 'object',
  properties: { id: ID, name: NAME, count: { type: 'integer', minimum: 0 } },
  required: ['id', 'name', 'count'],
};

const answerWith = (schema: Json): Json => ({
  '200': { description: 'Done.', content: { 'application/json': { schema } } },
});

/**
 * The counter API of major version `major`: `listCounters` (GET /counters, query `limit` an integer from 1 to 50),
 * `createCounter` (POST /counters, a `name` in the body), `getCounter` (GET /counters/{id}), `ping` (GET /ping, no
 * output) and `watchCounters` (GET /changes, a stream).
 */
export function counterDocument(major = 1): Json {
  return {
    openapi: '3.2.0',
    info: { title: 'Counter', version: `${String(major)}.0.0` },
    paths: {
      '/counters': {
        get: {
          operationId: 'listCounters',
          summary: 'Lists the counters.',
          parameters: [
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: LIST_MAX } },
          ],
          responses: answerWith({
            type: 'object',
            properties: { counters: { type: 'array', items: COUNTER, maxItems: LIST_MAX } },
            required: ['counters'],
          }),
        },
        post: {
          operationId: 'createCounter',
          summary: 'Creates a counter.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { name: NAME },
                  required: ['name'],
                },
              },
            },
          },
          responses: answerWith(COUNTER),
        },
      },
      '/counters/{id}': {
        get: {
          operationId: 'getCounter',
          summary: 'Gets a counter.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: ID }],
          responses: answerWith(COUNTER),
        },
      },
      '/ping': {
        get: { operationId: 'ping', summary: 'Answers with nothing.', responses: { '200': { description: 'Done.' } } },
      },
      '/changes': {
        get: {
          operationId: 'watchCounters',
          summary: 'Streams the changes.',
          responses: {
            '200': {
              description: 'The changes.',
              content: {
                'text/event-stream': {
                  itemSchema: {
                    type: 'object',
                    properties: { kind: { type: 'string', enum: ['created', 'changed'] }, id: ID },
                    required: ['kind', 'id'],
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}
