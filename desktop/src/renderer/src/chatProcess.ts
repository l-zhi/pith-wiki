import type { ChatItem } from './store';

export type ToolItem = Extract<ChatItem, { kind: 'tool' }>;
export type TranscriptBlock = { kind: 'process'; id: string; items: ToolItem[] } | { kind: 'item'; id: string; item: ChatItem };

/** A display projection only: never merge across answers, approvals or errors. */
export function groupTranscript(items: ChatItem[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const item of items) {
    const previous = blocks[blocks.length - 1];
    if (item.kind === 'tool') {
      if (previous?.kind === 'process') previous.items.push(item);
      else blocks.push({ kind: 'process', id: item.id, items: [item] });
    } else blocks.push({ kind: 'item', id: item.id, item });
  }
  return blocks;
}

type ToolLabelKey = keyof typeof import('./i18n/zh').zh.chat.processLabels;
type ToolFailureHintKey = keyof typeof import('./i18n/zh').zh.chat.processFailureHints;

/** Explain only recognized service errors; never infer account requirements from arbitrary output. */
export function toolFailureHintKey(item: ToolItem): ToolFailureHintKey | undefined {
  if (item.ok !== false) return undefined;
  let error = item.preview.trim();
  try {
    const result: unknown = JSON.parse(error);
    if (!result || typeof result !== 'object' || !('error' in result) || typeof result.error !== 'string') return undefined;
    error = result.error;
  } catch { /* A plain exact error code is also a supported preview. */ }
  if (item.name === 'lark_read' && error === 'Lark user_required') return 'larkUserRequired';
  if (item.name === 'weread_gateway' && error === 'WeRead upgrade_required') return 'wereadUpgradeRequired';
  if (item.name === 'run_command' && error === 'Lark managed_connection: use lark_read or configure the connection in Skills & Integrations.') return 'larkManagedConnection';
  return undefined;
}

export function toolLabelKey(item: ToolItem): ToolLabelKey {
  let args: Record<string, unknown> = {};
  try { args = JSON.parse(item.argsPreview) ?? {}; } catch { /* Previews may be truncated. */ }
  if (item.name === 'skill') {
    if (args.name === 'weread' || args.name === 'weread-skills') return 'wereadSetup';
    if (typeof args.name === 'string' && args.name.startsWith('lark')) return 'larkSetup';
    return 'skill';
  }
  if (item.name === 'http_request') {
    const url = typeof args.url === 'string' ? args.url : /"url"\s*:\s*"([^"]+)"/.exec(item.argsPreview)?.[1];
    try {
      const host = new URL(url ?? '').hostname;
      if (host === 'weread.qq.com' || host.endsWith('.weread.qq.com')) return 'weread';
      if (host === 'open.feishu.cn' || host === 'open.larksuite.com') return 'lark';
    } catch { /* Unknown endpoints get a neutral label, never a guessed service. */ }
    return 'http';
  }
  const labels: Record<string, ToolLabelKey> = {
    weread_gateway: 'weread', lark_read: 'lark', wiki_grep: 'search', wiki_query: 'search',
    wiki_list: 'list', wiki_get: 'readWiki', wiki_read_source: 'readSource', read_file: 'readFile',
    list_dir: 'listFiles', write_file: 'writeFile', edit_file: 'editFile', run_command: 'command',
    wiki_ingest: 'collect', wiki_queue_add: 'queue', wiki_queue_status: 'queueStatus',
    schedule_add: 'scheduleAdd', schedule_list: 'scheduleList', schedule_update: 'scheduleUpdate',
    schedule_delete: 'scheduleDelete', schedule_status: 'scheduleStatus',
  };
  return labels[item.name] ?? 'external';
}
