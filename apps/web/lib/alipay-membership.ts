import { applyAlipayMembership, createAlipayMembership, expireOnlinePayment, getUser, listMembershipPayments, setUserVerified, type PaymentTransaction } from '@i-renovation/shared';
import { alipayCheckout, alipayQuery, alipayRefund, alipayRefundQuery, alipayCents, alipayNamespace } from './alipay';

type Row = Awaited<ReturnType<typeof listMembershipPayments>>[number];
export const directMembership = () => process.env.MEMBERSHIP_PAYMENT_PROVIDER === 'alipay';
export const isAlipayMembership = (row: Pick<Row, 'paymentReference'>) => row.paymentReference?.startsWith('alipay:') === true;
export const membershipTradeId = (id: number) => `YM_${alipayNamespace()}_${id}`;
const membershipRefundId = (id: number) => `YMR_${alipayNamespace()}_${id}`;

export async function readAlipayMembership(row: Row): Promise<PaymentTransaction> {
  const id = membershipTradeId(row.id);
  const r = await alipayQuery(id, row.amountCny * 100);
  let status: PaymentTransaction['status'] = ['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(r.trade_status) ? 'PAID' : 'PENDING';
  if (row.refund?.status === 'approved' || row.refund?.status === 'refunded') {
    const refund = await alipayRefundQuery(id, membershipRefundId(row.id));
    if (refund.refund_status === 'REFUND_SUCCESS' && alipayCents(refund.refund_amount) === row.amountCny * 100) status = 'REFUNDED';
  }
  return { status, tradeNo: r.trade_no || null, checkedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), source: 'alipay-query' };
}

export async function syncAlipayMembership(row: Row) {
  const result = await readAlipayMembership(row);
  await applyAlipayMembership(row.id, result);
  const company = await getUser(row.companyId);
  if (result.status === 'PAID' && company?.verified === 0) await setUserVerified(row.companyId, 1);
  return result;
}

export async function alipayCompanyCheckout(companyId: number) {
  const row = await createAlipayMembership(companyId);
  try {
    const trade = await alipayQuery(membershipTradeId(row.id), row.amountCny * 100);
    if (trade.trade_status === 'TRADE_CLOSED') {
      await expireOnlinePayment(row.id);
      throw new Error('原付款单已关闭，请重新点击购买');
    }
    if (['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(trade.trade_status)) {
      await syncAlipayMembership(row);
      throw new Error('原付款单已支付，会员已刷新；如需续费请重新发起购买');
    }
  } catch (error) {
    if ((error as { code?: string }).code !== 'ACQ.TRADE_NOT_EXIST') throw error;
  }
  return { paymentId: row.id, purchaseUrl: alipayCheckout(membershipTradeId(row.id), row.amountCny * 100,
    '予舍企业基础会员一个月', '/api/alipay/notify', '/contractor?payment_return=1') };
}

export async function alipayCompanyAccess(companyId: number) {
  const company = await getUser(companyId);
  if (!company || company.role !== 'company') throw new Error('仅企业账号可查询会员');
  if (company.demo !== 1) {
    const rows = await listMembershipPayments(companyId);
    for (const row of rows.filter(r => isAlipayMembership(r) && r.status !== 'refunded')) {
      try { await syncAlipayMembership(row); }
      catch (error) {
        if ((error as { code?: string }).code !== 'ACQ.TRADE_NOT_EXIST') throw error;
      }
    }
  }
  const updated = (await getUser(companyId))!;
  return { active: company.demo === 1 || Date.parse(updated.membershipExpiresAt || '') > Date.now(),
    expiresAt: updated.membershipExpiresAt || null, demo: company.demo === 1 };
}

export async function refundAlipayMembership(row: Row) {
  if (row.refund?.status !== 'approved') throw new Error('请先审批退款申请');
  await alipayRefund(membershipTradeId(row.id), membershipRefundId(row.id), row.amountCny * 100);
  await syncAlipayMembership(row);
}
