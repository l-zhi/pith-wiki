import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

/** Compile the server's actual JSON Schema, without passing through zodToJsonSchema.
 * Each schema gets its own registry: a reused $id cannot select another tool's schema.
 * No remote $ref loading, coercion, default insertion, or removal of caller fields.
 */
export function compileMcpSchema(schema: Record<string, unknown>): ValidateFunction {
  const dialect = schema.$schema;
  if (dialect !== undefined && dialect !== 'https://json-schema.org/draft/2020-12/schema'
    && dialect !== 'http://json-schema.org/draft-07/schema#'
    && dialect !== 'http://json-schema.org/draft-07/schema') {
    throw new Error('Unsupported JSON Schema dialect');
  }
  const Constructor = typeof dialect === 'string' && dialect.includes('draft-07') ? Ajv : Ajv2020;
  const ajv = new Constructor({
    strictSchema: true, strictTypes: false, strictTuples: false, strictRequired: false,
    allowUnionTypes: true, allErrors: false, validateSchema: true,
  });
  addFormats.default(ajv);
  const validate = ajv.compile(schema);
  if ('$async' in validate) throw new Error('Async JSON Schema validation is not supported');
  return validate;
}
