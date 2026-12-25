/**
 * Compares real answers of the public API with its OpenAPI file
 * (server#452): status, media type, required headers and content. Fields the
 * file does not name fail too, although receivers must ignore them: nothing
 * may get out that nobody described.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import { Ajv2020 } from 'ajv/dist/2020.js';

type Json = Record<string, unknown>;
interface Media { schema: Json; examples?: Record<string, { value: unknown }> }
interface Header { required?: boolean; schema: Json }
interface Answer { headers?: Record<string, Header>; content?: Record<string, Media> }
interface Operation { responses: Record<string, Answer>; requestBody?: { content: Record<string, Media> } }

const file = JSON.parse(readFileSync(new URL('../public-api.openapi.json', import.meta.url), 'utf8')) as Json;

/** Every object schema with named fields allows only those. */
function closed(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closed);
  if (node === null || typeof node !== 'object') return node;
  const out = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, k === 'example' || k === 'examples' ? v : closed(v)]));
  return 'properties' in out && 'type' in out && !('additionalProperties' in out) ? { ...out, additionalProperties: false } : out;
}

const spec = closed(file) as Json & { paths: Record<string, Record<string, Operation>>; components: { schemas: Record<string, Json> } };

const ajv = new Ajv2020({
  strict: true, allErrors: true, allowUnionTypes: true,
  formats: {
    uuid: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    // UTC, as the file promises.
    'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
  },
});
/** With the references of the file pointing to `$defs`: JSON Schema doesn't know the word "components". */
const asSchema = (node: unknown): Json => JSON.parse(JSON.stringify(node).replaceAll('"#/components/schemas/', '"spec#/$defs/')) as Json;
ajv.addSchema({ $id: 'spec', $defs: asSchema(spec.components.schemas) });

function resolve<T>(node: T | { $ref: string }): T {
  if (node === null || typeof node !== 'object' || !('$ref' in node)) return node;
  return node.$ref.replace(/^#\//, '').split('/').reduce<unknown>((at, k) => (at as Json)[k], spec) as T;
}

const compiled = new Map<string, ValidateFunction>();
function validator(schema: Json): ValidateFunction {
  const key = JSON.stringify(schema);
  let v = compiled.get(key);
  if (!v) compiled.set(key, v = ajv.compile(asSchema(schema)));
  return v;
}

function check(schema: Json, value: unknown, what: string): void {
  const validate = validator(schema);
  assert.ok(validate(value), `${what}: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value)}`);
}

/** Fails unless the answer is one the file describes for this path; returns its content. */
export async function assertDescribed(path: string, r: Response, method = 'get'): Promise<unknown> {
  const what = `${method.toUpperCase()} ${path} ${String(r.status)}`;
  const operation = spec.paths[path]?.[method];
  assert.ok(operation, `${what}: not in the OpenAPI file`);
  assert.ok(operation.responses[String(r.status)], `${what}: this status is not in the OpenAPI file`);
  const answer = resolve(operation.responses[String(r.status)] as Answer);
  for (const [name, h] of Object.entries(answer.headers ?? {})) {
    const header = resolve(h);
    const value = r.headers.get(name);
    if (header.required) assert.notEqual(value, null, `${what}: header ${name} is missing`);
    if (value !== null) check(header.schema, header.schema.type === 'integer' ? Number(value) : value, `${what}, header ${name}`);
  }
  const text = await r.text();
  if (!answer.content) {
    assert.equal(text, '', `${what}: no content is described`);
    return null;
  }
  const media = answer.content[r.headers.get('Content-Type') ?? ''];
  assert.ok(media, `${what}: media type ${String(r.headers.get('Content-Type'))} is not in the OpenAPI file`);
  const body = JSON.parse(text) as unknown;
  check(media.schema, body, what);
  return body;
}

/** Paths and methods of the file, for "everything described is served". */
export const describedOperations = Object.entries(spec.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => ({ path, method })));

/** The error codes the file names. */
export const describedCodes = ((spec.components.schemas.Problem?.properties as Record<string, Json>).code?.enum ?? []) as string[];

/** Whether the file allows this body for a request. */
export function requestDescribed(path: string, method: string, body: unknown): boolean {
  const schema = spec.paths[path]?.[method]?.requestBody?.content['application/json']?.schema;
  assert.ok(schema, `${method} ${path} takes no body`);
  return validator(schema)(body);
}

/** The examples in the file fit their own schemas. */
export function checkExamples(): number {
  let n = 0;
  for (const { path, method } of describedOperations) {
    for (const media of Object.values(spec.paths[path]?.[method]?.requestBody?.content ?? {})) {
      for (const [name, e] of Object.entries(media.examples ?? {})) {
        check(media.schema, e.value, `example ${name} for ${method} ${path}`);
        n++;
      }
    }
    for (const [status, a] of Object.entries(spec.paths[path]?.[method]?.responses ?? {})) {
      for (const media of Object.values(resolve(a).content ?? {})) {
        for (const [name, e] of Object.entries(media.examples ?? {})) {
          check(media.schema, e.value, `example ${name} of ${method} ${path} ${status}`);
          n++;
        }
      }
    }
  }
  return n;
}
