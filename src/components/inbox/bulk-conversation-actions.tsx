"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, ChevronDown, Clock3, FolderOpen, Loader2, UserPlus } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { loadInboxTeammates, type BulkConversationChange, type InboxTeammate } from "@/lib/inbox/bulk-conversations";
import { createClient } from "@/lib/supabase/client";

const STATUSES = [
  { value: "open", label: "statusOpen", icon: FolderOpen },
  { value: "pending", label: "statusPending", icon: Clock3 },
  { value: "closed", label: "statusClosed", icon: CheckCircle2 },
] as const;

export function BulkConversationActions({ accountId, disabled, busy, onChange }: {
  accountId: string | null;
  disabled: boolean;
  busy: boolean;
  onChange: (change: BulkConversationChange) => void;
}) {
  const t = useTranslations("Inbox.messageThread");
  const tBulk = useTranslations("Inbox.conversationList");
  const [assignmentOpen, setAssignmentOpen] = useState(false);
  const [teammates, setTeammates] = useState<InboxTeammate[] | "error" | null>(null);

  useEffect(() => {
    if (!assignmentOpen || !accountId) return;
    let cancelled = false;
    void loadInboxTeammates(createClient(), accountId).then(
      (rows) => { if (!cancelled) setTeammates(rows); },
      () => { if (!cancelled) setTeammates("error"); },
    );
    return () => { cancelled = true; };
  }, [assignmentOpen, accountId]);

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" size="xs" />} disabled={disabled}>
          {tBulk("changeStatus")}
          <ChevronDown aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="min-w-36">
          {STATUSES.map(({ value, label, icon: Icon }) => (
            <DropdownMenuItem key={value} onClick={() => onChange({ status: value })}>
              <Icon aria-hidden="true" />{t(label)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu open={assignmentOpen} onOpenChange={(open) => {
        if (open) setTeammates(null);
        setAssignmentOpen(open);
      }}>
        <DropdownMenuTrigger render={<Button variant="outline" size="xs" />} disabled={disabled}>
          <UserPlus aria-hidden="true" />{t("assign")}
          <ChevronDown aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="min-w-44 max-w-64">
          {teammates === null || teammates === "error" || teammates.length === 0 ? (
            <DropdownMenuItem disabled>
              {teammates === null ? tBulk("loadingTeammates") : teammates === "error" ? tBulk("teammatesFailed") : t("noTeammates")}
            </DropdownMenuItem>
          ) : teammates.map((teammate) => (
            <DropdownMenuItem key={teammate.user_id} onClick={() => onChange({ assigned_agent_id: teammate.user_id })}>
              <span className="truncate">{teammate.full_name || t("unknown")}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {busy && (
        <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />{tBulk("updating")}
        </span>
      )}
    </div>
  );
}
