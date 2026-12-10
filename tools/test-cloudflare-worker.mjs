import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

process.loadEnvFile(".dev.vars");
const origin = "http://127.0.0.1:8791";
const dbOrigin = process.env.NEXT_PUBLIC_SUPABASE_URL;
assert.equal(dbOrigin, "http://127.0.0.1:" + (process.env.TURNITOUT_TEST_SUPABASE_PORT ?? "54321"));
const admin = createClient(dbOrigin, process.env.SUPABASE_SERVICE_ROLE_KEY, {auth:{persistSession:false,autoRefreshToken:false}});
const marker = randomUUID().slice(0, 8);
let modelRequests = 0;
let redirectRequests = 0;
const redirectOnce = process.env.TURNITOUT_TEST_MODEL_REDIRECT === "1";
const retryOnce = process.env.TURNITOUT_TEST_RETRY_ONCE === "1";
const model = createServer(async (req, res) => {
  if (req.url === "/redirect-target") {
    redirectRequests += 1;
    res.writeHead(400).end();
    return;
  }
  try {
    const parts = [];
    for await (const data of req) parts.push(data);
    assert.equal(req.url, "/chat/completions");
    assert.equal(req.headers.authorization, "Bearer turnitout-local-worker-fixture");
    const body = JSON.parse(Buffer.concat(parts).toString());
    assert.equal(body.store, false);
    assert.equal(body.model, "gpt-6-luna");
    const draft = body.messages.at(-1).content.match(/<draft>\s*([\s\S]*?)\s*<\/draft>/);
    const rows = JSON.parse(draft[1]);
    modelRequests += 1;
    if (redirectOnce && modelRequests === 1) {
      res.writeHead(307, { location: "/redirect-target" }).end();
      return;
    }
    if (retryOnce && modelRequests === 1) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "rate_limit_exceeded" } }));
      return;
    }
    const content = JSON.stringify({sentences:rows.map(({id})=>({id,risk:"low"}))});
    res.writeHead(200, {"content-type":"application/json"});
    res.end(JSON.stringify({choices:[{message:{content},finish_reason:"stop"}],usage:{prompt_tokens:42,completion_tokens:20}}));
  } catch {
    res.writeHead(400);
    res.end(JSON.stringify({error:{code:"invalid_test_fixture"}}));
  }
});

async function read(resultPromise) {
  const {data,error}=await resultPromise;
  assert.equal(error,null,error?.message);
  return data;
}
async function account(label) {
  const email = "cfqa-" + label + "-" + marker + "@example.com";
  const password = "LocalFixture9-" + randomUUID();
  const {user} = await read(admin.auth.admin.createUser({email,password,email_confirm:true}));
  const jar=new Map();
  const client=createServerClient(dbOrigin,process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,{cookies:{
    getAll(){return [...jar].map(([name,value])=>({name,value}));},
    setAll(items){for(const {name,value} of items) jar.set(name,value);}
  }});
  await read(client.auth.signInWithPassword({email,password}));
  return {id:user.id,cookie:[...jar].map(([k,v])=>k+"="+encodeURIComponent(v)).join("; ")};
}
async function request(path,{user,method="GET",body,headers={},status=200}={}) {
  const response=await fetch(origin+path,{method,body,headers:{...headers,...(user?{cookie:user.cookie}:{})},redirect:"manual",signal:AbortSignal.timeout(90000)});
  const value=await response.text();
  assert.equal(response.status,status,path+" response head: "+value.slice(0,150));
  return {value, response};
}

