import type { EmailAccountStatus } from '../../shared/protocol';

export type AccountGatedNav = 'skills' | 'schedule';

export const ACCOUNT_GATED_NAVS: ReadonlySet<string> = new Set<AccountGatedNav>(['skills', 'schedule']);

export function isEmailAccountSignedIn(
  account: EmailAccountStatus,
  now = Date.now(),
): account is NonNullable<EmailAccountStatus> {
  return Boolean(account && account.expiresAt > now);
}

export function isAccountGatedNav(nav: string): nav is AccountGatedNav {
  return ACCOUNT_GATED_NAVS.has(nav);
}

export function canAccessNav(nav: string, account: EmailAccountStatus, now = Date.now()): boolean {
  return !isAccountGatedNav(nav) || isEmailAccountSignedIn(account, now);
}

export function resolveAccessibleNav<T extends string>(
  nav: T,
  account: EmailAccountStatus,
  fallback: T,
  now = Date.now(),
): T {
  return canAccessNav(nav, account, now) ? nav : fallback;
}
