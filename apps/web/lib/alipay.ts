import { AlipaySdk } from 'alipay-sdk';
import { createHash } from 'node:crypto';

export function alipayNamespace() {
  const value = process.env.ALIPAY_ORDER_NAMESPACE || '';
  if (!/^[A-Za-z0-9_]{1,40}$/.test(value)) throw new Error('请配置固定且独立的支付宝订单实例标识');
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** Money stays in integer fen until it crosses the Alipay API boundary. */
export function alipayAmount(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 1 || cents > 10_000_000_000) throw new Error('支付宝金额无效');
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

export function alipayCents(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{1,9}(\.\d{1,2})?$/.test(value)) throw new Error('支付宝金额格式无效');
  const [whole, fraction = ''] = value.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents > 10_000_000_000) throw new Error('支付宝金额超出范围');
  return cents;
}

export function alipayConfig(env = process.env) {
  const mode = env.ALIPAY_ENV;
  if (mode !== 'sandbox' && mode !== 'production') throw new Error('请明确配置 ALIPAY_ENV');
  const appId = env.ALIPAY_APP_ID || '';
  const privateKey = env.ALIPAY_PRIVATE_KEY?.replace(/\\n/g, '\n');
  const alipayPublicKey = env.ALIPAY_PUBLIC_KEY?.replace(/\\n/g, '\n');
  const sellerId = env.ALIPAY_SELLER_ID || '';
  if (!/^\d{16}$/.test(appId) || !privateKey || !alipayPublicKey || !/^2088\d{12}$/.test(sellerId)) {
    throw new Error('支付宝应用、签名密钥或收款方尚未配置');
  }
  const base = new URL(env.PUBLIC_BASE_URL || '');
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('支付宝回调需要配置 HTTPS 站点根地址');
  }
  return { appId, privateKey, alipayPublicKey, sellerId, base,
    gateway: mode === 'sandbox' ? 'https://openapi-sandbox.dl.alipaydev.com/gateway.do' : 'https://openapi.alipay.com/gateway.do' };
}

function client() {
  const c = alipayConfig();
  return new AlipaySdk({ appId: c.appId, privateKey: c.privateKey, alipayPublicKey: c.alipayPublicKey,
    gateway: c.gateway, signType: 'RSA2', keyType: c.privateKey.includes('BEGIN PRIVATE KEY') ? 'PKCS8' : 'PKCS1',
    camelcase: false, timeout: 15000 });
}

function orderId(id: string) {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(id)) throw new Error('支付宝商户单号无效');
  return id;
}

export async function alipayRequest(method: string, bizContent: Record<string, unknown>) {
  let result;
  try {
    result = await client().exec(method, { bizContent }, { validateSign: true });
  } catch { throw new Error('支付宝通信或响应验签失败，请使用原单号查询后重试'); }
  if (result.code !== '10000') {
    // Expose only a stable machine code, never raw provider responses or signing data.
    throw Object.assign(new Error('支付宝未确认本次操作，请查询原记录后重试'), { code: result.sub_code || result.code });
  }
  return result;
}

export function alipayCheckout(id: string, cents: number, subject: string, notifyPath: string, returnPath: string) {
  const c = alipayConfig();
  if (!subject || subject.length > 256 || /[/=&]/.test(subject)) throw new Error('支付宝订单标题无效');
  if (!notifyPath.startsWith('/api/') || !returnPath.startsWith('/') || returnPath.startsWith('//')) throw new Error('支付返回路径无效');
  return client().pageExec('alipay.trade.page.pay', 'GET', {
    notifyUrl: new URL(notifyPath, c.base).href, returnUrl: new URL(returnPath, c.base).href,
    bizContent: { out_trade_no: orderId(id), total_amount: alipayAmount(cents), subject,
      product_code: 'FAST_INSTANT_TRADE_PAY', qr_pay_mode: '1' },
  });
}

export async function alipayQuery(id: string, amountCents: number) {
  const r = await alipayRequest('alipay.trade.query', { out_trade_no: orderId(id) });
  // trade.query is signed under this app; seller_id is not a documented required response field.
  if (r.out_trade_no !== id || alipayCents(r.total_amount) !== amountCents || (r.seller_id !== undefined && r.seller_id !== alipayConfig().sellerId)) {
    throw new Error('支付宝订单金额或收款方不匹配');
  }
  if (!['WAIT_BUYER_PAY', 'TRADE_SUCCESS', 'TRADE_FINISHED', 'TRADE_CLOSED'].includes(r.trade_status)) throw new Error('支付宝交易状态无法确认');
  return r;
}

export function alipayNotify(body: string) {
  if (body.length > 65536) throw new Error('支付通知过大');
  const fields = new URLSearchParams(body);
  const params: Record<string, string> = {};
  for (const [key, value] of fields) {
    if (key in params) throw new Error('支付通知存在重复字段');
    params[key] = value;
  }
  const c = alipayConfig();
  if (params.sign_type !== 'RSA2' || !client().checkNotifySignV2(params) || params.app_id !== c.appId || params.seller_id !== c.sellerId) {
    throw new Error('支付通知验签或应用收款方校验失败');
  }
  orderId(params.out_trade_no);
  alipayCents(params.total_amount);
  return params;
}

export async function alipayRefund(id: string, refundId: string, cents: number) {
  const r = await alipayRequest('alipay.trade.refund', { out_trade_no: orderId(id),
    out_request_no: orderId(refundId), refund_amount: alipayAmount(cents) });
  if (r.out_trade_no !== id || alipayCents(r.refund_fee) !== cents) throw new Error('支付宝退款回执不匹配');
  return r;
}

export async function alipayRefundQuery(id: string, refundId: string) {
  const r = await alipayRequest('alipay.trade.fastpay.refund.query', { out_trade_no: orderId(id), out_request_no: orderId(refundId) });
  if (r.out_trade_no !== id || r.out_request_no !== refundId) throw new Error('支付宝退款查询回执不匹配');
  return r;
}

export async function alipayClose(id: string) {
  return alipayRequest('alipay.trade.close', { out_trade_no: orderId(id) });
}

export async function alipayBill(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('账单日期无效');
  const r = await alipayRequest('alipay.data.dataservice.bill.downloadurl.query', { bill_type: 'trade', bill_date: date });
  const url = new URL(r.bill_download_url);
  if (url.protocol !== 'https:' || !(url.hostname === 'alipay.com' || url.hostname.endsWith('.alipay.com')) || url.username || url.password) throw new Error('支付宝账单地址无效');
  return url.href;
}
