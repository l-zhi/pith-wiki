import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../src/renderer/src/store', () => ({
  useStore: (selector: (state: Record<string, unknown>) => unknown) => selector(fixture.state),
}));
vi.mock('../src/renderer/src/bridge', () => ({ bridge: { request: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh' } }) }));
vi.mock('../src/renderer/src/i18n', () => ({ default: { t: (key: string) => key } }));

import { AccountGateDialog } from '../src/renderer/src/views/EmailAccountSettings';
import { LocalProfileSettings } from '../src/renderer/src/views/LocalProfileSettings';
import { Sidebar } from '../src/renderer/src/views/Sidebar';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('keeps skills and schedule visible in Sidebar, marks them locked when signed out or expired, and unlocks them when signed in', () => {
  const base = { nav: 'chat', collections: [], localProfile: { name: 'Local user' } };

  fixture.state = { ...base, emailAccount: null };
  const signedOutHtml = renderToStaticMarkup(<Sidebar />);
  expect(signedOutHtml).toContain('nav.chat');
  expect(signedOutHtml).toContain('nav.dashboard');
  expect(signedOutHtml).toContain('nav.graph');
  expect(signedOutHtml).toContain('nav.skills');
  expect(signedOutHtml).toContain('nav.schedule');
  expect(signedOutHtml.match(/data-account-locked="true"/g)).toHaveLength(2);
  expect(signedOutHtml).toContain('Local user');

  fixture.state = { ...base, emailAccount: { email: 'expired@example.test', expiresAt: Date.now() - 1_000 } };
  const expiredHtml = renderToStaticMarkup(<Sidebar />);
  expect(expiredHtml).toContain('nav.skills');
  expect(expiredHtml).toContain('nav.schedule');
  expect(expiredHtml.match(/data-account-locked="true"/g)).toHaveLength(2);
  expect(expiredHtml).not.toContain('expired@example.test');
  expect(expiredHtml).toContain('Local user');

  fixture.state = { ...base, emailAccount: { email: 'reader@example.test', expiresAt: Date.now() + 60_000 } };
  const signedInHtml = renderToStaticMarkup(<Sidebar />);
  expect(signedInHtml).toContain('nav.skills');
  expect(signedInHtml).toContain('nav.schedule');
  expect(signedInHtml).not.toContain('data-account-locked');
  expect(signedInHtml).toContain('reader@example.test');
});

it('renders the account sign-in dialog for gated features when signed out', () => {
  vi.stubGlobal('window', { pith: { emailAccount: { available: true } } });
  fixture.state = { emailAccount: null, emailAccountLoad: 'ready' };
  const html = renderToStaticMarkup(<AccountGateDialog target="skills" onClose={() => {}} />);
  expect(html).toContain('account-gate-dialog');
  expect(html).toContain('emailAccount.gateTitle');
  expect(html).toContain('emailAccount.privacyNote');
  expect(html).toContain('emailAccount.send');
});

it('shows the unlock hint in LocalProfileSettings only when unsigned in and ready', () => {
  vi.stubGlobal('window', { pith: { emailAccount: { available: true } } });

  fixture.state = { emailAccount: null, emailAccountLoad: 'ready', localProfile: { name: 'Local user' } };
  const signedOutProfile = renderToStaticMarkup(<LocalProfileSettings />);
  expect(signedOutProfile).toContain('emailAccount.start');
  expect(signedOutProfile).toContain('emailAccount.unlockHint');

  fixture.state = {
    emailAccount: { email: 'expired@example.test', expiresAt: Date.now() - 1_000 },
    emailAccountLoad: 'ready',
    localProfile: { name: 'Local user' },
  };
  const expiredProfile = renderToStaticMarkup(<LocalProfileSettings />);
  expect(expiredProfile).toContain('emailAccount.start');
  expect(expiredProfile).toContain('emailAccount.unlockHint');
  expect(expiredProfile).not.toContain('expired@example.test');

  fixture.state = {
    emailAccount: { email: 'reader@example.test', expiresAt: Date.now() + 60_000 },
    emailAccountLoad: 'ready',
    localProfile: { name: 'Local user' },
  };
  const signedInProfile = renderToStaticMarkup(<LocalProfileSettings />);
  expect(signedInProfile).toContain('reader@example.test');
  expect(signedInProfile).toContain('emailAccount.logout');
  expect(signedInProfile).not.toContain('emailAccount.unlockHint');
});
