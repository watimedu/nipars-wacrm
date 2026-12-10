import type { SupabaseClient } from '@supabase/supabase-js';

export interface DirectLoginLink {
  email: string;
  url: string;
}

/**
 * Mint a one-time magic-link callback URL for a target user without
 * modifying their password. Platform-admin routes only.
 */
export async function generateDirectLoginLink(
  admin: SupabaseClient,
  targetUserId: string,
): Promise<DirectLoginLink | null> {
  const { data: userRes, error: userErr } = await admin.auth.admin.getUserById(targetUserId);
  const email = userRes?.user?.email;
  if (userErr || !email) return null;

  const { data: linkRes, error: linkErr } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email,
  });
  const hashedToken = linkRes?.properties?.hashed_token;
  if (linkErr || !hashedToken) return null;

  return {
    email,
    url: `/auth/callback?token_hash=${encodeURIComponent(hashedToken)}&type=magiclink&next=/dashboard`,
  };
}
