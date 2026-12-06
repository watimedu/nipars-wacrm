import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { updateInboxConversations } from "./bulk-conversations";

describe("bulk conversation updates", () => {
  it("scopes each batch to the account and returns only confirmed updates when a batch fails", async () => {
    const ids = Array.from({ length: 102 }, (_, index) => `chat-${index}`);
    const confirmed = { id: ids[0], status: "closed", updated_at: "2026-12-03T00:00:00Z" };
    const select = vi.fn()
      .mockResolvedValueOnce({ data: [confirmed], error: null })
      .mockResolvedValueOnce({ data: null, error: new Error("network") });
    const withinIds = vi.fn().mockReturnValue({ select });
    const eq = vi.fn().mockReturnValue({ in: withinIds });
    const update = vi.fn().mockReturnValue({ eq });
    const from = vi.fn().mockReturnValue({ update });
    const db = { from } as unknown as SupabaseClient;

    const updated = await updateInboxConversations(db, "account", [ids[0], ...ids], { status: "closed" });

    expect(from.mock.calls).toEqual([["conversations"], ["conversations"]]);
    expect(update).toHaveBeenCalledWith({ status: "closed" });
    expect(eq.mock.calls).toEqual([["account_id", "account"], ["account_id", "account"]]);
    expect(withinIds.mock.calls).toEqual([["id", ids.slice(0, 100)], ["id", ids.slice(100)]]);
    expect(updated).toEqual([confirmed]);
  });

  it("checks the assignee is still a member of the same account before assignment", async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const member = vi.fn().mockReturnValue({ maybeSingle });
    const account = vi.fn().mockReturnValue({ eq: member });
    const from = vi.fn().mockReturnValue({ select: () => ({ eq: account }) });
    const db = { from } as unknown as SupabaseClient;

    const updated = await updateInboxConversations(db, "account", ["chat"], { assigned_agent_id: "former-member" });

    expect(from.mock.calls).toEqual([["profiles"]]);
    expect(account).toHaveBeenCalledWith("account_id", "account");
    expect(member).toHaveBeenCalledWith("user_id", "former-member");
    expect(updated).toEqual([]);
  });
});
