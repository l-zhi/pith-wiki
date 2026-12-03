import assert from 'node:assert/strict';
import { safeStorage } from 'electron';

const email = 'reader@example.test';
const code = '000042';

export function showsBrandAvatars(js: (code: string) => Promise<any>): Promise<boolean> {
  return js(`(() => {
    const brand = document.querySelector('.sidebar-brand img');
    return !!brand?.naturalWidth && ['.profile-identity img', '.sidebar-settings img'].every(selector => {
      const avatar = document.querySelector(selector);
      return !!avatar?.naturalWidth && avatar.currentSrc === brand.currentSrc;
    });
  })()`);
}

/** Keep the real preload, IPC and main service, replacing only mail delivery and the OS keychain. */
export function installAccountFixture() {
  Object.defineProperty(safeStorage, 'isEncryptionAvailable', { value: () => false });
  let sendAttempts = 0;
  globalThis.fetch = async (resource, init) => {
    const url = new URL(resource instanceof Request ? resource.url : resource);
    const body = JSON.parse(String(init?.body));
    assert.equal(init?.method, 'POST');
    assert.equal(url.origin, 'https://cloudbase-4gb36ptu13ae704a-1255367299.ap-shanghai.app.tcloudbase.com');
    assert.equal(body.tenant_id, 'pith');
    if (url.pathname === '/v1/auth/logout') return new Response(null, { status: 204 });
    assert.equal(body.email, email);
    if (url.pathname === '/v1/auth/code') {
      sendAttempts++;
      return sendAttempts === 1
        ? Response.json({ error: 'mail_unavailable' }, { status: 503 })
        : Response.json({ expires_in: 300 }, { status: 202 });
    }
    assert.equal(url.pathname, '/v1/auth/login');
    if (body.code !== code) return Response.json({ error: 'invalid_code' }, { status: 400 });
    return Response.json({ user: { id: 'fixture', email, tenant_id: 'pith' }, access_token: 'x'.repeat(43), expires_in: 604800 });
  };
}

export async function checkEmailSignIn(probe: {
  js: (code: string) => Promise<any>;
  button: (label: string) => Promise<void>;
  reload: () => Promise<void>;
  until: (check: () => Promise<boolean>, name: string) => Promise<void>;
}) {
  const { js, button, until } = probe;
  const emailField = 'input[type=email]';
  const codeField = 'input[autocomplete=one-time-code]';
  const exists = (selector: string) => js(`!!document.querySelector(${JSON.stringify(selector)})`);
  const fill = (selector: string, value: string) => js(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', {bubbles: true}));
  })()`);
  const showsIdentity = (text: string) => js(`['.sidebar-settings', '.settings-panel:not([hidden])'].every(selector =>
    document.querySelector(selector)?.textContent.includes(${JSON.stringify(text)}))`);
  const feedback = (message: string) => js(`!!document.querySelector('.settings-panel:not([hidden]) [role=alert]')?.textContent.includes(${JSON.stringify(message)})`);
  const countdown = () => js(`Number(Array.from(document.querySelectorAll('button:disabled'))
    .map(button => /Resend in (\\d+) s/.exec(button.textContent)).find(Boolean)?.[1] ?? 0)`);
  const localName = '本地昵称 · Review';
  assert(await showsIdentity(localName));
  assert.equal(await exists(emailField), false);
  await button('Register / sign in with email');
  await until(() => exists(emailField), 'Email form opens on request');
  assert.equal(await exists(codeField), false);
  await fill(emailField, 'Reader@Example.Test');
  await button('Send code');
  await until(() => feedback('Email delivery'), 'Send failure remains in the email step');
  assert.equal(await exists(codeField), false);
  await button('Send code');
  await until(() => exists(codeField), 'Successful delivery reveals verification');
  assert.equal(await js("document.querySelector('.email-account-form button[type=submit]').disabled"), true);
  const initialSeconds = await countdown();
  assert(initialSeconds > 0 && initialSeconds <= 60, 'Resend is disabled while counting down');
  await until(async () => { const seconds = await countdown(); return seconds > 0 && seconds < initialSeconds; }, 'Resend time decreases');
  await button('Change email');
  await until(() => exists(emailField), 'Change email returns to the address step');
  assert.equal(await exists(codeField), false);
  await fill(emailField, 'other@example.test');
  await button('Cancel');
  assert.equal(await exists(emailField), false);
  await button('Register / sign in with email');
  await until(() => exists(codeField), 'Reopening sign-in resumes the last successful delivery');
  assert(await js(`document.querySelector('.email-recipient').textContent.includes(${JSON.stringify(email)})`));
  assert(await countdown() > 0);
  await fill(codeField, '999999');
  await button('Verify and sign in');
  await until(() => feedback('incorrect'), 'Invalid code can be corrected');
  assert(await showsIdentity(localName));
  await fill(codeField, code);
  await button('Verify and sign in');
  await until(() => showsIdentity(email), 'Verified email replaces local identity in profile and sidebar');
  await until(() => showsBrandAvatars(js), 'Signed-in profile and sidebar show the Pith icon');
  assert.equal(await exists(codeField), false);
  assert.equal(await showsIdentity(localName), false);
  await probe.reload();
  await until(() => js(`document.querySelector('.sidebar-settings')?.textContent.includes(${JSON.stringify(email)})`), 'Account restored on startup before opening settings');
  await js("document.querySelector('.sidebar-settings').click()");
  await until(() => showsIdentity(email), 'Profile also restores the signed-in identity');
  await until(() => showsBrandAvatars(js), 'Signed-in avatars restore after reload');
  await button('Sign out');
  await until(() => showsIdentity(localName), 'Sign-out restores the saved local name in both places');
  await until(() => showsBrandAvatars(js), 'Both avatars show the Pith icon after sign-out');
  assert.equal(await exists(emailField), false);
}
