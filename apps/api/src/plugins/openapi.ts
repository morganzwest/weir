// OpenAPI 3.1 document generated from the route zod schemas (SPEC §8, FR-112, D-87, D-161),
// served without authentication at GET /v1/openapi.json. Only routes whose schema carries an
// `operationId` are public API operations; the others (health, internal hooks) stay out of the
// document. Register it before the routes so @fastify/swagger sees them as they are added.

import swagger from '@fastify/swagger';
import { webchatInboundSchema, webchatRepliesQuerySchema } from '@weir/schemas';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import { z } from 'zod';

const OPENAPI_PATH = '/v1/openapi.json';

export interface OpenApiOptions {
  /** Public base URL of the API, for example https://api.weir.morganwest.me. */
  serverUrl: string;
  version: string;
}

type TransformInput = Parameters<typeof jsonSchemaTransform>[0];

/** jsonSchemaTransform, hiding routes that are not public operations. */
function transform(input: TransformInput) {
  const operationId = (input.schema as { operationId?: unknown } | undefined)?.operationId;
  if (typeof operationId !== 'string') {
    return { schema: { hide: true }, url: input.url };
  }
  return jsonSchemaTransform(input);
}

export async function registerOpenApi(
  app: FastifyInstance,
  options: OpenApiOptions,
): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Weir HTTP API',
        version: options.version,
        description:
          'Send events, call contracts, read runs and the audit ledger, decide approvals, and keep flows in code. Authenticate with an API key from Developers > API keys: Authorization: Bearer <key>. Errors are RFC 9457 problem details (application/problem+json).',
      },
      servers: [{ url: options.serverUrl }],
      tags: [
        { name: 'Events', description: 'Send and read events' },
        { name: 'Contracts', description: 'List and call typed contracts' },
        { name: 'Runs', description: 'Read, retry and cancel flow runs' },
        { name: 'Approvals', description: 'List and decide approvals' },
        { name: 'Ledger', description: 'Read and verify the audit ledger' },
        { name: 'Flows', description: 'Read, save, validate and publish flows' },
        { name: 'Agents', description: 'List agents and the contracts they may call' },
        { name: 'Live updates', description: 'Server-sent events for runs, events and the ledger' },
        { name: 'Webhooks', description: 'Signed inbound deliveries' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'An API key (cdt_…) with the scope each operation names',
          },
        },
      },
    },
    transform,
    transformObject: jsonSchemaTransformObject,
  });

  let document: OpenApiDocument | null = null;
  app.get(OPENAPI_PATH, { schema: { hide: true } }, async (_request, reply) => {
    reply.header('cache-control', 'public, max-age=300');
    document ??= refineOpenApi(app.swagger() as unknown as OpenApiDocument);
    return document;
  });
}

// ---------------------------------------------------------------------------------------------
// What the route schemas cannot say (D-191): the problem+json media type of errors with one shared
// ProblemDetails schema, the rate limit headers, the live stream's event-stream body and the
// webhook bodies, which the routes read raw for the signature and so cannot declare.

type JsonObject = Record<string, unknown>;
interface MediaType {
  schema?: JsonObject;
}
interface ResponseObject {
  description?: string;
  content?: Record<string, MediaType>;
  headers?: Record<string, JsonObject>;
}
interface Operation {
  operationId?: string;
  responses?: Record<string, ResponseObject>;
  requestBody?: JsonObject;
}
interface OpenApiDocument {
  paths?: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
}

const PROBLEM_REF = { $ref: '#/components/schemas/ProblemDetails' };

const integerHeader = (description: string) => ({ description, schema: { type: 'integer' } });

/** SPEC §8 and D-131: the tighter bucket of the request. */
const RATE_LIMIT_HEADERS = {
  'RateLimit-Limit': integerHeader('Requests the bucket allows per window'),
  'RateLimit-Remaining': integerHeader('Requests left in the bucket'),
  'RateLimit-Reset': integerHeader('Seconds until the bucket is full again'),
};
const RETRY_AFTER = {
  'Retry-After': integerHeader('Seconds to wait before trying again'),
};

/** Operations limited by the gateway (publishing) or the in-process read buckets (D-192). */
const RATE_LIMITED = new Set([
  'publishEvent',
  'callContract',
  'receiveWebhook',
  'listRuns',
  'getRun',
  'retryRun',
  'cancelRun',
  'getEvent',
  'listApprovals',
  'decideApproval',
  'listLedger',
  'verifyLedger',
]);

/** JSON Schema of a request body schema, without the dialect marker. */
function bodySchema(schema: z.ZodType): JsonObject {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as JsonObject;
  return rest;
}

const REQUEST_BODIES: Record<string, JsonObject> = {
  receiveWebhook: {
    required: true,
    description:
      'The exact bytes you signed. A webhook takes any JSON object and publishes it as the event its endpoint maps; a web chat channel takes a guest message.',
    content: {
      'application/json': {
        schema: {
          oneOf: [
            {
              type: 'object',
              title: 'Webhook delivery',
              description: 'Any JSON object, published as the event data',
              additionalProperties: true,
            },
            { title: 'Web chat message', ...bodySchema(webchatInboundSchema) },
          ],
        },
      },
    },
  },
  listWebchatReplies: {
    required: true,
    description:
      'The conversation to read, and the last reply already shown. Signed like deliveries.',
    content: { 'application/json': { schema: bodySchema(webchatRepliesQuerySchema) } },
  },
};

/** Adds what the route schemas cannot express (D-191). Returns a new document. */
function refineOpenApi(source: OpenApiDocument): OpenApiDocument {
  const doc = structuredClone(source);
  let problemSchema: JsonObject | undefined;

  for (const methods of Object.values(doc.paths ?? {})) {
    for (const operation of Object.values(methods)) {
      const id = operation.operationId ?? '';
      for (const [status, response] of Object.entries(operation.responses ?? {})) {
        const code = Number(status);
        if (code >= 400) {
          const inline = Object.values(response.content ?? {})[0]?.schema;
          if (inline && !problemSchema) {
            const { description: _description, ...schema } = inline;
            problemSchema = schema;
          }
          response.content = { 'application/problem+json': { schema: PROBLEM_REF } };
        }
        if (RATE_LIMITED.has(id) && (code < 300 || code === 422 || code === 429)) {
          response.headers = {
            ...response.headers,
            ...RATE_LIMIT_HEADERS,
            ...(code === 429 ? RETRY_AFTER : {}),
          };
        }
      }
      if (id === 'streamLiveUpdates') {
        operation.responses = {
          200: {
            description:
              'An open stream: first a ready event, then one event per change named after its topic (events, runs, approvals, knowledge, ledger) with its id (pass it back as Last-Event-ID) and JSON data of IDs; reset when the stream cannot resume. Comments are heartbeats.',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          ...operation.responses,
        };
      }
      const body = REQUEST_BODIES[id];
      if (body) operation.requestBody = body;
    }
  }

  if (problemSchema) {
    doc.components = {
      ...doc.components,
      schemas: { ...doc.components?.schemas, ProblemDetails: problemSchema },
    };
  }
  return doc;
}
