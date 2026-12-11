// POST /api/admin/colleges/[id]/direct-login — generate a one-time
// magic-link URL so a platform admin can sign in as the college owner
// without resetting their password.

import { NextResponse } from "next/server";

import { generateDirectLoginLink } from "@/lib/admin/direct-login";
import { ForbiddenError, toErrorResponse } from "@/lib/auth/account";
import { requirePlatformAdmin } from "@/lib/auth/platform-admin";
import { getT } from "@/lib/i18n/translate";
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from "@/lib/rate-limit";

const t = getT("Api.adminColleges");

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    if (request.headers.get("x-requested-with") !== "StudyPak") {
      throw new ForbiddenError();
    }
    const { admin, userId } = await requirePlatformAdmin();
    const limit = checkRateLimit(`admin:collegeDirectLogin:${userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    const { data: account, error } = await admin
      .from("accounts")
      .select("owner_user_id, deletion_started_at")
      .eq("id", id)
      .maybeSingle();

    if (error) return NextResponse.json({ error: t("updateFailed") }, { status: 500 });
    if (!account) return NextResponse.json({ error: t("notFound") }, { status: 404 });
    if (account.deletion_started_at) {
      return NextResponse.json({ error: t("deletionInProgress") }, { status: 409 });
    }
    if (account.owner_user_id === userId) {
      return NextResponse.json({ error: t("ownPassword") }, { status: 400 });
    }

    const { data: targetAdmin, error: targetAdminErr } = await admin
      .from("platform_admins")
      .select("user_id")
      .eq("user_id", account.owner_user_id)
      .maybeSingle();
    if (targetAdminErr) return NextResponse.json({ error: t("updateFailed") }, { status: 500 });
    if (targetAdmin) return NextResponse.json({ error: t("deleteProtected") }, { status: 403 });

    const directLogin = await generateDirectLoginLink(admin, account.owner_user_id);
    if (!directLogin) {
      return NextResponse.json({ error: t("updateFailed") }, { status: 500 });
    }

    return NextResponse.json(
      { directLogin },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
