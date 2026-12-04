import { createHash } from 'node:crypto';
import { getAlipayOperation, saveAlipayOperation } from '@i-renovation/shared';
import type { PaymentProvider } from '@i-renovation/shared/contract-providers';
import { alipayAmount, alipayCheckout, alipayCents, alipayClose, alipayNotify, alipayQuery, alipayRefund, alipayRefundQuery, alipayNamespace } from './alipay';

const tradeId = (key: string) => 'YC_' + createHash('sha256').update(alipayNamespace() + ':' + key).digest('hex').slice(0, 48);

export const alipayContractProvider: PaymentProvider = {
  name: 'alipay-web',
  async createPayment(input) {
    alipayAmount(input.amountCents);
    if (input.kind === 'release') throw new Error('网页收款不支持向装修公司拨付，需配置独立结算服务商');
    const id = tradeId(input.idempotencyKey);
    if (input.kind === 'refund') {
      // One refund is bound to one original payment; never guess a multi-payment allocation.
      if (input.relatedExternalIds?.length !== 1) throw new Error('多笔入金退款需拆分并核对原支付单');
      const originalId = input.relatedExternalIds[0];
      const original = await getAlipayOperation(originalId);
      if (!original || original.kind !== 'fund' || original.contractId !== input.contractId || input.amountCents > original.amountCents) throw new Error('退款原单无效');
      await saveAlipayOperation(id, { kind: 'refund', originalId, contractId: input.contractId, amountCents: input.amountCents });
      await alipayRefund(originalId, id, input.amountCents);
      return { externalId: id };
    }
    await saveAlipayOperation(id, { kind: 'fund', amountCents: input.amountCents, contractId: input.contractId });
    return { externalId: id, payUrl: alipayCheckout(id, input.amountCents, '予舍装修合同款', '/api/alipay/notify', '/orders') };
  },
  async fetchPayment(id) {
    const op = await getAlipayOperation(id);
    if (!op) return null;
    const r = op.kind === 'fund' ? await alipayQuery(id, op.amountCents) : await alipayRefundQuery(op.originalId!, id);
    const success = op.kind === 'fund' ? ['TRADE_SUCCESS', 'TRADE_FINISHED'].includes(r.trade_status)
      : r.refund_status === 'REFUND_SUCCESS' && alipayCents(r.refund_amount) === op.amountCents;
    return { provider: 'alipay-web', externalId: id, receiptId: r.trade_no || id,
      status: success ? 'succeeded' : op.kind === 'fund' && r.trade_status === 'TRADE_CLOSED' ? 'failed' : 'pending',
      amountCents: op.amountCents, reconciled: success, ...(success ? { confirmedAt: new Date().toISOString() } : {}) };
  },
  async verifyCallback(input) {
    const params = alipayNotify(input.body);
    const op = await getAlipayOperation(params.out_trade_no);
    if (!op || op.kind !== 'fund' || alipayCents(params.total_amount) !== op.amountCents) return null;
    return { externalId: params.out_trade_no };
  },
  async cancelPayment(id) {
    const op = await getAlipayOperation(id);
    if (!op || op.kind !== 'fund') return false;
    const r = await alipayQuery(id, op.amountCents);
    if (r.trade_status === 'TRADE_CLOSED') return true;
    if (r.trade_status !== 'WAIT_BUYER_PAY') return false;
    await alipayClose(id);
    return (await alipayQuery(id, op.amountCents)).trade_status === 'TRADE_CLOSED';
  },
};
