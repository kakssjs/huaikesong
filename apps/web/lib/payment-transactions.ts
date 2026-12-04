import { fetchTransaction as legacyTransaction } from './opcpay';
import { isAlipayMembership, syncAlipayMembership } from './alipay-membership';
import type { listMembershipPayments } from '@i-renovation/shared';

export function fetchTransaction(row: Awaited<ReturnType<typeof listMembershipPayments>>[number]) {
  return isAlipayMembership(row) ? syncAlipayMembership(row) : legacyTransaction(row);
}
