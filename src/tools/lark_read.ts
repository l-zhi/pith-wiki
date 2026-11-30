import { z } from 'zod';
import { LarkClient, LarkError, type LarkCommand, type LarkCommandResult } from '../skills/lark.js';
import { beginLarkAccess, larkDocumentCapability } from '../skills/larkAccess.js';
import { truncatePayload } from './safety.js';
import type { ToolDef } from './index.js';

export const LarkReadSchema = z.object({ action: z.enum(['search', 'spaces', 'nodes', 'document', 'permission']),
  query: z.string().optional(), space: z.string().optional(), parent: z.string().optional(), cursor: z.string().optional(), reference: z.string().optional() });
export type LarkReadInput = z.infer<typeof LarkReadSchema>;
export function larkReadCapability(input: LarkReadInput) {
  if (input.action === 'document' || input.action === 'permission') return larkDocumentCapability(input.reference ?? '');
  if (input.action === 'search') return 'documents' as const;
  return 'wiki' as const;
}
export async function readLarkData(input: LarkReadInput, options: { cwd: string; file?: string; signal?: AbortSignal;
  env?: NodeJS.ProcessEnv; execute?: (command: LarkCommand) => Promise<LarkCommandResult> }) {
  const request = LarkReadSchema.parse(input);
  const gate = beginLarkAccess(larkReadCapability(request), options);
  const client = new LarkClient({ cwd: options.cwd, profile: gate.record.profile, env: options.env, assertCurrent: gate.check }, options.execute);
  try {
    const result = request.action === 'search' ? await client.search(gate.record, request.query ?? '', request.cursor, gate.signal) :
      request.action === 'spaces' ? await client.spaces(gate.record, gate.signal) :
        request.action === 'nodes' ? await client.nodes(gate.record, request.space ?? '', request.parent, request.cursor, gate.signal) :
          request.action === 'permission' ? await client.viewPermission(gate.record, request.reference ?? '', gate.signal) :
          await client.document(gate.record, request.reference ?? '', gate.signal);
    gate.check(); return result;
  } finally { client.close(); gate.close(); }
}
export const larkReadTool: ToolDef<typeof LarkReadSchema> = {
  name: 'lark_read', description: 'Read Feishu/Lark documents using the user and capabilities saved in Skills & Integrations. Actions: search (query, cursor), spaces, nodes (space, parent, cursor), document or permission (reference: docx/wiki URL or document token). Permission checks current user view access and returns auth_result; a failed check is unknown, not a denial. Follow page cursors. Does not modify remote or local documents.',
  parameters: LarkReadSchema,
  handler: async (input, ctx) => {
    try { return { ok: true, body: truncatePayload(JSON.stringify(await readLarkData(input, { cwd: ctx.config.workspaceRoot, signal: ctx.signal })), ctx.config.maxToolPayloadBytes) }; }
    catch (error) { return { ok: false, error: `Lark ${error instanceof LarkError ? error.code : 'invalid_input'}` }; }
  },
};
