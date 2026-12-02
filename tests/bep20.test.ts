import assert from "node:assert/strict";
import { test } from "node:test";
import { bep20, bep20TopupError, isBep20Hash, usdtAmount } from "../config/bep20";
import { directPayMethods, isPayFirstTopupMethod, manualPayments, orderAmountParts } from "../config/payments";
import { revenueTotals } from "../lib/payments/revenue";
import { checkBep20Receipt } from "../lib/payments/bep20";

test("Exact USDT quote for every package and the cent-rounded single-report price", () => {
  for (const usd of [5,10,20,100,200,500,27]) {
    assert.equal(bep20TopupError(usd),null);
    assert.equal(usdtAmount(usd), usd + " USDT");
  }
  assert.ok(bep20TopupError(4));
  assert.ok(bep20TopupError(10.5));
  assert.equal(orderAmountParts(bep20.method,300).main,"0.38 USDT");
  assert.equal(orderAmountParts(bep20.method,100).main,"0.13 USDT");
  assert.ok(directPayMethods().includes(manualPayments.usdt_bep20));
  assert.equal(isPayFirstTopupMethod(bep20.method),false);
  assert.ok(!isBep20Hash(bep20.recipient));
  assert.equal(revenueTotals([], [{provider:bep20.method, amount:300, claimAmount:200, claimStatus:"confirmed", orderStatus:"paid"}]).checked,1.95);
});

test("Only a reviewed, exact, successful and finalized BEP20 transfer can be confirmed", async t => {
  const hash="0x"+"1".repeat(64), blockHash="0x"+"a".repeat(64);
  const event="0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const to="0x"+bep20.recipient.slice(2).toLowerCase().padStart(64,"0");
  const units=(usd:number)=>"0x"+(BigInt(Math.round(usd*100))*BigInt("10000000000000000")).toString(16).padStart(64,"0");
  const makeLog=(): {address:string; topics:string[]; data:string; removed:boolean} => ({address:bep20.token, topics:[event,"0x"+"0".repeat(24)+"2".repeat(40),to],data:units(20),removed:false});
  let log=makeLog(), status="0x1", head="0x12", chain="0x38", headerHash=blockHash, exists=true, offline=false;
  const mock=t.mock.method(globalThis,"fetch",async (_url: string,init: RequestInit)=>{
    if(offline) throw Error("offline");
    const {method,params}=JSON.parse(String(init.body));
    const result=method==="eth_chainId"?chain:method==="eth_getTransactionReceipt"?
      (exists?{transactionHash:hash,status,blockHash,blockNumber:"0x11",logs:[log]}:null):
      {number:params[0]==="finalized"?head:"0x11",hash:headerHash};
    return Response.json({result});
  });
  assert.ok(await checkBep20Receipt(hash,20,false)); assert.equal(mock.mock.callCount(),0);
  assert.equal(await checkBep20Receipt(hash,20,true),null);
  for (const amount of [19.99,20.01]) {log.data=units(amount);assert.ok(await checkBep20Receipt(hash,20,true));}
  log=makeLog(); log.data=units(.38);assert.equal(await checkBep20Receipt(hash,.38,true),null);
  log=makeLog();log.address=bep20.recipient;assert.ok(await checkBep20Receipt(hash,20,true));
  log=makeLog();log.topics[2]=hash;assert.ok(await checkBep20Receipt(hash,20,true));
  log=makeLog();log.topics[1]=to;assert.ok(await checkBep20Receipt(hash,20,true));
  log=makeLog();log.removed=true;assert.ok(await checkBep20Receipt(hash,20,true));
  log=makeLog();status="0x0";assert.ok(await checkBep20Receipt(hash,20,true));status="0x1";
  head="0x10";assert.ok(await checkBep20Receipt(hash,20,true));head="0x12";
  headerHash=hash;assert.ok(await checkBep20Receipt(hash,20,true));headerHash=blockHash;
  chain="0x1";assert.ok(await checkBep20Receipt(hash,20,true));chain="0x38";
  exists=false;assert.ok(await checkBep20Receipt(hash,20,true));exists=true;
  offline=true;assert.ok(await checkBep20Receipt(hash,20,true));
});
