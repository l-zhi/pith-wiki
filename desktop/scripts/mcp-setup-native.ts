/** Real renderer/IPC/Engine OAuth workflow against an isolated local issuer. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { shell, nativeTheme, type WebContents } from 'electron';
import { oauthFixture } from '../../tests/fixtures/mcp-oauth.js';
import type { BridgeMessage } from '../src/shared/protocol.js';
import { signInWithAccountFixture } from './email-account-native.js';

export async function checkMcpSetup(probe: {
  temp: string; verify: boolean; contents: WebContents;
  js: (code: string) => Promise<any>;
  press: (key: string, code: number) => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void>;
  has: (selector: string, text: string) => Promise<boolean>;
}) {
  const { temp, verify, contents, js, press, until, has } = probe;
  const configPath = path.join(temp, 'active/config.json'), original = fs.readFileSync(configPath);
  if (!verify) {
    await until(() => js("!!document.querySelector('#onboarding-title')"), 'Optional MCP profile model setup');
    await press('Escape', 27);
  }
  await until(() => has('aside', 'work'), 'MCP profile library is ready');
  await signInWithAccountFixture({ js, until });
  await js("Array.from(document.querySelectorAll('aside button')).find(e=>e.textContent==='Skills & connections').click()");
  await until(() => js("!!document.querySelector('.ig-add-mcp')&&!document.querySelector('.ig-add-mcp').disabled"), 'Connection list loaded');
  const button = async (text: string) => {
    await until(() => js(`Array.from(document.querySelectorAll('dialog[open] button')).some(e=>e.textContent===${JSON.stringify(text)}&&!e.disabled)`), `MCP action ready: ${text}`);
    await js(`Array.from(document.querySelectorAll('dialog[open] button')).find(e=>e.textContent===${JSON.stringify(text)}).focus()`);
    const visibility = await js("(()=>{const e=document.activeElement,r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {visible:r.top>=0&&r.bottom<=innerHeight&&e.contains(hit),rect:{top:r.top,bottom:r.bottom},cover:hit?.className,footer:document.querySelector('.ig-form-footer')?.getBoundingClientRect().top}})()");
    assert(visibility.visible, `MCP ${text} is visible and uncovered after focus: ${JSON.stringify(visibility)}`);
    await press('Enter', 13);
  };
  const field = (label: string) => `Array.from(document.querySelectorAll('dialog[open] .ig-field')).find(e=>e.querySelector('span').textContent===${JSON.stringify(label)}).querySelector('input,select')`;
  const fill = (label: string, value: string) => js(`(()=>{const e=(${field(label)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const select = (label: string, value: string) => js(`(()=>{const e=(${field(label)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  const row = ".ig-services .ig-service";
  const manage = async (name = 'Native OAuth') => {
    await js(`Array.from(document.querySelectorAll('${row}')).find(e=>e.textContent.includes(${JSON.stringify(name)})).querySelector('button').focus()`);
    await press('Enter', 13);
    await until(() => js("!!document.querySelector('.ig-metadata')"), 'Manage saved OAuth service');
  };
  const status = (text: string, name = 'Native OAuth') => js(`!document.querySelector('dialog[open]')&&Array.from(document.querySelectorAll('${row}')).some(e=>e.textContent.includes(${JSON.stringify(name)})&&e.querySelector('.ig-status')?.textContent===${JSON.stringify(text)})`);
  const oneCapability = () => js(`Array.from(document.querySelectorAll('${row}')).some(e=>e.textContent.includes('Native OAuth')&&e.textContent.includes('1 selected capabilities'))`);
  if (verify) {
    await until(() => status('Saved, not connected'), 'Saved OAuth connection survives a fresh Engine without auto-connecting');
    assert.equal(await oneCapability(), true, 'Saved service retains exactly one selected capability');
    await manage(); await button('Reconfigure');
    await until(() => js("!!document.querySelector('.ig-fieldset')"), 'Reconfigure saved service');
    await until(() => js("!!document.querySelector('.ig-json-editor')?.value"), 'Saved JSON is prefilled');
    assert.equal(await js("document.querySelector('.ig-json-editor').value.includes('fixture-access')"), false);
    await press('Escape', 27);
    await until(() => js("!document.querySelector('dialog[open]')"), 'Close without saving');
    assert(fs.readFileSync(configPath).equals(original), 'Restart and unsaved reconfiguration are read-only');
    return;
  }

  const fixture = await oauthFixture();
  const openExternal = shell.openExternal, send = contents.send;
  let browserFailed = true;
  let holdBrowserFailure = false;
  let rejectBrowser: ((error: Error) => void) | undefined;
  let authorization: { url: string; issuer: string; scope: string } | undefined;
  let lastAuthorization = '';
  // Replace only the external browser launch. Discovery, authorization redirect,
  // callback listener, PKCE, token exchange and MCP transport remain real.
  shell.openExternal = async target => {
    assert.equal(new URL(target).origin, fixture.origin);
    if (browserFailed) throw new Error('Synthetic browser unavailable');
    const callback = await fixture.browser(target);
    const response = await fetch(callback); assert.equal(response.status, 200); await response.body?.cancel();
    if (holdBrowserFailure) await new Promise<void>((_resolve, reject) => { rejectBrowser = reject; });
  };
  contents.send = (channel, ...args) => {
    if (channel === 'bridge') {
      const msg = args[0] as BridgeMessage;
      assert(!JSON.stringify(msg).match(/fixture-(access|refresh)-/), 'OAuth tokens must never be sent to the renderer');
      if (msg.t === 'evt' && msg.evt.kind === 'mcp.authorization') authorization = msg.evt;
    }
    send.call(contents, channel, ...args);
  };
  const begin = async () => {
    await button('Test connection');
    await until(async () => !!authorization && authorization.url !== lastAuthorization, 'Current OAuth authorization is published');
    lastAuthorization = authorization!.url;
    await until(() => has('dialog[open] [role=status]', fixture.origin), 'Issuer and scopes are visible before browser launch');
    assert.equal(authorization!.scope, 'read');
  };
  try {
    await js("document.querySelector('.ig-add-mcp').focus()"); await press('Enter', 13);
    await until(() => js("!!document.querySelector('.ig-fieldset')"), 'New OAuth form');
    await button('Use form');
    await fill('Service name', 'Native OAuth'); await fill('Service address / program', fixture.url); await select('Authentication', 'oauth');
    await begin();
    const lateCallback = await fixture.browser(authorization!.url);
    await button('Cancel');
    await until(() => has('dialog[open] [role=alert]', 'Operation cancelled.'), 'Cancel browser authorization');
    await assert.rejects(fetch(lateCallback));
    assert.equal(fixture.state.grants.length, 0); assert(fs.readFileSync(configPath).equals(original));

    browserFailed = false; fixture.state.mode = 'denied';
    await begin(); await button('Authorize in browser');
    await until(() => has('dialog[open] [role=alert]', 'Authorization was not completed.'), 'Denied authorization is recoverable');
    assert.equal(fixture.state.grants.length, 0); assert(fs.readFileSync(configPath).equals(original));

    fixture.state.mode = 'normal'; browserFailed = true;
    await begin(); await button('Authorize in browser');
    await until(() => has('dialog[open] [role=alert]', 'Could not open the browser.'), 'Browser failure preserves pending authorization');
    browserFailed = false; holdBrowserFailure = true; await button('Authorize in browser');
    await until(() => has('.ig-test [role=status]', 'Connected;'), 'Retry browser launch completes real OAuth and MCP handshake');
    assert.equal(await js("!!document.querySelector('dialog[open] [role=alert]')"), false, 'Successful authorization clears the earlier browser failure');
    assert(rejectBrowser); rejectBrowser(new Error('Synthetic delayed browser failure'));
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    assert.equal(await js("!!document.querySelector('dialog[open] [role=alert]')"), false, 'Late browser failure cannot overwrite successful authorization');
    assert(fs.readFileSync(configPath).equals(original), 'Test success alone does not persist credentials');
    const originalTheme = nativeTheme.themeSource;
    try {
      for (const theme of ['light', 'dark'] as const) {
        nativeTheme.themeSource = theme;
        await until(() => js(`document.documentElement.dataset.theme===${JSON.stringify(theme)}`), `MCP ${theme} theme`);
        await js('Promise.allSettled(document.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished))');
        const contrast = await js(`(()=>{const e=document.querySelector('.ig-form-footer .primary:not(:disabled)');if(!e)return 0;
          const rgb=s=>s.match(/[\\d.]+/g).map(Number),luminance=c=>c.slice(0,3).map(x=>x/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4).reduce((sum,x,i)=>sum+x*[.2126,.7152,.0722][i],0);
          const s=getComputedStyle(e),a=luminance(rgb(s.color)),b=luminance(rgb(s.backgroundColor));return(Math.max(a,b)+.05)/(Math.min(a,b)+.05)})()`);
        assert(contrast >= 4.5, `Enabled MCP Save contrast in ${theme}: ${contrast}`);
        console.log(`Enabled MCP Save ${theme} contrast: ${contrast.toFixed(2)}`);
      }
    } finally { nativeTheme.themeSource = originalTheme; }
    await until(() => js("document.querySelectorAll('.ig-permissions input').length>1"), 'Actual MCP capability list');
    assert.equal(await js("document.querySelectorAll('.ig-permissions input:checked').length"), 0);
    await js("document.querySelector('.ig-permissions input').click()");
    await button('Save and enable'); await until(() => status('Connected'), 'Explicit save connects and persists one capability');
    assert.equal(await oneCapability(), true, 'Saved service shows exactly one selected capability');
    let saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.mcpConnections[0].tools.length, 1);
    assert(!JSON.stringify(saved.mcpConnections).includes('fixture-access'));
    assert(Object.values(saved.secrets).some(value => String(value).includes('fixture-refresh-1')));

    await manage(); await button('Disconnect and disable'); await until(() => status('Disabled'), 'Disconnect saved OAuth connection');
    fixture.state.mode = 'hang-mcp'; await manage(); await button('Connect');
    await until(async () => fixture.state.requests.some(request => request.path === '/mcp' && request.authorization === 'Bearer fixture-access-2'), 'Reconnect rotates token before blocked handshake');
    await button('Cancel'); await until(() => status('Disabled'), 'Cancel reconnect after token rotation');
    saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert(Object.values(saved.secrets).some(value => String(value).includes('fixture-refresh-2')), 'Rotated refresh token survives cancellation');
    fixture.state.mode = 'normal'; await manage(); await button('Connect'); await until(() => status('Connected'), 'Explicit reconnect reuses latest refresh token');
    assert.equal(fixture.state.grants.at(-1)!.get('refresh_token'), 'fixture-refresh-2');

    // Key input is supplied by the user, but neither saved keys nor OAuth tokens
    // may come back in response DTOs or a subsequent configuration form.
    const beforeKey = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    await js("document.querySelector('.ig-add-mcp').focus()"); await press('Enter', 13);
    await until(() => js("!!document.querySelector('.ig-fieldset')"), 'Key configuration form');
    await button('Use form');
    await fill('Service name', 'Native Key'); await fill('Service address / program', fixture.url);
    await button('Test connection');
    await until(() => js("!!document.querySelector('dialog[open] [role=alert]')&&!document.querySelector('.ig-fieldset').disabled"), 'Protected server rejects a missing credential');
    assert.equal(await js("document.querySelector('.ig-form-footer .primary').disabled"), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), beforeKey);
    await select('Authentication', 'key'); await fill('API Key / Token', fixture.state.access);
    assert.equal(await js(`(${field('API Key / Token')}).type`), 'password');
    await button('Test connection'); await until(() => has('.ig-test [role=status]', 'Connected;'), 'Key authentication can correct an unauthenticated failure');
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), beforeKey, 'Testing a key does not save it');
    await until(() => js("document.querySelectorAll('.ig-permissions input').length>1"), 'Key service tool selection');
    await js("document.querySelector('.ig-permissions input').click()");
    await button('Save and enable'); await until(() => status('Connected', 'Native Key'), 'Explicit key save');
    saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.mcpConnections.length, 2); assert.equal(Object.keys(saved.secrets).length, 2);
    await manage('Native Key'); await button('Reconfigure');
    await until(() => js("!!document.querySelector('.ig-fieldset')"), 'Reconfigure key service');
    await until(() => js("!!document.querySelector('.ig-json-editor')?.value"), 'Key JSON is prefilled');
    assert.equal(await js("document.querySelector('.ig-json-editor').value.includes('fixture-access')"), false, 'Saved key is never returned');
    assert.equal(await js("document.querySelector('.ig-json-editor').value.includes('${env:PITH_MCP_')"), true);
    await press('Escape', 27); await until(() => status('Connected', 'Native Key'), 'Unsaved key reconfiguration retains live connection');
    await manage('Native Key'); await button('Remove configuration'); await button('Confirm removal');
    await until(() => js("!document.querySelector('dialog[open]')&&!Array.from(document.querySelectorAll('.ig-service')).some(e=>e.textContent.includes('Native Key'))"), 'Remove only the key configuration');
    saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved, beforeKey, 'Removing a key configuration retains the independent OAuth credentials');
    assert.equal(await status('Connected'), true, 'Other services remain connected');
    // JSON-first batch flow with missing credentials and an invalid sibling.
    await js("document.querySelector('.ig-add-mcp').click()");
    await until(() => js("!!document.querySelector('.ig-json-editor')"), 'JSON is the default entry');
    const batch = JSON.stringify({ mcpServers: {
      'Batch one': { url: fixture.url, headers: { Authorization: 'Bearer ${env:MCP_BATCH_KEY}' } },
      'Batch invalid': { url: fixture.url, unsupported: true },
      'Batch two': { url: fixture.url, headers: { Authorization: 'Bearer ${env:MCP_BATCH_KEY}' } },
    } });
    await js(`(()=>{const e=document.querySelector('.ig-json-editor');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(batch)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await button('Check configuration');
    await until(() => js("document.querySelectorAll('.ig-batch-list button').length===3"), 'Batch entries inspected');
    assert.equal(await js("Array.from(document.querySelectorAll('dialog button')).find(e=>e.textContent==='Test connection').disabled"), true);
    await fill('MCP_BATCH_KEY', fixture.state.access);
    await button('Test connection');
    await until(() => js("document.querySelectorAll('.ig-permissions input').length>1"), 'JSON tools inline');
    await js("document.querySelector('.ig-permissions input').click()");
    await button('Save service');
    await until(() => has('.ig-batch [role=status]', 'Service saved.'), 'First service saved in-place');
    await js("document.querySelectorAll('.ig-batch-list button')[1].click()");
    await until(() => has('.ig-batch [role=alert]', 'Unsupported fields.'), 'Invalid sibling stays unsaved');
    await js("document.querySelectorAll('.ig-batch-list button')[2].click()");
    await fill('MCP_BATCH_KEY', fixture.state.access);
    await button('Test connection');
    await until(() => js("document.querySelectorAll('.ig-permissions input').length>1"), 'Second service tested');
    await js("document.querySelector('.ig-permissions input').click()");
    await button('Save service');
    await until(() => has('.ig-batch [role=status]', 'Service saved.'), 'Second save uses the new config revision');
    await button('Done'); await until(() => status('Connected', 'Batch one'), 'Batch services listed');
    await manage('Batch one'); await button('Reconfigure');
    await until(() => js("document.querySelectorAll('.ig-batch-list button').length===1"), 'Existing JSON inspected');
    assert.equal(await js("document.querySelector('.ig-json-editor').value.includes('fixture-access')"), false);
    await button('Test connection');
    await until(() => js("document.querySelectorAll('.ig-permissions input:checked').length===1"), 'Unchanged tool selection is retained');
    await button('Save service'); await until(() => status('Connected', 'Batch one'), 'Edit reuses saved credential');
    for (const name of ['Batch one', 'Batch two']) {
      await manage(name); await button('Remove configuration'); await button('Confirm removal');
      await until(() => js("!document.querySelector('dialog[open]')"), 'Remove only batch fixture');
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), beforeKey, 'Batch cleanup retains original OAuth connection');
    assert(fixture.fixtures.every(server => server.state.calls.length === 0), 'Setup never calls a business tool');
    assert.equal(await js("document.body.textContent.includes('fixture-access')||document.body.textContent.includes('fixture-refresh')"), false);
  } finally {
    rejectBrowser?.(new Error('Rehearsal stopped'));
    shell.openExternal = openExternal; contents.send = send;
    await fixture.close();
  }
}
