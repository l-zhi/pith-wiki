// Synthetic CLI only: never loads official credentials or contacts a service.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const mode = process.env.PITH_LARK_FIXTURE ?? 'status';
if (mode === 'auth') {
  const args = process.argv.slice(2), dir = process.env.PITH_LARK_STATE_DIR;
  if (!dir) throw new Error('Fixture directory required');
  const marker = name => path.join(dir, name);
  const scopes = fs.existsSync(marker('scopes')) ? JSON.parse(fs.readFileSync(marker('scopes'), 'utf8')) : ['docx:document:readonly', 'search:docs:read'];
  const out = value => process.stdout.write(JSON.stringify(value));
  if (args.includes('list')) out(fs.existsSync(marker('configured')) ? [{ name: 'pith-fixture', appId: 'cli_fixture', brand: 'feishu', active: true }] : []);
  else if (args.includes('qrcode')) {
    fs.writeFileSync('authorization.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1cAAAAASUVORK5CYII=', 'base64'));
    out({ ok: true });
  } else if (args.includes('init')) {
    if (args.includes('--app-secret-stdin')) {
      let secret = ''; for await (const chunk of process.stdin) secret += chunk;
      fs.writeFileSync(marker('stdin-received'), secret);
    } else {
      process.stderr.write('scan\n  https://accounts.feishu.cn/fixture?app=opaque%2F\n\n');
      while (!fs.existsSync(marker('finish-app'))) await new Promise(resolve => setTimeout(resolve, 10));
    }
    fs.writeFileSync(marker('configured'), 'yes');
    out({ appId: 'cli_fixture', brand: 'feishu', appSecret: 'fixture-secret-not-for-renderer' });
  } else if (args.includes('--no-wait')) out({ verification_url: 'https://accounts.feishu.cn/fixture?user=opaque%2F', device_code: 'fixture-device-not-for-renderer', expires_in: 600 });
  else if (args.some(arg => arg.startsWith('--device-code='))) {
    fs.writeFileSync(marker('polling'), 'yes');
    while (!fs.existsSync(marker('finish-login'))) await new Promise(resolve => setTimeout(resolve, 10));
    fs.writeFileSync(marker('authorized'), 'yes');
    out({ event: 'authorization_complete', user_open_id: 'ou_fixture', missing: [], granted: scopes });
  } else if (args.includes('+fetch')) {
    fs.writeFileSync(marker('reading'), 'yes');
    while (fs.existsSync(marker('hold-read'))) await new Promise(resolve => setTimeout(resolve, 10));
    const document = fs.existsSync(marker('document.json')) ? JSON.parse(fs.readFileSync(marker('document.json'), 'utf8')) :
      { document_id: 'doc1', revision_id: 1, content: '# 飞书文档\n\n原始正文', reference_map: { comments: { c1: { data: '保留评论' } } } };
    out({ ok: true, identity: 'user', data: { document } });
  } else if (args.includes('+search')) out({ ok: true, identity: 'user', data: { results: [{ title: '飞书文档', result_meta: { url: 'https://tenant.feishu.cn/docx/doc1' } }], has_more: false } });
  else if (args.includes('+space-list')) out({ ok: true, identity: 'user', data: { spaces: [{ space_id: '123', name: '知识空间' }], has_more: false } });
  else if (args.includes('+node-list')) out({ ok: true, identity: 'user', data: { nodes: [{ space_id: '123', node_token: 'wiki1', obj_token: 'doc1', obj_type: 'docx', title: '飞书文档', has_child: false }], has_more: false } });
  else {
    const authorized = fs.existsSync(marker('authorized'));
    out({ appId: 'cli_fixture', brand: 'feishu', identity: authorized ? 'user' : 'none', verified: authorized,
      identities: { user: { available: authorized, status: authorized ? 'ready' : 'missing', verified: authorized,
        ...(authorized ? { openId: fs.existsSync(marker('user-id')) ? fs.readFileSync(marker('user-id'), 'utf8') : 'ou_fixture', userName: 'Fixture', scope: scopes.join(' ') } : {}) } } });
  }
} else if (mode === 'hang' || mode === 'tree') {
  process.on('SIGTERM', () => {});
  if (mode === 'tree') {
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], { stdio: 'inherit' });
    fs.writeFileSync(process.env.PITH_LARK_PID_FILE, String(child.pid));
  }
  process.stdout.write('ready\n');
  setInterval(() => {}, 1000);
} else if (mode === 'overflow') {
  process.stdout.write('x'.repeat(100000)); setInterval(() => {}, 1000);
} else if (mode === 'error') {
  process.stderr.write(JSON.stringify({ ok: false, error: { type: 'authentication', message: 'secret-fixture-do-not-return' } })); process.exitCode = 3;
} else if (mode === 'args') {
  process.stdout.write(JSON.stringify(process.argv.slice(2)));
} else {
  const bot = mode === 'bot';
  process.stdout.write(JSON.stringify({ appId: 'cli_fixture', brand: 'feishu', identity: bot ? 'bot' : 'user', verified: mode !== 'invalid',
    identities: { user: { available: !bot, status: bot ? 'missing' : 'ready', verified: mode !== 'invalid',
      openId: 'ou_fixture', userName: 'Fixture', scope: 'docx:document:readonly' } } }));
}
