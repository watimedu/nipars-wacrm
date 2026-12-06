import type { SupabaseClient } from "@supabase/supabase-js";
import type { Conversation, ConversationStatus, Profile } from "@/types";

export type InboxTeammate = Pick<Profile, "user_id" | "full_name">;
export type BulkConversationChange = { status: ConversationStatus } | { assigned_agent_id: string };
export type UpdatedConversation = Pick<Conversation, "id" | "status" | "closed_at" | "updated_at"> & {
  assigned_agent_id: string | null;
};

const UPDATE_CHUNK_SIZE = 100;

export async function loadInboxTeammates(db: SupabaseClient, accountId: string): Promise<InboxTeammate[]> {
  const { data, error } = await db.from("profiles")
    .select("user_id, full_name")
    .eq("account_id", accountId)
    .order("full_name");
  if (error) throw error;
  return data ?? [];
}

export async function updateInboxConversations(
  db: SupabaseClient,
  accountId: string,
  ids: readonly string[],
  change: BulkConversationChange,
): Promise<UpdatedConversation[]> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) return [];

  if ("assigned_agent_id" in change) {
    const { data, error } = await db.from("profiles")
      .select("user_id")
      .eq("account_id", accountId)
      .eq("user_id", change.assigned_agent_id)
      .maybeSingle();
    if (error || !data) return [];
  }

  const updated: UpdatedConversation[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += UPDATE_CHUNK_SIZE) {
    // RLS still applies to the signed-in user's batch. Returning the affected
    // rows distinguishes a successful change from a row denied by RLS.
    try {
      const { data, error } = await db.from("conversations")
        .update(change)
        .eq("account_id", accountId)
        .in("id", uniqueIds.slice(offset, offset + UPDATE_CHUNK_SIZE))
        .select("id, status, assigned_agent_id, closed_at, updated_at");
      if (error) break;
      if (data) updated.push(...data);
    } catch {
      break;
    }
  }
  return updated;
}
