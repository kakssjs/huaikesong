import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AlipaySdk } from 'alipay-sdk';
import { alipayAmount, alipayCents, alipayConfig, alipayCheckout, alipayNotify, alipayQuery, alipayRefund, alipayRefundQuery, alipayClose, alipayBill } from '../apps/web/lib/alipay.ts';
const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
Object.assign(process.env, { ALIPAY_ENV: 'sandbox', ALIPAY_APP_ID: '2026000000000001', ALIPAY_SELLER_ID: '2088000000000001',
  ALIPAY_PRIVATE_KEY: key.privateKey.export({type:'pkcs8',format:'pem'}), ALIPAY_PUBLIC_KEY: key.publicKey.export({type:'spki',format:'pem'}), PUBLIC_BASE_URL: 'https://example.com:8443' });
assert.equal(alipayAmount(3900), '39.00'); assert.equal(alipayCents('39.00'),3900);
for (const x of [0,-1,1.1,NaN,Infinity,10000000001]) assert.throws(()=>alipayAmount(x));
for (const x of ['-1','1e2','0.001','NaN',39]) assert.throws(()=>alipayCents(x));
assert.match(alipayConfig().gateway,/sandbox/);
assert.throws(()=>alipayConfig({...process.env,ALIPAY_ENV:''}));
assert.throws(()=>alipayConfig({...process.env,PUBLIC_BASE_URL:'http://example.com'}));
const url = new URL(alipayCheckout('YM_1',3900,'会员','/api/alipay/notify','/contractor'));
assert.match(url.hostname,/alipaydev.com$/); assert.equal(JSON.parse(url.searchParams.get('biz_content')).total_amount,'39.00');
assert.throws(()=>alipayCheckout('bad-id',3900,'会员','/api/alipay/notify','/'));
const fields = {app_id:process.env.ALIPAY_APP_ID,seller_id:process.env.ALIPAY_SELLER_ID,out_trade_no:'YM_1',total_amount:'39.00',trade_status:'TRADE_SUCCESS',trade_no:'t1'};
function notification(values) {
 const plain=Object.entries(values).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join('&');
 return new URLSearchParams({...values,sign_type:'RSA2',sign:sign('RSA-SHA256',Buffer.from(plain),key.privateKey).toString('base64')}).toString();
}
const body=notification(fields);
assert.equal(alipayNotify(body).out_trade_no,'YM_1');
assert.throws(()=>alipayNotify(body.replace('39.00','40.00')));
assert.throws(()=>alipayNotify(body+'&app_id=duplicate'));
assert.throws(()=>alipayNotify(notification({...fields,app_id:'2026000000000002'})));
assert.throws(()=>alipayNotify(notification({...fields,seller_id:'2088000000000002'})));
const exec=AlipaySdk.prototype.exec;
let reply={code:'10000',...fields};
AlipaySdk.prototype.exec=async function(method,params,options){assert.equal(options.validateSign,true);return reply;};
try {
 assert.equal((await alipayQuery('YM_1',3900)).trade_status,'TRADE_SUCCESS');
 await assert.rejects(alipayQuery('YM_1',4000));
 reply={...reply,seller_id:'wrong'}; await assert.rejects(alipayQuery('YM_1',3900));
 reply={code:'10000',out_trade_no:'YM_1',refund_fee:'39.00'};await alipayRefund('YM_1','R_1',3900);
 await assert.rejects(alipayRefund('YM_1','R_1',3800));
 reply={code:'10000',out_trade_no:'YM_1',out_request_no:'R_1'};await alipayRefundQuery('YM_1','R_1');
 await assert.rejects(alipayRefundQuery('YM_1','R_2'));await alipayClose('YM_1');
 reply={code:'10000',bill_download_url:'https://download.alipay.com/test'};await alipayBill('2026-12-01');
 reply={code:'10000',bill_download_url:'https://alipay.com.evil.test/test'};await assert.rejects(alipayBill('2026-12-01'));
 reply={code:'40004',sub_code:'ACQ.TRADE_NOT_EXIST'};await assert.rejects(alipayQuery('YM_1',3900),e=>e.code==='ACQ.TRADE_NOT_EXIST');
} finally {AlipaySdk.prototype.exec=exec;}
console.log('PASS Alipay sandbox URL, RSA2 signing/notify verification, amount/app/seller binding, refund identity, close and bill URL validation (offline fixtures, no real payment)');
