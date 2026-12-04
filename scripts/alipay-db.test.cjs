const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),ts=require('typescript'),assert=require('node:assert/strict');
const {test,after}=require('node:test');
const dir=fs.mkdtempSync(path.join(__dirname,'.alipay-test-'));
for(const name of fs.readdirSync(path.join(__dirname,'../packages/shared/src')).filter(n=>n.endsWith('.ts'))) {
 fs.writeFileSync(path.join(dir,name.replace(/\.ts$/,'.js')),ts.transpileModule(fs.readFileSync(path.join(__dirname,'../packages/shared/src',name),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText);
}
process.env.IRENO_PGLITE_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'yushe-alipay-'));
const db=require(path.join(dir,'db.js'));
for(const name of ['alipay','alipay-contract']) {
 fs.writeFileSync(path.join(dir,name+'.js'),ts.transpileModule(fs.readFileSync(path.join(__dirname,'../apps/web/lib',name+'.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText);
}

test('direct memberships preserve legacy expiry, apply and refund once, reject operation collisions',async()=>{
 const company=await db.createUser({role:'company',name:'合成支付宝公司'});
 await db.setCompanyMembership(company.id,{membershipExpiresAt:'2099-01-01T00:00:00.000Z',membershipStatus:'active'});
 const legacy=await db.getOrCreateOnlinePayment(company.id,null,{user_id:'legacy',sku_id:'old',callback_url:'https://example.com',keyPrefix:'old'});
 const [a,b]=await Promise.all([db.createAlipayMembership(company.id),db.createAlipayMembership(company.id)]);
 assert.equal(a.id,b.id);assert.notEqual(a.id,legacy.id);
 const snap={status:'PAID',tradeNo:'synthetic-trade',checkedAt:new Date().toISOString(),fetchedAt:new Date().toISOString(),source:'test'};
 await db.applyAlipayMembership(a.id,snap);
 assert.equal((await db.getUser(company.id)).membershipExpiresAt,'2099-02-01T00:00:00.000Z');
 await db.applyAlipayMembership(a.id,snap);
 assert.equal((await db.getUser(company.id)).membershipExpiresAt,'2099-02-01T00:00:00.000Z');
 await db.applyAlipayMembership(a.id,{...snap,status:'REFUNDED'});
 assert.equal((await db.getUser(company.id)).membershipExpiresAt,'2099-01-01T00:00:00.000Z');
 await db.applyAlipayMembership(a.id,snap);
 assert.equal((await db.getUser(company.id)).membershipExpiresAt,'2099-01-01T00:00:00.000Z');
 const payload={kind:'fund',amountCents:3900,contractId:'synthetic-contract'};
 await db.saveAlipayOperation('synthetic-op',payload);await db.saveAlipayOperation('synthetic-op',payload);
 await assert.rejects(db.saveAlipayOperation('synthetic-op',{...payload,amountCents:4000}));
 assert.deepEqual(await db.getAlipayOperation('synthetic-op'),payload);
});

after(()=>fs.rmSync(dir,{recursive:true,force:true}));

test('contract adapter persists fund/refund identities, verifies receipts and refuses unsupported payouts',async()=>{
 const crypto=require('node:crypto'),Module=require('node:module');
 const key=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
 Object.assign(process.env,{ALIPAY_ENV:'sandbox',ALIPAY_ORDER_NAMESPACE:'test_contract',ALIPAY_APP_ID:'2026000000000001',ALIPAY_SELLER_ID:'2088000000000001',
 ALIPAY_PRIVATE_KEY:key.privateKey.export({type:'pkcs8',format:'pem'}),ALIPAY_PUBLIC_KEY:key.publicKey.export({type:'spki',format:'pem'}),PUBLIC_BASE_URL:'https://example.com'});
 const load=Module._load;
 Module._load=function(id,...args){return id==='@i-renovation/shared'?db:load.call(this,id,...args);};
 let provider;
 try{provider=require(path.join(dir,'alipay-contract.js')).alipayContractProvider;}finally{Module._load=load;}
 const {AlipaySdk}=require('alipay-sdk'),exec=AlipaySdk.prototype.exec;
 let status='WAIT_BUYER_PAY';
 AlipaySdk.prototype.exec=async function(method,{bizContent:b},options){
  assert.equal(options.validateSign,true);
  if(method==='alipay.trade.query')return {code:'10000',out_trade_no:b.out_trade_no,total_amount:'100.00',trade_no:'synthetic',trade_status:status};
  if(method==='alipay.trade.refund')return {code:'10000',out_trade_no:b.out_trade_no,refund_fee:b.refund_amount};
  if(method==='alipay.trade.fastpay.refund.query')return {code:'10000',out_trade_no:b.out_trade_no,out_request_no:b.out_request_no,refund_status:'REFUND_SUCCESS',refund_amount:'20.00',trade_no:'synthetic'};
  if(method==='alipay.trade.close'){status='TRADE_CLOSED';return {code:'10000'};}
  throw Error('unexpected method');
 };
 try{
  const input={contractId:'contract-test',kind:'fund',amountCents:10000,idempotencyKey:'fund-test'};
  const fund=await provider.createPayment(input);assert.ok(fund.payUrl);assert.deepEqual(await provider.createPayment(input),fund);
  assert.equal((await provider.fetchPayment(fund.externalId)).status,'pending');
  status='TRADE_SUCCESS';assert.equal((await provider.fetchPayment(fund.externalId)).status,'succeeded');
  assert.equal(await provider.cancelPayment(fund.externalId),false);
  const refund=await provider.createPayment({...input,kind:'refund',amountCents:2000,idempotencyKey:'refund-test',relatedExternalIds:[fund.externalId]});
  assert.equal((await provider.fetchPayment(refund.externalId)).amountCents,2000);
  assert.equal((await provider.fetchPayment(refund.externalId)).status,'succeeded');
  await assert.rejects(provider.createPayment({...input,kind:'release'}));
  await assert.rejects(provider.createPayment({...input,kind:'refund',relatedExternalIds:[fund.externalId,'other']}));
  await assert.rejects(provider.createPayment({...input,amountCents:1}));
  status='WAIT_BUYER_PAY';assert.equal(await provider.cancelPayment(fund.externalId),true);
 }finally{AlipaySdk.prototype.exec=exec;}
});
