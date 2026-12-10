import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import messages from '@app-messages';
import { SettingsOverview } from './settings-overview';

const { useAuth } = vi.hoisted(() => ({ useAuth: vi.fn() }));

vi.mock('@/hooks/use-auth', () => ({ useAuth }));
vi.mock('@/hooks/use-theme', () => ({
  useTheme: () => ({ mode: 'light', theme: 'default' }),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/settings' }));

function renderOverview(auth: { accountRole: string; isPlatformAdmin: boolean }) {
  useAuth.mockReturnValue({
    ...auth,
    defaultCurrency: 'USD',
    profile: { full_name: 'College Staff' },
    profileLoading: false,
  });

  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <SettingsOverview onSelect={vi.fn()} />
    </NextIntlClientProvider>
  );
}

describe('SettingsOverview profile badge', () => {
  it.each([
    { accountRole: 'owner', isPlatformAdmin: false },
    { accountRole: 'agent', isPlatformAdmin: false },
  ])(
    'shows User for a $accountRole when not platform admin',
    (auth) => {
      const markup = renderOverview(auth);

      expect(markup).toContain('>User</span>');
      expect(markup).not.toContain('>Owner</span>');
    }
  );

  it('shows Owner for a platform admin on settings', () => {
    const markup = renderOverview({ accountRole: 'owner', isPlatformAdmin: true });

    expect(markup).toContain('>Owner</span>');
    expect(markup).not.toContain('>User</span>');
  });
});
