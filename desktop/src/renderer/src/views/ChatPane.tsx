import React from 'react';
import {
  AlertTriangle,
  ArrowUp,
  BookmarkPlus,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  MessageCircle,
  Paperclip,
  Plus,
  Quote,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { Button, IconButton, Spinner, TokenMeter, ToolApprovalCard } from '../ds';
import { parseScopeFromText, useStore, type ChatItem } from '../store';
import {
  confirmEntryValue,
  confirmSelfValue,
  descendValue,
  listLevel,
  parseMentionInput,
  type MentionEdit,
  type MentionLevelItem,
} from '../mentions';
import { groupTranscript } from '../chatProcess';
import { ChatProcess } from '../components/ChatProcess';
import type { EntryRefDTO } from '../../../shared/protocol';
import { chatImageUrl, MAX_CHAT_IMAGES, type ChatImage } from '../../../../../src/llm/chatImages.js';
import { CHAT_IMAGE_ACCEPT, clipboardImages, prepareChatImage } from '../chatImages';

/**
 * 右栏聊天（设计稿 ChatPane.jsx + Claude Code 会话语义）：
 * transcript（用户气泡 / assistant markdown / 工具过程行 / 内联审批卡）+
 * composer（⏎ 发送 · ⇧⏎ 换行 · /reset /digest · @scope）+ TokenMeter。
 */
export function ChatPane() {
  const activeSession = useStore((s) => s.activeSession);
  const chat = useStore((s) => (activeSession ? s.chat[activeSession] : undefined));
  const newSession = useStore((s) => s.newSession);
  const selectRuntime = useStore((s) => s.selectSessionRuntime);
  const [selectingRuntime, setSelectingRuntime] = React.useState(false);

  const { t } = useTranslation();
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const itemCount = chat?.items.length ?? 0;
  React.useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [itemCount, chat?.activity, activeSession]);

  return (
    <div
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--surface-window)',
      }}
    >
      <div
        className="pith-toolbar titlebar-drag"
        style={{
          flex: 'none',
          height: 'var(--titlebar-h)',
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '0 18px',
        }}
      >
        <MessageCircle size={17} style={{ color: 'var(--status-brand)' }} />
        <span
          style={{ fontSize: 'var(--text-callout)', fontWeight: 600, color: 'var(--text-primary)' }}
        >
          {t('chat.title')}
        </span>
        <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>
          {t('chat.subtitle')}
        </span>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12 }}>
          <TokenMeter inTokens={chat?.usage.inTok ?? 0} outTokens={chat?.usage.outTok ?? 0} />
          <IconButton title={t('chat.newChat')} onClick={() => void newSession()}>
            <Plus size={17} />
          </IconButton>
        </div>
      </div>

      <div ref={scrollRef} style={{ flex: 1, overflowY: 'auto' }}>
        <div
          style={{
            maxWidth: 720,
            margin: '0 auto',
            padding: '28px 32px 24px',
            display: 'flex',
            flexDirection: 'column',
            gap: 18,
          }}
        >
          {!chat || chat.items.length === 0 ? (
            <EmptyHero />
          ) : (
            groupTranscript(chat.items).map(block => block.kind === 'process'
              ? <ChatProcess key={block.id} items={block.items}/>
              : <Item key={block.id} item={block.item}/>)
          )}
          {chat?.busy && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                color: 'var(--text-tertiary)',
                fontSize: 'var(--text-subhead)',
              }}
            >
              <Spinner size={13} />
              <span>{t('chat.thinking')}</span>
            </div>
          )}
        </div>
      </div>

      {chat?.runtimeSelection && !chat.readOnly && <div role="status" style={{ padding: '12px 24px', fontSize: 'var(--text-subhead)' }}>
        <p style={{ margin: '0 0 8px', color: 'var(--text-secondary)' }}>{t('chat.continueApiHint')}</p>
        <div style={{ display: 'flex', gap: 8 }}>
          {chat.runtimeSelection.available && <Button disabled={selectingRuntime || chat.busy} onClick={async () => {
            if (!activeSession) return;
            setSelectingRuntime(true);
            try { await selectRuntime(activeSession); } finally { setSelectingRuntime(false); }
          }}>{t('chat.continueApi', { provider: chat.runtimeSelection.available.provider, model: chat.runtimeSelection.available.model })}</Button>}
          <Button variant="ghost" onClick={() => useStore.getState().openSettings('models')}>{t('chat.otherApi')}</Button>
        </div>
      </div>}
      <Composer />
    </div>
  );
}

