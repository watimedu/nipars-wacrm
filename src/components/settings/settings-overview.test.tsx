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

describe('SettingsOverview profile badge', () => {
  it.each([
    { accountRole: 'owner', isPlatformAdmin: false },
    { accountRole: 'owner', isPlatformAdmin: true },
    { accountRole: 'agent', isPlatformAdmin: false },
  ])(
    'shows User for a $accountRole with platform admin=$isPlatformAdmin',
    (auth) => {
      useAuth.mockReturnValue({
        ...auth,
        defaultCurrency: 'USD',
        profile: { full_name: 'College Staff' },
        profileLoading: false,
      });

      const markup = renderToStaticMarkup(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
          <SettingsOverview onSelect={vi.fn()} />
        </NextIntlClientProvider>
      );

      expect(markup).toContain('>User</span>');
      expect(markup).not.toContain('>Owner</span>');
    }
  );
});