model.listen(8796,"127.0.0.1");
await once(model,"listening");
try {
  const owner = await account("owner");
  const other = await account("other");
  assert.match((await request("/dashboard",{user:owner})).value,/Overview|My workspace|Your account/i);
  assert.match((await request("/reports/new",{user:owner})).value,/Daily free report/i);
  console.log("PASS authenticated dashboard and personalised report form");

  const text=Array.from({length:Number(process.env.TURNITOUT_TEST_TEXT_REPEATS ?? 175)},(_,i)=>"In sample "+i+", my class collected water in a blue bucket and recorded the total in an ordinary paper notebook. Before leaving, our team moved the equipment next to the north door so another class could find it.").join("\n\n");
  const order=await read(admin.from("orders").insert({user_id:owner.id,title:"Cloudflare synthetic long report "+marker,service_type:"combined_screening",status:"awaiting_payment",source_text:text,price:1500,currency:"hkd",integrity_confirmed:true}).select("id").single());
  const payload=JSON.stringify({id:"evt_"+marker,type:"checkout.session.completed",data:{object:{id:"cs_"+marker,payment_status:"paid",amount_total:1500,currency:"hkd",payment_intent:"pi_"+marker,metadata:{order_id:order.id}}}});
  const ts=Math.floor(Date.now()/1000);
  const signature="t="+ts+",v1="+createHmac("sha256",process.env.STRIPE_WEBHOOK_SECRET).update(ts+"."+payload).digest("hex");
  for(let i=0;i<2;i++) await request("/api/stripe/webhook",{method:"POST",body:payload,headers:{"content-type":"application/json","stripe-signature":signature}});
  assert.equal((await read(admin.from("payments").select("id").eq("order_id",order.id))).length,1);
  assert.equal((await read(admin.from("orders").select("status").eq("id",order.id).single())).status,"screening");
  console.log("PASS signed Stripe payment callback, duplicate delivery and order handoff");


  const topup = await read(admin.from("credit_topups").insert({user_id:owner.id,amount:78,usd:10,method:"nowpayments",status:"awaiting_payment"}).select("id").single());
  const crypto = await read(admin.from("crypto_payments").insert({order_id:topup.id,topup_id:topup.id,user_id:owner.id,usd:10,pay_currency:"usdttrc20",pay_amount:10,np_payment_id:"np_"+marker}).select("id").single());
  const cryptoPayload = JSON.stringify({actually_paid:10,order_id:topup.id,pay_amount:10,pay_currency:"usdttrc20",payment_id:"np_"+marker,payment_status:"finished",price_amount:10,price_currency:"usd"});
  const cryptoSignature = createHmac("sha512",process.env.NOWPAYMENTS_IPN_SECRET).update(cryptoPayload).digest("hex");
  for(let i=0;i<2;i++) await request("/api/payments/nowpayments/webhook",{method:"POST",body:cryptoPayload,headers:{"content-type":"application/json","x-nowpayments-sig":cryptoSignature}});
  assert.equal((await read(admin.from("crypto_payments").select("status").eq("id",crypto.id).single())).status,"finished");
  assert.equal((await read(admin.from("credit_accounts").select("balance").eq("user_id",owner.id).single())).balance,78);
  console.log("PASS signed NOWPayments callback and single credit after duplicate delivery");

  const route="/api/reports/"+order.id+"/advance";
  await request(route,{method:"POST",user:other,status:404});
  await request(route,{method:"POST",status:401});
  let progress;
  let reviewed = 0;
  for(let attempt=0;attempt<6;attempt++) {
    progress=JSON.parse((await request(route,{method:"POST",user:owner})).value);
    assert.ok(progress.reviewed >= reviewed && progress.reviewed - reviewed <= 6, "Worker report batch exceeded its request budget");
    reviewed = progress.reviewed;
    if(progress.state!=="running") break;
  }
  assert.equal(progress.state,"done",JSON.stringify({state:progress.state,total:progress.total,modelRequests}));
  assert.equal(progress.reviewed,progress.total);
  assert.ok(progress.total>0 && modelRequests===progress.total + Number(retryOnce || redirectOnce) && progress.result);
  assert.equal(redirectRequests, 0, "Model requests must not follow redirects");
  assert.equal((await read(admin.from("orders").select("status").eq("id",order.id).single())).status,"completed");
  console.log("PASS scan with OpenAI fixture, "+text.length+" characters, "+progress.total+" pieces, "+modelRequests+" model calls; account isolation verified"+(retryOnce?" and a 429 recovered":""));

  if (redirectOnce) console.log("PASS refused the provider redirect without forwarding the request");

  const history=(await request("/orders",{user:owner})).value;
  assert.match(history,new RegExp("synthetic long report "+marker));
  const report=(await request("/orders/"+order.id,{user:owner})).value;
  assert.match(report,/Print \/ Save PDF/i);
  assert.match(report,/ordinary paper notebook/i);
  console.log("PASS order history and completed report with PDF control");

  const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const source = "Synthetic private text for expiry";
  const completedOrder = {
    user_id: owner.id,
    service_type: "combined_screening",
    status: "completed",
    source_text: source,
    price: 1500,
    currency: "hkd",
    integrity_confirmed: true,
  };
  // Exceed a single batch while protecting a recent order in the same run.
  const aged = await read(admin.from("orders").insert(Array.from({ length: 175 }, (_, index) => ({
    ...completedOrder,
    title: "Cloudflare retention fixture " + marker + " " + index,
    completed_at: daysAgo(16),
  }))).select("id"));
  const recent = await read(admin.from("orders").insert({
    ...completedOrder,
    title: "Cloudflare retention control " + marker,
    completed_at: daysAgo(2),
  }).select("id").single());
  await request("/__scheduled?cron=0%2019%20%2A%20%2A%20%2A");
  const maintenance = await read(admin.rpc("retention_job_health"));
  assert.equal(maintenance.lastTrigger?.cron, "0 19 * * *");
  assert.equal(maintenance.lastAttempt?.event, "retention_run");
  assert.ok(maintenance.lastSuccess);
  const retained = await read(admin.from("orders").select("source_text,source_deleted_at").in("id", aged.map((row) => row.id)));
  assert.equal(retained.length, 175);
  assert.ok(retained.every((row) => row.source_text === source && row.source_deleted_at === null));
  const preserved = await read(admin.from("orders").select("source_text,source_deleted_at").eq("id", recent.id).single());
  assert.equal(preserved.source_text, source);
  assert.equal(preserved.source_deleted_at, null);
  console.log("PASS Cloudflare Cron Trigger kept 175 older original manuscripts and the recent control");
} finally {
  model.close();
  await once(model,"close");
}




