import { z } from 'zod';
import type { ToolDef } from './index.js';
import { truncatePayload } from './safety.js';
import { WeReadClient, WeReadError } from '../skills/weread.js';
import { beginWeReadAccess, weReadCapability } from '../skills/wereadAccess.js';

const paramsSchema = z.object({
  api_name: z.string().describe('Read endpoint, e.g. /user/notebooks or /readdata/detail. /_list discovers available endpoints.'),
  params: z.record(z.unknown()).optional().describe('Flat business parameters; credentials, api_name and skill_version are controlled by pith.'),
});
export interface WereadGatewayResult { ok: boolean; status?: number; body?: string; error?: string; timedOut?: boolean }

/** Both API chats and the legacy MCP host use the same persisted service policy. */
export const wereadGatewayTool: ToolDef<typeof paramsSchema> = {
  name: 'weread_gateway',
  description: 'Read WeRead bookshelf, personal highlights/thoughts and reading statistics within the capabilities enabled in Skills & Integrations. Never downloads whole paid books. Credentials are injected by pith.',
  parameters: paramsSchema,
  jsonSchema: { type: 'object', properties: {
    api_name: { type: 'string', description: paramsSchema.shape.api_name.description },
    params: { type: 'object', additionalProperties: true, description: paramsSchema.shape.params.description },
  }, required: ['api_name'], additionalProperties: false },
  handler: async ({ api_name, params }, ctx): Promise<WereadGatewayResult> => {
    let access: ReturnType<typeof beginWeReadAccess> | undefined;
    let client: WeReadClient | undefined;
    try {
      const capability = weReadCapability(api_name);
      access = beginWeReadAccess(capability, { signal: ctx.signal });
      const gate = access;
      client = new WeReadClient(() => { gate.check(); return gate.key; });
      // Callers cannot override the selected endpoint, transport version or authentication.
      const { api_name: _api, skill_version: _version, ...business } = params ?? {};
      const result = await client.query(api_name, business, access.signal);
      access.check();
      return { ok: true, status: 200, body: truncatePayload(JSON.stringify(result), ctx.config.maxToolPayloadBytes) };
    } catch (error) {
      const code = error instanceof WeReadError ? error.code : 'configuration';
      return { ok: false, error: `WeRead ${code}`, ...(code === 'timeout' ? { timedOut: true } : {}) };
    } finally { client?.close(); access?.close(); }
  },
};
