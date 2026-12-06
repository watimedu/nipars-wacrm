import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isMediaBucket, isMediaPath } from '@/lib/storage/media-reference';

export async function GET(request: Request) {
  try {
    const { supabase } = await requireRole('viewer');
    const params = new URL(request.url).searchParams;
    const bucket = params.get('bucket');
    const path = params.get('path');
    if (!bucket || !isMediaBucket(bucket) || !path || !isMediaPath(path)) {
      return new Response(null, { status: 404 });
    }
    // The session client authorizes this exact object through Storage RLS.
    const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 60);
    const headers = { 'Cache-Control': 'private, no-store' };
    if (error || !data?.signedUrl) return new Response(null, { status: 404, headers });
    return new Response(null, { status: 307, headers: { ...headers, Location: data.signedUrl } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