function EmptyHero() {
  const { t } = useTranslation();
  return (
    <div style={{ textAlign: 'center', padding: '80px 0 40px', color: 'var(--text-tertiary)' }}>
      <Sparkles size={30} style={{ opacity: 0.5 }} />
      <p
        style={{
          margin: '14px 0 4px',
          fontSize: 'var(--text-headline)',
          fontWeight: 600,
          color: 'var(--text-secondary)',
        }}
      >
        {t('chat.heroTitle')}
      </p>
      <p style={{ margin: 0, fontSize: 'var(--text-subhead)' }}>{t('chat.heroSub')}</p>
    </div>
  );
}

/* ───────── transcript items ───────── */

function Item({ item }: { item: ChatItem }) {
  const answerApproval = useStore((s) => s.answerApproval);
  const { t } = useTranslation();

  switch (item.kind) {
    case 'user':
      return (
        <div className="pith-fade-up" style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <div
            style={{
              maxWidth: '78%',
              padding: '10px 15px',
              background: 'var(--accent)',
              color: 'var(--text-on-accent)',
              borderRadius: 'var(--radius-card)',
              borderBottomRightRadius: 'var(--radius-xs)',
              fontSize: 'var(--text-body)',
              lineHeight: 'var(--leading-snug)',
              boxShadow: '0 1px 2px rgba(0,0,0,0.10)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {Boolean(item.images?.length) && <div className="chat-message-images">
              {item.images?.map((image, index) => <img key={index} src={chatImageUrl(image)}
                loading="lazy" alt={t('chat.imageNumber', { number: index + 1 })} />)}
            </div>}
            {item.text && <div>{item.text}</div>}
          </div>
        </div>
      );

    case 'assistant':
      return (
        <div className="pith-fade-up" style={{ display: 'flex', gap: 12 }}>
          <div
            style={{
              width: 28,
              height: 28,
              flex: 'none',
              borderRadius: '50%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'var(--status-brand-soft)',
              color: 'var(--status-brand)',
            }}
          >
            <Sparkles size={15} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 3, minWidth: 0 }}>
              <span
                style={{
                  fontSize: 'var(--text-subhead)',
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                }}
              >
                pith
              </span>
              {item.runtime && <span
                title={t('chat.responseModel', { provider: item.runtime.provider, model: item.runtime.model })}
                aria-label={t('chat.responseModel', { provider: item.runtime.provider, model: item.runtime.model })}
                style={{ fontSize: 'var(--text-caption)', color: 'var(--text-secondary)',
                  minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >{item.runtime.model}</span>}
            </div>
            <div className="pith-md">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{ a: LocalLink, code: CodeOrPath }}
              >
                {linkifyLocalPaths(item.text)}
              </ReactMarkdown>
            </div>
            <MessageActions text={item.text} />
            {item.refs && item.refs.length > 0 && <ReferencesBlock refs={item.refs} kind="cited" />}
            {item.browsed && item.browsed.length > 0 && (
              <ReferencesBlock refs={item.browsed} kind="browsed" />
            )}
          </div>
        </div>
      );

    case 'tool':
      return <ChatProcess items={[item]}/>;

    case 'approval':
      return (
        <div className="pith-fade-up" style={{ marginLeft: 40 }}>
          <ToolApprovalCard
            kind={item.approvalKind}
            path={item.path}
            preview={item.preview}
            decided={item.decided}
            onApprove={() => answerApproval(item.approvalId, 'yes')}
            onAlways={() => answerApproval(item.approvalId, 'always')}
            onDeny={() => answerApproval(item.approvalId, 'no')}
          />
        </div>
      );

    case 'error':
      return <ErrorItem text={item.text} />;

    case 'note':
      return (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            color: 'var(--text-tertiary)',
            fontSize: 'var(--text-subhead)',
          }}
        >
          <ChevronRight size={13} style={{ opacity: 0.6 }} />
          <span>{item.text}</span>
        </div>
      );

    case 'artifact':
      return <ArtifactCard path={item.path} name={item.name} />;
  }
}

/**
 * 把普通文本里的 file:// URL 和绝对路径包成 markdown 链接，让它们可点击。
 * 跳过代码块/行内代码（```…``` 与 `…`），避免破坏示例代码；用负向后瞻避免二次包裹已有链接。
 */
function linkifyLocalPaths(md: string): string {
  const parts = md.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((seg, i) => {
      if (i % 2 === 1) return seg; // 代码段原样保留
      return seg.replace(
        /(?<![[(<\w])(file:\/\/\/?[^\s)]+|\/[^\s)]*\.[A-Za-z0-9]{1,8})/g,
        (m) => `[${m}](${m})`,
      );
    })
    .join('');
}

