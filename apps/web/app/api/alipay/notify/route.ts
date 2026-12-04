import { listMembershipPayments } from '@i-renovation/shared';
import { handleProviderCallback } from '@i-renovation/shared/workflow-db';
import { alipayNotify, alipayCents } from '@/lib/alipay';
import { syncAlipayMembership, isAlipayMembership, membershipTradeId } from '@/lib/alipay-membership';

export async function POST(req: Request) {
  try {
    if (Number(req.headers.get('content-length')) > 65536) return new Response('failure', { status: 413 });
    const body = await req.text();
    const params = alipayNotify(body);
    if (params.out_trade_no.startsWith('YM_')) {
      const row = (await listMembershipPayments()).find(r => isAlipayMembership(r) && membershipTradeId(r.id) === params.out_trade_no);
      if (!row || alipayCents(params.total_amount) !== row.amountCny * 100) throw new Error('unknown order');
      await syncAlipayMembership(row);
    } else {
      await handleProviderCallback('payment', { headers: Object.fromEntries(req.headers), body });
    }
    return new Response('success', { headers: { 'Cache-Control': 'no-store' } });
  } catch { return new Response('failure', { status: 400 }); }
}
