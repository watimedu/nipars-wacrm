import { Crown, Shield, UserCog, UserIcon, type LucideIcon } from 'lucide-react';

import type { AccountRole } from '@/lib/auth/roles';

/** Display metadata for the Members roster and pending invitations. */
export const ROLE_META: Record<
  AccountRole,
  { icon: LucideIcon; label: AccountRole; className: string }
> = {
  owner: {
    icon: Crown,
    label: 'owner',
    className:
      'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  },
  admin: {
    icon: Shield,
    label: 'admin',
    className: 'border-primary/40 bg-primary/10 text-primary',
  },
  agent: {
    icon: UserCog,
    label: 'agent',
    className: 'border-border bg-muted text-muted-foreground',
  },
  viewer: {
    icon: UserIcon,
    label: 'viewer',
    // Outline-only so it stays quieter than the filled Agent chip in
    // both modes — bg-card would blend into a card surface in light mode.
    className: 'border-border bg-transparent text-muted-foreground',
  },
};
