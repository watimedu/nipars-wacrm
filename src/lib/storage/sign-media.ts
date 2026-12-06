import { supabaseServiceRole } from '@/lib/supabase/admin';
import { storageMediaReference } from './media-reference';

export async function signMediaForMeta(url: string, accountId?: string): Promise<string> {
  const object = storageMediaReference(url);
  if (!object) return url;
  const { bucket, path } = object;
  if (!accountId || bucket === 'avatars' || !path.startsWith(`account-${accountId}/`)) {
    throw new Error('Media is outside the sending account');
  }
  const { data, error } = await supabaseServiceRole().storage.from(bucket).createSignedUrl(path, 900);
  if (error || !data?.signedUrl) throw new Error('Unable to authorize the media for WhatsApp');
  return data.signedUrl;
}
