import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { EXCLUDED_PUBLIC_PROFILE_ID } from '@/lib/profile/completion';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Metrics = {
  members: number;
  listings: number;
  orders: number;
  trustInCirculation: number;
  founderBuyers: number;
  aiAgentRuns: number;
  aiCreditsUsed: number;
  walletTransactions: number;
};

const METRICS_PAGE_SIZE = 100;

async function loadAllMetricRows<T>(
  loadPage: (from: number, to: number) => PromiseLike<{
    data: T[] | null;
    error: { message: string } | null;
  }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += METRICS_PAGE_SIZE) {
    const { data, error } = await loadPage(from, from + METRICS_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const page = data ?? [];
    rows.push(...page);
    if (page.length < METRICS_PAGE_SIZE) return rows;
  }
}

async function safeCount(
  admin: ReturnType<typeof createAdminClient>,
  table: string,
): Promise<number> {
  try {
    // A few legacy tables (including founder_investments) do not expose an
    // `id` column. Counting `*` keeps this helper schema-agnostic.
    const { count, error } = await admin.from(table).select('*', { count: 'exact', head: true });
    if (error) {
      console.warn(`metrics: failed to count ${table}:`, error.message);
      return 0;
    }
    return count ?? 0;
  } catch (err) {
    console.warn(`metrics: exception counting ${table}:`, err);
    return 0;
  }
}

export async function GET() {
  const admin = createAdminClient();

  // Match the public homepage's member total: every non-deleted real member
  // counts regardless of onboarding state. The identified internal test account
  // is excluded from both member totals and Trust-balance aggregation.
  let members = 0;
  let trustProfileIds = new Set<string>();
  try {
    // Use explicit small pages: the Supabase API row cap is lower than the
    // current profile count, so a single select silently undercounts members.
    const data = await loadAllMetricRows<{ id: string; email: string | null; deleted_at: string | null }>(
      (from, to) => admin
        .from('profiles')
        .select('id, email, deleted_at')
        .order('id', { ascending: true })
        .range(from, to),
    );
    const activeProfiles = data.filter((profile) => !profile.deleted_at && profile.id !== EXCLUDED_PUBLIC_PROFILE_ID);
    members = activeProfiles.length;
    trustProfileIds = new Set(
      activeProfiles
        .filter((profile) => !(typeof profile.email === 'string' && profile.email.toLowerCase().endsWith('@adaptivetest.local')))
        .map((profile) => profile.id)
    );
  } catch (err) {
    console.warn('metrics: exception loading public profiles:', err);
  }

  // Only live community listings belong in investor traction. External
  // retailer/provider catalogue rows are a separate marketplace surface.
  let listings = 0;
  try {
    const { count, error } = await admin
      .from('listings')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'active');
    if (error) console.warn('metrics: failed to count active listings:', error.message);
    listings = count ?? 0;
  } catch (err) {
    console.warn('metrics: exception counting active listings:', err);
  }

  // Count paid marketplace order parents once, including orders still in
  // fulfilment. Product baskets keep their parent at `paid` while each item
  // advances independently, so counting only `completed`/`delivered` misses
  // genuine paid orders. Pending, disputed, refunded, and cancelled orders do
  // not qualify.
  let orders = 0;
  try {
    const { count, error } = await admin
      .from('orders')
      .select('*', { count: 'exact', head: true })
      .in('status', ['paid', 'in_progress', 'completed', 'delivered']);
    if (error) console.warn('metrics: failed to count paid orders:', error.message);
    orders = count ?? 0;
  } catch (err) {
    console.warn('metrics: exception counting paid orders:', err);
  }

  // Count distinct paid members rather than investment rows. The legacy table
  // has changed shape over time, so support its known buyer-key variants.
  let founderBuyers = 0;
  try {
    const data = await loadAllMetricRows<Record<string, unknown>>(
      (from, to) => admin.from('founder_investments').select('*').range(from, to),
    );
    const buyerIds = data
      .map((row) => row.user_id ?? row.buyer_id ?? row.member_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    founderBuyers = buyerIds.length > 0 ? new Set(buyerIds).size : data.length;
  } catch (err) {
    console.warn('metrics: exception loading founder investments:', err);
  }

  // ₮ in circulation — sum of trust_balances.balance across all users
  let trustInCirculation = 0;
  try {
    const data = await loadAllMetricRows<{ user_id: string | null; balance: number | null }>(
      (from, to) => admin
        .from('trust_balances')
        .select('user_id, balance')
        .order('user_id', { ascending: true })
        .range(from, to),
    );
    trustInCirculation = data.reduce(
      (sum, row) => trustProfileIds.has(row.user_id ?? '') ? sum + (row.balance ?? 0) : sum,
      0,
    );
  } catch (err) {
    console.warn('metrics: trust_balances sum failed:', err);
  }

  // AI agent runs are recorded as Trust ledger debits. `ai_credits` is a
  // separate purchased-credit balance and must not be presented as agent-run
  // count (it was previously the source of a misleading zero on this slide).
  let aiAgentRuns = 0;
  try {
    const data = await loadAllMetricRows<{ type: string | null }>(
      (from, to) => admin.from('trust_ledger').select('type').neq('type', 'test_seed').range(from, to),
    );
    aiAgentRuns = data.filter((row) => {
      const type = row.type ?? '';
      return type.startsWith('agent_') && !type.startsWith('agent_refund_');
    }).length;
  } catch (err) {
    console.warn('metrics: agent run count failed:', err);
  }

  // Keep the purchased AI-credit total available for API consumers that still
  // use it, but expose it separately from actual agent-run count.
  let aiCreditsUsed = 0;
  try {
    const data = await loadAllMetricRows<{ lifetime_spent: number | null }>(
      (from, to) => admin.from('ai_credits').select('lifetime_spent').range(from, to),
    );
    aiCreditsUsed = data.reduce((sum, row) => sum + (row.lifetime_spent ?? 0), 0);
  } catch (err) {
    console.warn('metrics: ai_credits sum failed:', err);
  }

  // Unified wallet activity: Trust ledger entries, completed fiat top-ups,
  // completed member transfers, and completed orders. The test seed is
  // intentionally excluded from public traction while it remains in the
  // historical database pending explicit cleanup approval.
  let walletTransactions = 0;
  try {
    const [ledgerRes, depositsRes, transfersRes] = await Promise.all([
      admin.from('trust_ledger').select('*', { count: 'exact', head: true }).neq('type', 'test_seed'),
      admin.from('money_deposits').select('*', { count: 'exact', head: true }).eq('status', 'completed'),
      admin.from('wallet_transfers').select('*', { count: 'exact', head: true }).eq('status', 'completed'),
    ]);
    walletTransactions =
      (ledgerRes.count ?? 0) +
      (depositsRes.count ?? 0) +
      (transfersRes.count ?? 0) +
      orders;
  } catch (err) {
    console.warn('metrics: wallet transaction count failed:', err);
  }

  const body: Metrics = {
    members,
    listings,
    orders,
    trustInCirculation,
    founderBuyers,
    aiAgentRuns,
    aiCreditsUsed,
    walletTransactions,
  };

  return NextResponse.json(body, {
    headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
  });
}
