import React from 'react';
import { Blocks, Check, Copy, FlaskConical, KeyRound, Terminal, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Card, Input, Spinner } from '../ds';
import { useStore } from '../store';
import type {
  SkillCardDTO,
  SkillEnvDTO,
  SkillReqDTO,
  SkillTestResultDTO,
} from '../../../shared/protocol';

/**
 * 技能管理页：已安装技能与 bundled 建议清单共用现有注册表。
 * 点安装 = 复制 bundled → skillDirs[0] 并重建运行服务；已装且声明
 * auth_env 的 skill 在卡片内联配置 appkey（写 config.json secrets + process.env，即时生效，不重建）。
 */
export function Skills({ section }: { section?: 'skills' | 'lark' | 'weread' } = {}) {
  const { t } = useTranslation();
  const skills = useStore((s) => s.skills);
  const skillsBusy = useStore((s) => s.skillsBusy);
  const loading = useStore(s => s.skillsLoading);
  const error = useStore(s => s.skillsError);
  const reload = useStore(s => s.loadSkills);
  const installSkill = useStore((s) => s.installSkill);
  const removeSkill = useStore((s) => s.removeSkill);

  const onUninstall = (name: string) => {
    if (window.confirm(t('skills.confirmUninstall', { name }))) void removeSkill(name);
  };
  const feedback = <>
    {loading && <p role="status">{t('skills.loading')}</p>}
    {error && <div role="alert"><p>{error}</p><Button size="sm" disabled={skillsBusy || loading} onClick={() => void reload()}>{t('skills.refresh')}</Button></div>}
  </>;
  const disabled = skillsBusy || loading || Boolean(error);

  if (section) {
    const visible = skills.filter(skill => section === 'skills' ? !['lark', 'weread'].includes(skill.name) : skill.name === section);
    return <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {feedback}
      {visible.length ? visible.map(skill => <SkillCard key={skill.name} skill={skill} busy={disabled}
        onInstall={() => void installSkill(skill.name)} onUninstall={() => onUninstall(skill.name)} />)
        : !loading && !error && <p>{t('skills.empty')}</p>}
    </div>;
  }

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--surface-window)' }}>
      <div
        className="pith-toolbar titlebar-drag"
        style={{ flex: 'none', height: 'var(--titlebar-h)', display: 'flex', alignItems: 'center', gap: 12, padding: '0 18px' }}
      >
        <Blocks size={17} style={{ color: 'var(--text-secondary)' }} />
        <span style={{ fontSize: 'var(--text-callout)', fontWeight: 600, color: 'var(--text-primary)' }}>{t('skills.title')}</span>
        {skillsBusy && <Spinner size={13} />}
      </div>

      <div style={{ flex: 1, overflowY: 'auto' }}>
        <div style={{ maxWidth: 680, margin: '0 auto', padding: '32px 36px 64px', display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <h1 style={{ margin: 0, fontSize: 'var(--text-title-1)', fontWeight: 700, letterSpacing: 'var(--tracking-tight)', color: 'var(--text-primary)' }}>
              {t('skills.title')}
            </h1>
            <span style={{ fontSize: 'var(--text-subhead)', color: 'var(--text-tertiary)' }}>{t('skills.subtitle')}</span>
          </div>

          {feedback}
          {skills.length === 0 ? !loading && !error && (
            <div style={{ padding: '48px 0', textAlign: 'center', color: 'var(--text-tertiary)', fontSize: 'var(--text-subhead)' }}>
              {t('skills.empty')}
            </div>
          ) : (
            skills.map((sk) => <SkillCard key={sk.name} skill={sk} busy={disabled} onInstall={() => void installSkill(sk.name)} onUninstall={() => onUninstall(sk.name)} />)
          )}
        </div>
      </div>
    </div>
  );
}

function SkillCard({
  skill,
  busy,
  onInstall,
  onUninstall,
}: {
  skill: SkillCardDTO;
  busy: boolean;
  onInstall: () => void;
  onUninstall: () => void;
}) {
  const { t } = useTranslation();
  const needsKey = skill.installed && skill.requiredEnv.some((e) => !e.set);
  const needsBin = skill.requires.some((r) => !r.present);

  return (
    <Card padding="0">
      <div style={{ padding: '16px 20px', display: 'flex', alignItems: 'flex-start', gap: 14 }}>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 'var(--text-callout)', fontWeight: 600, color: 'var(--text-primary)' }}>{skill.name}</span>
            <Badge tone={skill.installed ? 'done' : 'neutral'} dot>
              {skill.installed ? t('skills.installed') : t('skills.available')}
            </Badge>
            {needsKey && <Badge tone="running">{t('skills.needsKey')}</Badge>}
            {needsBin && <Badge tone="running">{t('skills.needsBin')}</Badge>}
          </div>
          <span style={{ fontSize: 'var(--text-subhead)', color: 'var(--text-secondary)', lineHeight: 1.5 }}>{skill.description}</span>
        </div>
        <div style={{ flex: 'none' }}>
          {skill.installed ? (
            <Button size="sm" variant="ghost" iconLeft={<Trash2 size={13} />} disabled={busy} onClick={onUninstall}>
              {busy ? t('skills.uninstalling') : t('skills.uninstall')}
            </Button>
          ) : (
            <Button size="sm" variant="primary" disabled={busy} onClick={onInstall}>
              {busy ? t('skills.installing') : t('skills.install')}
            </Button>
          )}
        </div>
      </div>

      {/* 声明了 requires（CLI 集成型）→ 显示依赖二进制状态 + 安装/认证提示 */}
      {skill.requires.length > 0 && (
        <div style={{ borderTop: '0.5px solid var(--separator)', padding: '12px 20px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {skill.requires.map((req) => (
            <ReqField key={req.bin} req={req} />
          ))}
          {needsBin && <span style={{ fontSize: 'var(--text-caption)', color: 'var(--text-tertiary)' }}>{t('skills.cliAuthHint')}</span>}
        </div>
      )}

      {/* 已安装且声明了 auth_env → 内联配置 appkey */}
      {skill.installed && skill.requiredEnv.length > 0 && (
        <div style={{ borderTop: '0.5px solid var(--separator)', padding: '12px 20px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {skill.requiredEnv.map((env) => (
            <EnvField key={env.name} env={env} blocked={busy} />
          ))}
        </div>
      )}

      {/* 已安装且声明了自测探针 → 就地「测试」按钮（闭环验证是否可用） */}
      {skill.installed && skill.testable && <TestSection name={skill.name} blocked={busy} />}
    </Card>
  );
}

