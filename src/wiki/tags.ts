import { z } from 'zod';

/** Decisions live with the Markdown they describe; old files need no backfill. */
export const TagStateSchema = z.object({
  format: z.literal('pith-tags-v1'),
  legacy: z.array(z.string()), manual: z.array(z.string()),
  suggested: z.array(z.string()), rejected: z.array(z.string()),
}).strict().refine(value => {
  const all = [...value.legacy, ...value.manual, ...value.suggested, ...value.rejected];
  return new Set(all).size === all.length;
}, 'Tag decisions must be distinct');
export type TagState = z.infer<typeof TagStateSchema>;
export const TagDecisionSchema = z.object({ tag: z.string().min(1).max(200), decision: z.enum(['confirm', 'reject']) }).strict();
export type TagDecision = z.infer<typeof TagDecisionSchema>;
export const TagReviewSchema = z.object({ state: TagStateSchema, writable: z.boolean() }).strict();
export type TagReview = z.infer<typeof TagReviewSchema>;
export const activeTags = (state: TagState) => [...state.legacy, ...state.manual, ...state.suggested];
export function initialTags(tags: string[], origin: 'legacy' | 'manual' | 'suggested'): TagState {
  return { format: 'pith-tags-v1', legacy: [], manual: [], suggested: [], rejected: [], [origin]: [...new Set(tags)] };
}
export function decideTag(state: TagState, { tag, decision }: TagDecision): TagState {
  const next = { ...state };
  for (const key of ['legacy', 'manual', 'suggested', 'rejected'] as const) next[key] = state[key].filter(value => value !== tag);
  next[decision === 'confirm' ? 'manual' : 'rejected'].push(tag);
  return next;
}
export function editTagSet(state: TagState, tags: string[]): TagState {
  let next = state;
  const before = new Set(activeTags(state)), after = new Set(tags);
  for (const tag of before) if (!after.has(tag)) next = decideTag(next, { tag, decision: 'reject' });
  for (const tag of after) if (!before.has(tag)) next = decideTag(next, { tag, decision: 'confirm' });
  return next;
}
/** External edits to the actual tags remain authoritative. Unknown metadata is
 * preserved and never overwritten by a coincidentally matching property name. */
export function reviewTags(tags: string[], stored: unknown): TagReview {
  const result = TagStateSchema.safeParse(stored);
  return { state: result.success ? editTagSet(result.data, tags) : initialTags(tags, 'legacy'),
    writable: stored === undefined || result.success };
}
export function tagDecisionKey(state: TagState): string {
  return JSON.stringify([state.legacy, state.manual, state.suggested, state.rejected].map(tags => [...tags].sort()));
}
