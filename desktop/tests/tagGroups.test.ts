import { describe, expect, it } from 'vitest';
import { groupTagFacets, tagGroupId } from '../src/renderer/src/tagGroups';

describe('read-only tag browsing groups', () => {
  it('groups representative existing labels using a stable specific-before-broad rule', () => {
    const examples: Record<string, string[]> = {
      ai: ['agent', 'transformers', 'attention', 'rag', 'nlp', 'retrieval', 'ranking', 'AI/提示词', 'machine-learning'],
      engineering: ['claude-code', 'typescript', 'retry', 'reliability', 'errors', 'resilience', '开发/后端/API'],
      creation: ['ai-video', 'seedance', 'short-video', '公众号写作'],
      work: ['expense', '产品需求', 'workflow', '发票报销'],
      learning: ['philosophy', '阅读', '知识管理', 'knowledge-management', 'learning-project', 'book-notes'],
      life: ['travel', '口腔健康', '洗牙', 'family'],
      other: ['pith', 'OpenSci', '2026-11-30', '未明确主题'],
    };
    for (const [id, labels] of Object.entries(examples))
      for (const label of labels) expect(tagGroupId(label), label).toBe(id);
  });

  it('matches full English words across separators without false short-substring matches', () => {
    for (const label of ['mail', 'email', 'smart', 'capitalism', 'rapid', 'typescriptish', 'myagent', 'bookworm'])
      expect(tagGroupId(label), label).toBe('other');
    for (const label of ['tools:CLAUDE_CODE', 'tools/claude-code', 'Claude Code', '工程／TypeScript'])
      expect(tagGroupId(label), label).toBe('engineering');
    expect(tagGroupId('ＡＩ')).toBe('ai');
    expect(tagGroupId('deep_learning')).toBe('ai');
    expect(tagGroupId('deep/learningish')).toBe('other');
    expect(tagGroupId('art')).toBe('creation');
  });

  it('keeps labels and counts unchanged, including unknowns and zero-count candidates', () => {
    const facets = [
      { tag: 'OpenSci', count: 7 }, { tag: '写作', count: 0 },
      { tag: 'AI', count: 12 }, { tag: 'ai', count: 3 },
      { tag: 'Claude_Code', count: 2 }, { tag: '同名/项目', count: 4 },
      { tag: '阅读', count: 6 }, { tag: ' AI ', count: 1 },
    ];
    const before = structuredClone(facets);
    const groups = groupTagFacets(facets);
    expect(groups.map(group => group.id)).toEqual(['ai', 'engineering', 'work', 'creation', 'learning', 'other']);
    expect(groups.find(group => group.id === 'ai')?.facets).toEqual([facets[2], facets[3], facets[7]]);
    expect(groups.find(group => group.id === 'creation')?.facets).toEqual([facets[1]]);
    expect(groups.flatMap(group => group.facets)).toHaveLength(facets.length);
    expect(facets).toEqual(before);
    expect(groupTagFacets([])).toEqual([]);
  });
});