/** 技能自测：点一下跑 skill 声明的探针，就地显示可用 / 不可用 + 原因。 */
function TestSection({ name, blocked }: { name: string; blocked: boolean }) {
  const { t } = useTranslation();
  const testSkill = useStore((s) => s.testSkill);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<SkillTestResultDTO | null>(null);

  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await testSkill(name));
    } catch (e) {
      setResult({ ok: false, detail: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ borderTop: '0.5px solid var(--separator)', padding: '12px 20px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <Button
        size="sm"
        variant="secondary"
        iconLeft={busy ? <Spinner size={12} /> : <FlaskConical size={13} />}
        disabled={busy || blocked}
        onClick={() => void run()}
      >
        {busy ? t('skills.testing') : t('skills.test')}
      </Button>
      {result && (
        <>
          <Badge tone={result.ok ? 'done' : 'dead'} dot>
            {result.ok ? t('skills.testPass') : t('skills.testFail')}
          </Badge>
          {result.detail && (
            <code
              style={{
                fontSize: 'var(--text-caption)',
                color: 'var(--text-tertiary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                flex: 1,
                minWidth: 0,
              }}
              title={result.detail}
            >
              {result.detail}
            </code>
          )}
        </>
      )}
    </div>
  );
}

function ReqField({ req }: { req: SkillReqDTO }) {
  const { t } = useTranslation();
  const [copied, setCopied] = React.useState(false);
  const copy = () => {
    if (!req.install) return;
    window.pith.copyText(req.install);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <Terminal size={14} style={{ color: 'var(--text-tertiary)', flex: 'none' }} />
      <code style={{ fontSize: 'var(--text-caption)', color: 'var(--text-secondary)', flex: 'none' }}>{req.bin}</code>
      <Badge tone={req.present ? 'done' : 'running'} dot>
        {req.present ? t('skills.binPresent') : t('skills.binMissing')}
      </Badge>
      {!req.present && req.install && (
        <button
          type="button"
          onClick={copy}
          title={t('skills.copyInstall')}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            border: 'none',
            cursor: 'pointer',
            padding: '3px 8px',
            borderRadius: 'var(--radius-xs)',
            background: 'var(--surface-sunken)',
            color: 'var(--text-secondary)',
            fontFamily: 'var(--font-mono, monospace)',
            fontSize: 'var(--text-caption)',
            maxWidth: '100%',
            minWidth: 0,
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{req.install}</span>
          {copied ? <Check size={12} style={{ flex: 'none' }} /> : <Copy size={12} style={{ flex: 'none', opacity: 0.6 }} />}
        </button>
      )}
    </div>
  );
}

function EnvField({ env, blocked }: { env: SkillEnvDTO; blocked: boolean }) {
  const { t } = useTranslation();
  const setSkillEnv = useStore((s) => s.setSkillEnv);
  const [val, setVal] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const saving = React.useRef(false);

  const submit = async (clear: boolean) => {
    if (saving.current || blocked) return;
    saving.current = true; setBusy(true); setError('');
    try {
      await setSkillEnv(env.name, clear ? '' : val);
      setVal('');
    } catch {
      setError(t('skills.keySaveFailed'));
    } finally {
      saving.current = false; setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
      <KeyRound size={14} style={{ color: 'var(--text-tertiary)', flex: 'none' }} />
      <code style={{ fontSize: 'var(--text-caption)', color: 'var(--text-secondary)', flex: 'none', minWidth: 130 }}>{env.name}</code>
      <Badge tone={env.set ? 'done' : 'running'} dot>
        {env.set ? t('skills.keyConfigured') : t('skills.keyNotConfigured')}
      </Badge>
      <Input
        size="sm"
        type="password"
        aria-label={env.name}
        disabled={busy || blocked}
        autoComplete="off"
        placeholder={t('skills.keyPlaceholder', { name: env.name })}
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && val.trim() && !busy && !blocked) void submit(false);
        }}
        invalid={!env.set && !val}
        wrapStyle={{ flex: 1, minWidth: 160 }}
      />
      <Button size="sm" variant="secondary" iconLeft={<Check size={13} />} disabled={busy || blocked || !val.trim()} onClick={() => void submit(false)}>
        {t('skills.save')}
      </Button>
      {env.set && (
        <Button size="sm" variant="ghost" disabled={busy || blocked} onClick={() => void submit(true)}>
          {t('skills.clear')}
        </Button>
      )}
    </div>
    {error && <p role="alert">{error}</p>}
    </div>
  );
}
