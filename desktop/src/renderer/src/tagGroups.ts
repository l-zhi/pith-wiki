export const TAG_GROUPS = [
  { id: 'ai', label: 'AI与模型' },
  { id: 'engineering', label: '开发与工程' },
  { id: 'work', label: '产品与工作' },
  { id: 'creation', label: '内容创作' },
  { id: 'learning', label: '阅读学习' },
  { id: 'life', label: '生活健康' },
  { id: 'other', label: '其他标签' },
] as const;

type TagGroupId = typeof TAG_GROUPS[number]['id'];
type NamedGroupId = Exclude<TagGroupId, 'other'>;
type TagFacet = { tag: string; count: number };

const words = (value: string) => new Set(value.split(' '));

// A small browsing vocabulary, not semantic truth or a saved taxonomy. Specific
// content/engineering signals take precedence over broad AI signals: ai-video
// is creation, claude-code is engineering; unknown project names stay in other.
// Tie-break order: creation > engineering > AI > life > learning > work. Display
// order remains TAG_GROUPS; knowledge-management belongs to learning, not work.
const rules: ReadonlyArray<{
  id: NamedGroupId;
  english: ReadonlySet<string>;
  chinese: RegExp;
  phrases?: readonly string[];
}> = [
  {
    id: 'creation',
    english: words('video videos filmmaking film photography photo illustration animation audio podcast writing copywriting storytelling content creator creation creative art seedance midjourney sora'),
    chinese: /视频|影视|摄影|拍摄|剪辑|分镜|配音|播客|写作|文案|创作|插画|绘画|动画|自媒体|公众号/u,
  },
  {
    id: 'engineering',
    english: words('code coding programming developer development engineering frontend backend fullstack devops api sdk typescript javascript python rust golang java swift react vue nodejs docker kubernetes git github sql database debugging testing retry reliability resilience errors architecture deployment'),
    chinese: /编程|开发|代码|前端|后端|全栈|架构|数据库|运维|部署|调试|软件测试|重试|可靠性|接口|工程/u,
  },
  {
    id: 'ai',
    english: words('ai llm llms agent agents rag nlp transformer transformers attention embedding embeddings prompt prompts inference finetuning alignment retrieval ranking openai anthropic claude chatgpt gpt gemini deepseek'),
    chinese: /人工智能|大模型|语言模型|智能体|机器学习|深度学习|神经网络|提示词|多模态|模型推理|模型训练/u,
    phrases: ['machine learning', 'deep learning', 'neural network'],
  },
  {
    id: 'life',
    english: words('health healthcare medical dental fitness exercise nutrition sleep family parenting travel shopping food cooking lifestyle wellbeing'),
    chinese: /健康|医疗|口腔|洗牙|体检|护理|健身|运动|营养|睡眠|家庭|育儿|旅行|旅游|出行|购物|消费|饮食|烹饪|生活/u,
  },
  {
    id: 'learning',
    english: words('reading read book books weread learning study education course tutorial notes note knowledge philosophy thinking cognition research paper papers'),
    chinese: /读书|阅读|书评|学习|教育|课程|教程|笔记|知识|哲学|思维|认知|研究|论文/u,
  },
  {
    id: 'work',
    english: words('product prd business strategy management project productivity workflow marketing growth sales startup finance expense invoice reimbursement meeting career hiring leadership ux ui design'),
    chinese: /产品|需求|商业|业务|战略|管理|项目|工作|职场|效率|流程|营销|增长|销售|创业|财务|发票|报销|会议|招聘|领导力|用户体验|界面设计/u,
  },
];

/** Classify only the display bucket. The original label remains the filter key. */
export function tagGroupId(tag: string): TagGroupId {
  const normalized = tag.normalize('NFKC').toLowerCase();
  // Full tokens support kebab/snake case, spaces and namespace separators.
  // Never use short substring tests: mail is not ai, and smart is not art.
  const tokens = normalized.match(/[a-z0-9]+/g) ?? [];
  const phraseText = ` ${tokens.join(' ')} `;
  for (const rule of rules) {
    if (rule.chinese.test(normalized) || tokens.some(token => rule.english.has(token))
      || rule.phrases?.some(phrase => phraseText.includes(` ${phrase} `))) return rule.id;
  }
  return 'other';
}

/** Keep every original facet, its exact label and its input order within a group. */
export function groupTagFacets(facets: readonly TagFacet[]): Array<{ id: TagGroupId; label: string; facets: TagFacet[] }> {
  const groups = new Map<TagGroupId, TagFacet[]>();
  for (const facet of facets) {
    const id = tagGroupId(facet.tag);
    const group = groups.get(id);
    if (group) group.push(facet);
    else groups.set(id, [facet]);
  }
  return TAG_GROUPS.flatMap(group => {
    const items = groups.get(group.id);
    return items ? [{ ...group, facets: items }] : [];
  });
}