/** 统一交给系统打开：http(s) → 浏览器，本地路径 / file:// → 默认应用。会把 file:// 转成文件系统路径并解码。 */
function openTarget(raw: string) {
  let target = raw.trim();
  if (target.startsWith('file://')) target = target.replace(/^file:\/\//, '');
  if (!/^https?:\/\//i.test(target)) {
    try {
      target = decodeURIComponent(target);
    } catch {
      /* 非法转义序列则用原值 */
    }
  }
  void window.pith.openSource(target);
}

/** 单段文本是否"像"一个可打开的本地目标：file:// URL，或以扩展名结尾的绝对路径。 */
function looksLikeLocalPath(s: string): boolean {
  const t = s.trim();
  if (t.includes('\n')) return false;
  if (/^file:\/\//i.test(t)) return true;
  return t.startsWith('/') && /\.[A-Za-z0-9]{1,8}$/.test(t);
}

/** 聊天正文里的链接统一交给系统打开，绝不让 webview 跳走。 */
function LocalLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  return (
    <a
      href={href ?? '#'}
      onClick={(e) => {
        e.preventDefault();
        if (href) openTarget(href);
      }}
      style={{ cursor: 'pointer' }}
    >
      {children}
    </a>
  );
}

/**
 * 行内 code 渲染：内容若是一个本地文件路径 / file:// URL，就渲染成可点击（点开用系统应用打开）；
 * 否则保持普通 code 样式。模型常把路径放在反引号里，linkifyLocalPaths 会跳过 code 段，故在这里补上。
 */
function CodeOrPath({
  children,
  node: _node,
  ...rest
}: React.HTMLAttributes<HTMLElement> & { node?: unknown }) {
  const text =
    typeof children === 'string'
      ? children
      : Array.isArray(children)
        ? children.filter((c) => typeof c === 'string').join('')
        : '';
  if (text && looksLikeLocalPath(text)) {
    return (
      <code
        onClick={() => openTarget(text)}
        title={text}
        style={{ cursor: 'pointer', color: 'var(--status-brand)', textDecoration: 'underline' }}
      >
        {children}
      </code>
    );
  }
  return <code {...rest}>{children}</code>;
}

/** Output cards open the safe in-app reader; Finder remains a separate explicit action. */
function ArtifactCard({ path, name }: { path: string; name: string }) {
  const { t } = useTranslation();
  const openOutput = useStore(s => s.openOutput);
  return (
    <div
      className="pith-fade-up"
      style={{
        marginLeft: 40,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '10px 12px',
        background: 'var(--surface-card)',
        border: '0.5px solid var(--separator)',
        borderRadius: 'var(--radius-md)',
        boxShadow: 'var(--ring-card)',
      }}
    >
      <FileText size={16} style={{ flex: 'none', color: 'var(--status-brand)' }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: 'var(--text-subhead)',
            fontWeight: 600,
            color: 'var(--text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {name}
        </div>
        <div
          title={path}
          style={{
            fontSize: 'var(--text-caption)',
            color: 'var(--text-quaternary)',
            fontFamily: 'var(--font-mono)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {path}
        </div>
      </div>
      <Button size="sm" variant="secondary" onClick={() => void openOutput(path)}>
        <ExternalLink size={13} /> {t('chat.artifactOpen')}
      </Button>
      <IconButton
        aria-label={t('chat.artifactReveal')}
        title={t('chat.artifactReveal')}
        onClick={() => void window.pith.revealSource(path)}
      >
        <FolderOpen size={15} />
      </IconButton>
    </div>
  );
}

/** 把 LLM/网络层的技术报错粗分类，映射到一句人话提示；无法识别返回 null（显示原文）。 */
function classifyChatError(raw: string): 'Auth' | 'Network' | 'Timeout' | 'Rate' | null {
  const s = raw.toLowerCase();
  if (/401|unauthor|invalid.*key|authentication|forbidden|\bapi[ _-]?key\b/.test(s)) return 'Auth';
  if (/enotfound|econnrefused|fetch failed|network|getaddrinfo|socket hang|\bdns\b/.test(s))
    return 'Network';
  if (/timeout|etimedout|timed out|\baborted\b/.test(s)) return 'Timeout';
  if (/429|rate[ _-]?limit|quota|insufficient|too many/.test(s)) return 'Rate';
  return null;
}

/** 会话出错气泡：识别得出的错误显示人话 + 「打开设置」入口，原始报错收进可展开详情。 */
function ErrorItem({ text }: { text: string }) {
  const { t } = useTranslation();
  const cls = classifyChatError(text);
  const friendly = cls ? t(`error.chat${cls}`) : null;
  const showSettings = cls === 'Auth' || cls === 'Network';
  return (
    <div style={{ display: 'flex', gap: 12 }}>
      <div
        style={{
          width: 28,
          height: 28,
          flex: 'none',
          borderRadius: '50%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--status-dead-soft)',
          color: 'var(--status-dead)',
        }}
      >
        <AlertTriangle size={15} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: 'var(--text-body)',
            color: 'var(--status-dead)',
            lineHeight: 'var(--leading-relaxed)',
            wordBreak: 'break-word',
          }}
        >
          {friendly ?? text}
        </div>
        {showSettings && (
          <button
            type="button"
            onClick={() => useStore.getState().openSettings('models')}
            style={{
              marginTop: 6,
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              padding: 0,
              fontSize: 'var(--text-subhead)',
              fontWeight: 600,
              color: 'var(--accent)',
            }}
          >
            {t('error.openSettings')} →
          </button>
        )}
        {friendly && (
          <details style={{ marginTop: 6 }}>
            <summary
              style={{ cursor: 'pointer', fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}
            >
              {t('error.detail')}
            </summary>
            <pre
              style={{
                margin: '6px 0 0',
                padding: '8px 10px',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--surface-sunken)',
                font: 'var(--font-code)',
                fontSize: 'var(--text-caption)',
                color: 'var(--text-secondary)',
                whiteSpace: 'pre-wrap',
                overflow: 'auto',
                maxHeight: 140,
              }}
            >
              {text}
            </pre>
          </details>
        )}
      </div>
    </div>
  );
}

/**
 * 助手回答末尾的可收起区：列出本回合的来源条目，点击打开 Reader。
 * kind='cited'：真正取用的引用；kind='browsed'：仅 wiki_list 翻菜单浏览过的候选（默认折叠、更弱）。
 */
function ReferencesBlock({ refs, kind }: { refs: EntryRefDTO[]; kind: 'cited' | 'browsed' }) {
  const { t } = useTranslation();
  const openEntry = useStore((s) => s.openEntry);
  const label =
    kind === 'cited'
      ? t('chat.cited', { count: refs.length })
      : t('chat.browsed', { count: refs.length });
  // 默认收起：只显示 eyebrow 标签 + 数量 + 折叠箭头；点击展开为一排 .pith-cite chips。
  // browsed（仅浏览过的候选）可能很多（截图里 47 个），收起避免占满半屏；cited 同样收起保持一致。
  const [open, setOpen] = React.useState(false);
  const accent = kind === 'cited';
  return (
    <div style={{ marginTop: 12 }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          border: 'none',
          background: 'transparent',
          cursor: 'pointer',
          padding: 0,
          fontSize: 'var(--text-caption)',
          fontWeight: 600,
          letterSpacing: 'var(--tracking-wide)',
          textTransform: 'uppercase',
          color: 'var(--text-quaternary)',
        }}
      >
        <Quote size={12} />
        {label}
        <ChevronRight
          size={12}
          style={{
            transform: open ? 'rotate(90deg)' : 'none',
            transition: 'transform var(--dur-fast) var(--ease-standard)',
          }}
        />
      </button>
      {open && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          {refs.map((r) => (
            <button
              key={`${r.sourceJobId ? `source:${r.sourceJobId}` : r.wikiPath ?? r.id}:${r.sourceAnchor ? `${r.sourceAnchor.revision}:${r.sourceAnchor.start}:${r.sourceAnchor.end}` : ''}`}
              type="button"
              className="pith-cite"
              onClick={() => void openEntry(r.id, r.collection, r.wikiPath, r.sourceJobId, r.sourceAnchor)}
              title={r.sourceAnchor ? `${r.title} · ${r.sourceAnchor.quote}` : r.collection ? `${r.collection} / ${r.title}` : r.title}
              style={accent ? undefined : { color: 'var(--text-tertiary)', fontWeight: 500 }}
            >
              <FileText
                size={12}
                style={{ color: accent ? 'var(--accent)' : 'var(--text-quaternary)', flex: 'none' }}
              />
              <span style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {r.title}{r.sourceAnchor ? r.sourceAnchor.page ? ` · PDF 第 ${r.sourceAnchor.page} 页` : ' · 原文片段' : ''}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * assistant 消息底部操作行：复制原始 markdown / 总结入库。
 * 「总结」= 把当前对话快照水合成新 Entry 落进 output 集合（/digest 同链路），
 * 进度与结果以 note 形式出现在消息流末尾。
 */
function MessageActions({ text }: { text: string }) {
  const { t } = useTranslation();
  const digestSession = useStore((s) => s.digestSession);
  const busy = useStore((s) =>
    s.activeSession ? (s.chat[s.activeSession]?.busy ?? false) : false,
  );
  const [copied, setCopied] = React.useState(false);

  const copy = () => {
    window.pith.copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const btn: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    padding: '4px 9px',
    border: 'none',
    cursor: 'pointer',
    borderRadius: 'var(--radius-sm)',
    background: 'transparent',
    color: 'var(--text-tertiary)',
    fontSize: 'var(--text-caption)',
    fontWeight: 600,
    transition: 'background var(--dur-fast), color var(--dur-fast)',
  };

  return (
    <div style={{ display: 'flex', gap: 4, marginTop: 8, marginLeft: -9 }}>
      <button
        type="button"
        style={copied ? { ...btn, color: 'var(--status-done)' } : btn}
        onClick={copy}
        onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--surface-hover)')}
        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
        {copied ? t('chat.copied') : t('chat.copy')}
      </button>
      <button
        type="button"
        style={btn}
        title={t('chat.digestTooltip')}
        disabled={busy}
        onClick={() => void digestSession()}
        onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--surface-hover)')}
        onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
      >
        <BookmarkPlus size={13} />
        {t('chat.digestButton')}
      </button>
    </div>
  );
}

/* ───────── composer ───────── */

/** 引用选择器的一行：合成的「全选」项（钉住当前所在文件夹）+ 目录树列举项。 */
type PickerRow = { kind: 'all'; pathSegs: string[] } | MentionLevelItem;

function Composer() {
  const { t } = useTranslation();
  const send = useStore((s) => s.send);
  const abort = useStore((s) => s.abort);
  const resetSession = useStore((s) => s.resetSession);
  const digestSession = useStore((s) => s.digestSession);
  const collections = useStore((s) => s.collections);
  const mentionTree = useStore((s) => s.mentionTree);
  const activeSession = useStore((s) => s.activeSession);
  const chat = useStore((s) => (activeSession ? s.chat[activeSession] : undefined));
  const boot = useStore((s) => s.boot);
  const switchProvider = useStore((s) => s.switchProvider);
  const composerDraft = useStore((s) => s.composerDraft);

  const [text, setText] = React.useState('');
  const [imageDraft, setImageDraft] = React.useState<{ sessionId: string; images: ChatImage[] }>();
  const [imageError, setImageError] = React.useState('');
  const [readingImages, setReadingImages] = React.useState(false);
  const imageInput = React.useRef<HTMLInputElement>(null);
  const imageRead = React.useRef<symbol | undefined>(undefined);
  const images = imageDraft?.sessionId === activeSession ? imageDraft?.images ?? [] : [];
  const editable = Boolean(boot?.ready && activeSession && !chat?.readOnly && !chat?.runtimeSelection);
  const imageMode = boot?.chatImageMode;
  const canAttachImages = imageMode === 'vision' || imageMode === 'ocr';
  const imageUnavailableKey = imageMode === undefined ? 'chat.imageRestart' : 'chat.imageUnsupported';
  React.useEffect(() => {
    setImageError('');
    setReadingImages(false);
    return () => { imageRead.current = undefined; };
  }, [activeSession]);
  // textarea 光标位置（@-mention 检测锚点）。onChange/onSelect 同步。
  const [cursor, setCursor] = React.useState(0);
  const taRef = React.useRef<HTMLTextAreaElement>(null);

  // Reader「在聊天中打开」的预填
  React.useEffect(() => {
    if (composerDraft !== null) {
      setText(composerDraft);
      setCursor(composerDraft.length);
      useStore.setState({ composerDraft: null });
      taRef.current?.focus();
    }
  }, [composerDraft]);

  const busy = chat?.busy ?? false;
  const showSlash = !images.length && text.startsWith('/') && !text.includes(' ') && text.length > 1;
  const slashHints = [
    { cmd: '/digest', desc: t('chat.slashDigest') },
    { cmd: '/reset', desc: t('chat.slashReset') },
  ];
  const slashMatches = slashHints.filter((s) => s.cmd.startsWith(text));

  /* ── @-mention 引用选择器 ── */
  const [mentionSel, setMentionSel] = React.useState(0);
  // Esc 关闭当前 mention 弹层；任何 onChange 复位（重新打字即再开）。
  const [mentionClosed, setMentionClosed] = React.useState(false);
  // 程序化改写输入后要恢复的光标（在 layout effect 里落位，避免 React 受控输入把光标弹到末尾）。
  const pendingCursor = React.useRef<number | null>(null);

  const mentionInput = React.useMemo(
    () => (mentionTree ? parseMentionInput(text, cursor) : null),
    [mentionTree, text, cursor],
  );
  const mentionItems = React.useMemo<MentionLevelItem[]>(
    () =>
      mentionInput && mentionTree
        ? listLevel(mentionTree, mentionInput.pathSegs, mentionInput.partial)
        : [],
    [mentionInput, mentionTree],
  );
  // 未输入过滤词时，每层顶部插一个「全选」= 选中当前文件夹整体（默认高亮）。
  const rows = React.useMemo<PickerRow[]>(
    () =>
      mentionInput && mentionInput.partial === ''
        ? [{ kind: 'all', pathSegs: mentionInput.pathSegs }, ...mentionItems]
        : mentionItems,
    [mentionInput, mentionItems],
  );
  const showMention = !showSlash && !mentionClosed && rows.length > 0;
  const mSel = Math.min(mentionSel, Math.max(0, rows.length - 1));
  // 键盘 ↑↓ 导航时把高亮行滚进可视区（列表可能长于弹层高度）。
  const activeRowRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [mSel]);

  React.useLayoutEffect(() => {
    if (pendingCursor.current !== null && taRef.current) {
      const c = pendingCursor.current;
      pendingCursor.current = null;
      taRef.current.focus();
      taRef.current.setSelectionRange(c, c);
      setCursor(c);
    }
  });

  const applyEdit = (edit: MentionEdit) => {
    setText(edit.value);
    setMentionSel(0);
    pendingCursor.current = edit.cursor;
  };
  // 选中一行（Enter / Tab / 单击统一入口）：
  //   全选 → 钉住当前所在文件夹整体；目录 → 进入下一层；条目 → 确认插入。
  // 「锁定整个文件夹为范围」由该层的「全选」负责，所以点目录只负责下钻。
  const activateRow = (row: PickerRow) => {
    if (!mentionInput) return;
    if (row.kind === 'all') applyEdit(confirmSelfValue(text, cursor, mentionInput.pathSegs));
    else if (row.kind === 'dir')
      applyEdit(descendValue(text, cursor, mentionInput.pathSegs, row.segment));
    else applyEdit(confirmEntryValue(text, cursor, row.segment, row));
  };

  // textarea 值 / 光标变更的统一入口：同步 text + cursor，并重新开启 mention 弹层。
  const onText = (value: string, caret: number) => {
    setText(value);
    setCursor(caret);
    setMentionSel(0);
    setMentionClosed(false);
  };

  const addImages = async (files: File[]) => {
    if (!files.length || !activeSession || !editable || imageRead.current) return;
    if (useStore.getState().chat[activeSession]?.busy) { setImageError(t('chat.imageBusy')); return; }
    if (!canAttachImages) { setImageError(t(imageUnavailableKey)); return; }
    if (files.length + images.length > MAX_CHAT_IMAGES) {
      setImageError(t('chat.imageLimit', { count: MAX_CHAT_IMAGES }));
      return;
    }
    const reading = Symbol();
    imageRead.current = reading;
    setReadingImages(true);
    setImageError('');
    try {
      const added = await Promise.all(files.map(prepareChatImage));
      if (imageRead.current !== reading || useStore.getState().activeSession !== activeSession) return;
      setImageDraft(current => ({
        sessionId: activeSession, images: [...(current?.sessionId === activeSession ? current.images : []), ...added],
      }));
    } catch {
      if (imageRead.current === reading) setImageError(t('chat.imageReadError'));
    } finally {
      if (imageRead.current === reading) {
        imageRead.current = undefined;
        setReadingImages(false);
      }
    }
  };

  const submit = async () => {
    const t = text.trim();
    if ((!t && !images.length) || !editable || busy || imageRead.current || (images.length && !canAttachImages)) return;
    let scope;
    try { scope = parseScopeFromText(t, collections); } catch (error) {
      useStore.getState().handleEvent({ kind: 'engine.notice', level: 'error', text: (error as Error).message });
      return;
    }
    setText('');
    setImageError('');
    if (!images.length && t === '/reset') {
      void resetSession();
      return;
    }
    if (!images.length && (t === '/digest' || t.startsWith('/digest '))) {
      const col = t.split(/\s+/)[1];
      void digestSession(col);
      return;
    }
    const accepted = await send(t, scope, images);
    if (!images.length) return;
    if (accepted) {
      setImageDraft(current => current === imageDraft ? undefined : current);
    } else if (useStore.getState().activeSession === activeSession) {
      setText(current => current || text);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // 中文输入法的确认键也是 Enter：composition 进行中（isComposing / keyCode 229）
    // 绝不能提交，否则消息带着未上屏的拼音发出去、上屏文本残留在输入框里。
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    // @-mention 弹层打开时优先吃掉导航键（不提交、不换行）。
    if (showMention) {
      const row = rows[mSel];
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionSel(Math.min(rows.length - 1, mSel + 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionSel(Math.max(0, mSel - 1));
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionClosed(true);
        return;
      }
      if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && row) {
        e.preventDefault();
        activateRow(row);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  return (
    <div style={{ flex: 'none', padding: '0 32px 22px' }}>
      <div style={{ maxWidth: 720, margin: '0 auto', position: 'relative' }}>
        {showSlash && slashMatches.length > 0 && (
          <div
            style={{
              position: 'absolute',
              bottom: '100%',
              left: 0,
              right: 0,
              marginBottom: 8,
              background: 'var(--surface-raised)',
              borderRadius: 'var(--radius-md)',
              boxShadow: 'var(--shadow-popover), var(--ring-card)',
              padding: 6,
              zIndex: 5,
            }}
          >
            {slashMatches.map((s) => (
              <button
                key={s.cmd}
                type="button"
                onClick={() => {
                  setText(s.cmd + (s.cmd === '/digest' ? ' ' : ''));
                  taRef.current?.focus();
                }}
                style={{
                  display: 'flex',
                  gap: 10,
                  width: '100%',
                  padding: '8px 10px',
                  border: 'none',
                  borderRadius: 'var(--radius-sm)',
                  background: 'transparent',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <code style={{ font: 'var(--font-code)', color: 'var(--accent)', fontWeight: 600 }}>
                  {s.cmd}
                </code>
                <span style={{ fontSize: 'var(--text-subhead)', color: 'var(--text-secondary)' }}>
                  {s.desc}
                </span>
              </button>
            ))}
          </div>
        )}

        {showMention && (
          <div
            style={{
              position: 'absolute',
              bottom: '100%',
              left: 0,
              right: 0,
              marginBottom: 8,
              background: 'var(--surface-raised)',
              borderRadius: 'var(--radius-md)',
              boxShadow: 'var(--shadow-popover), var(--ring-card)',
              padding: 6,
              zIndex: 5,
              maxHeight: 280,
              overflowY: 'auto',
            }}
          >
            {/* 当前所在路径面包屑：xxx/xxx 层级，告诉用户钻到了哪一层。 */}
            {mentionInput && mentionInput.pathSegs.length > 0 && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '4px 10px 8px',
                  marginBottom: 2,
                  borderBottom: '1px solid var(--separator)',
                  fontSize: 'var(--text-caption)',
                  color: 'var(--text-tertiary)',
                }}
              >
                <FolderOpen size={12} style={{ flex: 'none', color: 'var(--text-quaternary)' }} />
                <span
                  style={{
                    fontWeight: 600,
                    color: 'var(--text-secondary)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {mentionInput.pathSegs.join('/')}/
                </span>
              </div>
            )}
            {rows.map((row, i) => {
              const active = i === mSel;
              const key = row.kind === 'all' ? 'all' : `${row.kind}:${row.kind === 'entry' ? row.wikiPath ?? row.sourceJobId ?? row.segment : row.segment}`;
              // 主文案 + 右侧灰字（全选：范围目标；目录：条数；条目：所属集合）。
              const label =
                row.kind === 'all'
                  ? t('chat.mentionAll')
                  : row.kind === 'dir'
                    ? `${row.segment}/`
                    : row.label;
              const meta =
                row.kind === 'all'
                  ? row.pathSegs.length === 0
                    ? t('chat.mentionAllRoot')
                    : `${row.pathSegs.join('/')}/`
                  : row.kind === 'dir'
                    ? t('chat.mentionDirCount', { count: row.count ?? 0 })
                    : row.wikiPath ?? row.collection;
              return (
                <button
                  key={key}
                  type="button"
                  ref={active ? activeRowRef : undefined}
                  // 目录 → 进入下一层；全选 / 条目 → 确认插入（与键盘一致）。
                  onMouseDown={(e) => {
                    e.preventDefault(); // 别让 textarea 失焦
                    activateRow(row);
                  }}
                  onMouseEnter={() => setMentionSel(i)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    width: '100%',
                    padding: '8px 10px',
                    border: 'none',
                    borderRadius: 'var(--radius-sm)',
                    background: active ? 'var(--surface-sunken)' : 'transparent',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  {row.kind === 'all' ? (
                    <Check size={14} style={{ flex: 'none', color: 'var(--accent)' }} />
                  ) : row.kind === 'dir' ? (
                    <FolderOpen size={14} style={{ flex: 'none', color: 'var(--accent)' }} />
                  ) : (
                    <FileText size={14} style={{ flex: 'none', color: 'var(--text-tertiary)' }} />
                  )}
                  <span
                    style={{
                      fontSize: 'var(--text-subhead)',
                      color: 'var(--text-primary)',
                      fontWeight: row.kind === 'entry' ? 500 : 600,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      maxWidth: 260,
                    }}
                  >
                    {label}
                  </span>
                  <span
                    style={{
                      marginLeft: 'auto',
                      flex: '0 1 auto', minWidth: 0, maxWidth: '45%',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      fontSize: 'var(--text-caption)',
                      color: 'var(--text-quaternary)',
                    }}
                    title={meta}
                  >
                    {meta}
                  </span>
                </button>
              );
            })}
            <div
              style={{
                padding: '4px 10px 2px',
                fontSize: 'var(--text-caption)',
                color: 'var(--text-quaternary)',
              }}
            >
              {t('chat.mentionHint')}
            </div>
          </div>
        )}

        <div
          className="pith-card"
          style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          {images.length > 0 && <>
            <div className="chat-image-draft">
              {images.map((image, index) => <div className="chat-image-preview" key={index}>
                <img src={chatImageUrl(image)} alt={t('chat.imageNumber', { number: index + 1 })} />
                <IconButton title={t('chat.removeImage', { number: index + 1 })} disabled={busy} onClick={() => {
                  setImageDraft(current => current?.sessionId === activeSession
                    ? { ...current, images: current.images.filter((_, i) => i !== index) } : current);
                  setImageError('');
                }}><X size={14} /></IconButton>
              </div>)}
            </div>
            <div className="chat-image-feedback">{t(imageMode === 'vision' ? 'chat.imageVisionHint'
              : imageMode === 'ocr' ? 'chat.imageOcrHint' : imageUnavailableKey)}</div>
          </>}
          {readingImages && <div className="chat-image-feedback" role="status">{t('chat.imageReading')}</div>}
          {imageError && <div className="chat-image-feedback" role="alert">{imageError}</div>}
          <textarea
            ref={taRef}
            rows={2}
            className="pith-composer"
            placeholder={
              !boot?.ready
                ? t('chat.composerNeedsProvider')
                : t('chat.composerPlaceholder')
            }
            value={text}
            onPaste={event => {
              const files = clipboardImages(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              void addImages(files);
            }}
            onChange={(e) => onText(e.target.value, e.target.selectionStart ?? e.target.value.length)}
            // 光标移动（点击 / 方向键 / 选区）也要更新 @-mention 锚点。
            onSelect={(e) => setCursor((e.target as HTMLTextAreaElement).selectionStart ?? cursor)}
            onKeyDown={onKeyDown}
            disabled={!boot?.ready || Boolean(chat?.readOnly || chat?.runtimeSelection)}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <input ref={imageInput} type="file" multiple accept={CHAT_IMAGE_ACCEPT} hidden onChange={event => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              void addImages(files);
            }} />
            <IconButton title={t('chat.attachImage')} disabled={!editable || busy || readingImages} onClick={() => {
              if (canAttachImages) imageInput.current?.click();
              else setImageError(t(imageUnavailableKey));
            }}><Paperclip size={16} /></IconButton>
            <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-quaternary)' }}>
              {t('chat.sendHint')}
            </span>
            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 'var(--text-caption)',
                  color: 'var(--text-quaternary)',
                }}
              >
                <Sparkles size={12} />
                {!boot?.ready ? (
                  <Button variant="ghost" size="sm" disabled={!boot} onClick={() => useStore.getState().openSettings('models')}>
                    {boot ? t('nav.configureModel') : t('nav.loading')}
                  </Button>
                ) : boot.providers.length > 0 ? (
                  <select
                    value={boot?.provider ?? ''}
                    onChange={(e) => void switchProvider(e.target.value)}
                    title={t('chat.switchProvider')}
                    style={{
                      fontSize: 'var(--text-caption)',
                      color: 'var(--text-quaternary)',
                      background: 'transparent',
                      border: 'none',
                      outline: 'none',
                      cursor: 'pointer',
                      fontFamily: 'var(--font-sans)',
                      padding: 0,
                    }}
                  >
                    {!boot?.providers.some(p => p.name === boot.provider) && <option value={boot?.provider ?? ''} disabled>{t('chat.chooseApi')}</option>}
                    {boot?.providers.map((p) => (
                      <option key={p.name} value={p.name}>
                        {p.model || p.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  (boot?.model ?? '')
                )}
              </span>
              {busy ? (
                <Button
                  variant="secondary"
                  size="sm"
                  iconLeft={<Square size={13} />}
                  onClick={() => abort()}
                >
                  {t('chat.stop')}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  iconRight={<ArrowUp size={15} />}
                  onClick={() => void submit()}
                  disabled={!editable || readingImages || (!text.trim() && !images.length) || Boolean(images.length && !canAttachImages)}
                >
                  {t('chat.send')}
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
