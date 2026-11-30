import { z } from 'zod';
import type { ToolDef } from './index.js';
import { truncatePayload } from './safety.js';
import { wereadGatewayTool } from './weread_gateway.js';
import { WEREAD_GATEWAY } from '../skills/weread.js';

/**
 * http_request:向已安装 skill 声明过的 host 发 HTTP 请求(weread 网关这类
 * "prompt skill + HTTP API" 的执行底座)。
 *
 * 两层闸门(详见 docs/adr/0004-cli-skill-exec.md):
 *   1. 白名单 —— url 的 host 必须 ∈ skillRegistry.allowedHosts()。空 map → 工具不挂载。
 *      **声明即授权**:host 写进某个已装 skill 的 http_allow(安装时已打授权提示)
 *      即视为放行,运行时不再逐次审批 —— 不同于 run_command(能跑任意本地命令、危险面
 *      大,仍审批);http 受 host 白名单 + https + 鉴权注入 + 跨域拒绝多重约束,危险面小。
 *   2. 安全 —— 仅 https;鉴权由工具按 host rule 从环境变量注入,模型看不到也传不了
 *      密钥;未授权的重定向在下一跳前拒绝;允许的目标按自身规则重新注入凭据;超时;响应 truncate。
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

const params = z.object({
  url: z.string().describe('Full https URL; its host must be declared in a skill\'s http_allow.'),
  method: z.enum(METHODS).default('GET'),
  body: z.string().optional().describe('Raw request body (e.g. JSON text). Omit for GET.'),
  content_type: z
    .string()
    .optional()
    .describe('Content-Type header for the body (default application/json).'),
  timeout_ms: z.number().optional().describe('Override the default HTTP timeout (ms).'),
});

export interface HttpRequestResult {
  ok: boolean;
  status?: number;
  /** 响应体文本,truncate 过。 */
  body?: string;
  error?: string;
  timedOut?: boolean;
}

export const httpRequestTool: ToolDef<typeof params> = {
  name: 'http_request',
  description:
    'Make an HTTP request to a host declared in an installed skill\'s http_allow. ' +
    'Only allowlisted hosts work (declaring a host in a skill is the authorization — no per-request approval). ' +
    'Authentication is injected automatically from configured env vars — never put API keys in the url or body. ' +
    'HTTPS only. Returns the response status and body (truncated if large).',
  parameters: params,
  handler: async ({ url, method, body, content_type, timeout_ms }, ctx): Promise<HttpRequestResult> => {
    if (ctx.signal?.aborted) return { ok: false, error: 'Request cancelled' };
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return { ok: false, error: 'Invalid URL.' };
    }

    // 安全:仅 https。明文 http 会让注入的鉴权头裸奔。
    if (parsedUrl.protocol !== 'https:') {
      return { ok: false, error: 'Only https:// URLs are allowed.' };
    }

    if (parsedUrl.username || parsedUrl.password) return { ok: false, error: 'URL credentials are not allowed.' };

    // 闸门 1:host 白名单
    const allowed = ctx.skillRegistry.allowedHosts();
    const rule = allowed.get(parsedUrl.host);
    if (!rule) {
      const list = [...allowed.keys()].sort().join(', ') || '(none)';
      return {
        ok: false,
        error: `Host "${parsedUrl.host}" is not declared by any installed skill. Allowed: ${list}`,
      };
    }

    if (parsedUrl.hostname === 'i.weread.qq.com') {
      if (url !== WEREAD_GATEWAY || method !== 'POST') return { ok: false, error: 'WeRead scope_denied' };
      let payload: unknown;
      try { payload = JSON.parse(body ?? ''); } catch { return { ok: false, error: 'WeRead invalid_response' }; }
      const parsed = z.object({ api_name: z.string() }).passthrough().safeParse(payload);
      if (!parsed.success) return { ok: false, error: 'WeRead invalid_response' };
      const { api_name, skill_version: _version, ...business } = parsed.data;
      return wereadGatewayTool.handler({ api_name, params: business }, ctx) as Promise<HttpRequestResult>;
    }

    const timeoutMs = timeout_ms ?? ctx.config.httpTimeoutMs;
    const maxBytes = ctx.config.maxToolPayloadBytes;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    ctx.signal?.addEventListener('abort', cancel, { once: true });
    if (ctx.signal?.aborted) cancel();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let requestMethod = method ?? 'GET';
      let requestBody = body;
      for (let redirects = 0; ; redirects++) {
        controller.signal.throwIfAborted();
        if (parsedUrl.protocol !== 'https:') return { ok: false, error: 'Only https:// URLs are allowed, including redirects.' };
        if (parsedUrl.username || parsedUrl.password) return { ok: false, error: 'URL credentials are not allowed.' };
        const targetRule = allowed.get(parsedUrl.host);
        if (!targetRule) return { ok: false, error: `Request redirected to disallowed host "${parsedUrl.host}".` };
        // A generic redirect must not bypass managed WeRead capability checks.
        if (parsedUrl.hostname === 'i.weread.qq.com') return { ok: false, error: 'WeRead scope_denied: use a direct gateway request.' };

        // Build headers anew for each approved destination. In particular,
        // custom auth headers must never follow a redirect from another host.
        const headers: Record<string, string> = {};
        if (targetRule.auth_env) {
          const secret = process.env[targetRule.auth_env];
          if (!secret) return { ok: false, error: `${targetRule.auth_env} is not set. Add it to config.json's "secrets" map to authenticate with ${targetRule.host}.` };
          headers[targetRule.auth_header] = targetRule.auth_scheme ? `${targetRule.auth_scheme} ${secret}` : secret;
        }
        if (requestBody !== undefined) headers['Content-Type'] = content_type ?? 'application/json';
        const res = await fetch(parsedUrl.href, {
          method: requestMethod, headers,
          ...(requestBody !== undefined ? { body: requestBody } : {}),
          redirect: 'manual', credentials: 'omit', signal: controller.signal,
        });
        // A nonconforming transport must not make an unexpected redirect look successful.
        if (res.url && new URL(res.url).origin !== parsedUrl.origin) {
          await res.body?.cancel();
          return { ok: false, error: 'Request unexpectedly redirected outside its validated origin.' };
        }
        const location = REDIRECT_STATUSES.has(res.status) ? res.headers?.get('location') : null;
        if (location) {
          await res.body?.cancel();
          if (redirects >= MAX_REDIRECTS) return { ok: false, error: 'Too many redirects (maximum 5).' };
          try { parsedUrl = new URL(location, parsedUrl); }
          catch { return { ok: false, error: 'Invalid redirect URL.' }; }
          if (res.status === 303 || (res.status === 301 || res.status === 302) && requestMethod === 'POST') {
            requestMethod = 'GET'; requestBody = undefined;
          }
          continue;
        }
        const text = await res.text();
        controller.signal.throwIfAborted();
        return {
          ok: res.ok, status: res.status, body: truncatePayload(text, maxBytes),
          ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
        };
      }
    } catch (err) {
      const e = err as { name?: string; message?: string };
      if (ctx.signal?.aborted) return { ok: false, error: 'Request cancelled' };
      if (controller.signal.aborted) {
        return { ok: false, timedOut: true, error: `Timed out after ${timeoutMs}ms` };
      }
      return { ok: false, error: `Request failed: ${e.message ?? String(err)}` };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', cancel);
    }
  },
};
