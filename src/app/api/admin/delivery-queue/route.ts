import { NextResponse } from 'next/server';

import { parseCollegeFilter } from '@/lib/admin/oversight';
import { toErrorResponse } from '@/lib/auth/account';
import { requirePlatformAdmin } from '@/lib/auth/platform-admin';
import { loadDeliveryPlans } from '@/lib/whatsapp/delivery-forecast';
import { EMPTY_DELIVERY_PLAN } from '@/lib/whatsapp/delivery-plan';

export async function GET(request: Request) {
  try {
    const { admin } = await requirePlatformAdmin();
    const filter = parseCollegeFilter(request.url);
    if (!filter.ok) return NextResponse.json({ error: 'Invalid college' }, { status: 400 });

    const accounts = admin.from('accounts').select('id, name').order('name');
    if (filter.collegeId) accounts.eq('id', filter.collegeId);
    const [{ data, error }, { clients }] = await Promise.all([accounts, loadDeliveryPlans(admin)]);
    if (error) throw error;

    return NextResponse.json({ queues: (data ?? []).map(({ id, name }) => ({
      id, name, plan: clients.get(id) ?? EMPTY_DELIVERY_PLAN,
    })) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
