import type { SupabaseClient } from '@supabase/supabase-js';

import { drainBroadcast } from './broadcast-queue';

export async function startQueuePass(db: SupabaseClient, broadcastId: string) {
  try {
    await drainBroadcast(db, broadcastId, Date.now() + 45_000);
  } catch (error) {
    console.error(
      `[broadcast queue] first pass for ${broadcastId} failed:`,
      error
    );
  }
}
