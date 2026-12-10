-- Prices on a confirmed quote must fit the ledger (US$10,000 with the 30% bonus).
alter table public.credit_topups drop constraint credit_topups_amount_check;
alter table public.credit_topups add constraint credit_topups_amount_check check(amount between 1 and 104000);
create table payment_private.bep20_quotes(
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id),
  usd integer not null check(usd between 1 and 10000), credits integer not null check(credits between 1 and 104000),
  created_at timestamptz not null default now(),topup_id uuid references public.credit_topups(id)
);
create unique index bep20_open_quote_amount on payment_private.bep20_quotes(user_id,usd) where topup_id is null;

create function public.prepare_bep20_quote(p_user uuid,p_usd integer,p_credits integer) returns uuid language plpgsql security definer set search_path='' as $$
declare quote_id uuid; n integer;
begin
  perform id from public.profiles where id=p_user for no key update;
  if not found then raise exception 'Unknown user'; end if;
  select id into quote_id from payment_private.bep20_quotes where user_id=p_user and usd=p_usd and credits=p_credits and topup_id is null;
  if found then return quote_id; end if;
  select (select count(*) from public.credit_topups where user_id=p_user and status='pending')+
    (select count(*) from payment_private.bep20_quotes where user_id=p_user and topup_id is null and created_at>now()-interval '2 hours') into n;
  if n>=5 then return null; end if;
  insert into payment_private.bep20_quotes(user_id,usd,credits) values(p_user,p_usd,p_credits) returning id into quote_id;
  return quote_id;
end $$;
create function public.submit_bep20_topup(p_user uuid,p_quote uuid,p_hash text) returns uuid language plpgsql security definer set search_path='' as $$
declare q payment_private.bep20_quotes%rowtype; tid uuid;
begin
  select * into strict q from payment_private.bep20_quotes where id=p_quote and user_id=p_user for update;
  if q.topup_id is not null then
    select id into tid from public.credit_topups where id=q.topup_id and payer_reference=lower(btrim(p_hash));
    if tid is null then raise exception 'Quote already used'; end if;
    return tid;
  end if;
  insert into public.credit_topups(user_id,usd,amount,method,status,payer_reference)
    values(p_user,q.usd,q.credits,'usdt_bep20','pending',p_hash) returning id into tid;
  update payment_private.bep20_quotes set topup_id=tid where id=q.id;
  insert into public.audit_events(event,actor_id,detail) values('topup_claim_submitted',p_user,jsonb_build_object('topup',tid,'method','usdt_bep20','usd',q.usd));
  return tid;
end $$;

-- Preserve legacy collisions. Only the existing owners may change an active receipt until reconciled.
create table payment_private.alipay_receipts(ref text primary key,owners text[] not null);
insert into payment_private.alipay_receipts(ref,owners)
select ref,array_agg(owner_id) from (
  select lower(btrim(payer_reference)) ref,'payment_claims/'||id as owner_id from public.payment_claims where method='alipay' and status in ('pending','confirmed')
  union all select lower(btrim(payer_reference)),'credit_topups/'||id from public.credit_topups where method='alipay' and status in ('pending','confirmed')
) x where ref is not null and ref<>'' group by ref;

create function payment_private.register_alipay_receipt() returns trigger language plpgsql security definer set search_path='' as $$
declare old_key text; new_key text; row_key text;
begin
  if tg_op<>'INSERT' and old.method='alipay' and old.status in ('pending','confirmed') then old_key:=nullif(lower(btrim(old.payer_reference)),''); end if;
  if tg_op<>'DELETE' and new.method='alipay' and new.status in ('pending','confirmed') then
    new_key:=nullif(lower(btrim(new.payer_reference)),'');
    if new_key is null and (tg_op='INSERT' or old_key is not null) then raise exception 'Alipay reference required'; end if;
  end if;
  if tg_op='DELETE' then row_key:=tg_table_name||'/'||old.id; else row_key:=tg_table_name||'/'||new.id; end if;
  if tg_op='UPDATE' and new_key is not null and new.status='confirmed' and old.status='pending'
     and exists(select from payment_private.alipay_receipts where ref=new_key and cardinality(owners)>1) then raise exception 'Resolve duplicate legacy receipt before confirmation'; end if;
  if old_key is distinct from new_key then
    if old_key is not null then
      update payment_private.alipay_receipts set owners=array_remove(owners,row_key) where ref=old_key;
      delete from payment_private.alipay_receipts where ref=old_key and cardinality(owners)=0;
    end if;
    if new_key is not null then
      insert into payment_private.alipay_receipts as r(ref,owners) values(new_key,array[row_key])
        on conflict(ref) do update set owners=r.owners where row_key=any(r.owners);
      if not found then raise exception 'Alipay reference already reserved' using errcode='23505'; end if;
    end if;
  end if;
  return null;
end $$;
create trigger register_alipay_order after insert or update of method,payer_reference,status or delete on public.payment_claims
for each row execute function payment_private.register_alipay_receipt();
create trigger register_alipay_topup after insert or update of method,payer_reference,status or delete on public.credit_topups
for each row execute function payment_private.register_alipay_receipt();

create table payment_private.failed_report_settlements(order_id uuid primary key references public.orders(id));
insert into payment_private.failed_report_settlements(order_id)
  select distinct e.order_id from public.audit_events e join public.orders o on o.id=e.order_id where e.event='report_failed' and o.status='cancelled';
create function payment_private.held(p_order uuid) returns integer language sql stable set search_path='' as $$
  select greatest(0,coalesce(sum(-delta),0))::int from public.credit_transactions where order_id=p_order and
    ((kind='spend' and position('credits used first' in note)>0) or (kind='refund' and note like 'Returned:%'))
$$;
-- Every caller holds the order lock. Earlier genuine refunds count toward the required total.
create function payment_private.settle_order_credit(p_order uuid,p_failed boolean) returns integer language plpgsql set search_path='' as $$
declare o public.orders%rowtype; held integer; paid_credits integer; cash integer; already integer; due integer; n_payments integer; n_debits integer;
  ref text:='Refund: report '||upper(left(p_order::text,8))||' could not be completed';
begin
  select * into strict o from public.orders where id=p_order for update;
  held:=payment_private.held(p_order);
  if not p_failed then
    if held>0 then perform public.credit_add(o.user_id,held,'refund',p_order,null,'Returned: order '||upper(left(p_order::text,8))||' payment not confirmed'); end if;
    return held;
  end if;
  select count(*) into n_payments from public.payments where order_id=p_order and status='succeeded' and provider in ('credits','alipay','payme','bank_transfer','paypal','usdt_bep20','usdt','usdc','bitcoin');
  select coalesce(sum(-t.delta),0),count(*) into paid_credits,n_debits from public.payments p join public.credit_transactions t on t.id::text=p.provider_payment_id
    where p.order_id=p_order and p.status='succeeded' and p.provider='credits' and t.kind='spend' and t.order_id=p_order and t.user_id=o.user_id;
  if n_payments>1 or (n_debits=0 and exists(select from public.payments where order_id=p_order and provider='credits' and status='succeeded')) then
    insert into public.audit_events(event,order_id) select 'refund_reconciliation_required',p_order
      where not exists(select from public.audit_events where order_id=p_order and event='refund_reconciliation_required');
    return 0;
  end if;
  select coalesce(sum(round(c.amount/100.0)),0) into cash from public.payment_claims c join public.payments p on p.order_id=c.order_id
    and p.provider=c.method and p.provider_payment_id=c.id::text and p.status='succeeded'
    where c.order_id=p_order and c.user_id=o.user_id and c.status='confirmed';
  select coalesce(sum(delta),0) into already from public.credit_transactions where order_id=p_order and user_id=o.user_id and kind='refund'
    and note in (ref,ref||' (Alipay part)');
  due:=greatest(held+paid_credits+cash-already,0);
  if due>0 then perform public.credit_add(o.user_id,due,'refund',p_order,null,ref); end if;
  return due;
end $$;

create function public.fail_report_and_settle(p_order uuid,p_reason text,p_lease timestamptz) returns jsonb language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; a public.auto_reports%rowtype; amount integer; free_back boolean;
begin
  select * into strict o from public.orders where id=p_order for update;
  select * into a from public.auto_reports where order_id=o.id for update;
  if o.status='cancelled' and exists(select from payment_private.failed_report_settlements where order_id=o.id) then
    amount:=payment_private.settle_order_credit(o.id,true); return jsonb_build_object('state','failed','added',amount);
  end if;
  if o.status='completed' or a.status='done' then return jsonb_build_object('state','done'); end if;
  if o.status not in ('paid','queued','screening') or a.order_id is null or
     (p_lease is not null and a.lease_until is distinct from p_lease) or (p_lease is null and a.lease_until>now()) then return jsonb_build_object('state','stale'); end if;
  insert into payment_private.failed_report_settlements values(o.id) on conflict do nothing;
  update public.auto_reports set status='failed',error=left(p_reason,300),lease_until=null,updated_at=now() where order_id=o.id;
  update public.orders set status='cancelled',cancelled_at=now(),updated_at=now() where id=o.id;
  amount:=payment_private.settle_order_credit(o.id,true); free_back:=public.refund_free_report(o.id);
  insert into public.audit_events(event,order_id,detail) values('report_failed',o.id,jsonb_build_object('reason',left(p_reason,300),'refunded',amount>0 or free_back,'credits',amount));
  return jsonb_build_object('state','failed','added',amount);
end $$;
revoke all on function public.prepare_bep20_quote(uuid,integer,integer) from public, anon, authenticated;
grant execute on function public.prepare_bep20_quote(uuid,integer,integer) to service_role;
revoke all on function public.submit_bep20_topup(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.submit_bep20_topup(uuid,uuid,text) to service_role;
revoke all on function public.fail_report_and_settle(uuid,text,timestamptz) from public, anon, authenticated;
grant execute on function public.fail_report_and_settle(uuid,text,timestamptz) to service_role;

-- Shared paid-order transition for credit purchases and verified manual claims.
create function payment_private.start_order(o public.orders,p_provider text,p_ref text,p_actor uuid,p_size int,p_pieces int)
returns void language plpgsql set search_path='' as $$
declare next_state public.order_status;
begin
  if o.status<>'awaiting_payment' or (o.service_type='refinement' and p_provider<>'stripe') then raise exception 'Order changed'; end if;
  if o.service_type='refinement' then next_state:='queued';
  elsif coalesce(o.source_text,'')<>'' then
    if coalesce(p_size,0)<=0 or coalesce(p_pieces,0)<=0 then raise exception 'Report job incomplete'; end if;
    insert into public.auto_reports(order_id,piece_size,total_pieces) values(o.id,p_size,p_pieces);
    next_state:='screening';
  else
    if not exists(select from public.order_files where order_id=o.id and verified) then raise exception 'Upload incomplete'; end if;
    next_state:='queued';
  end if;
  insert into public.payments as p(order_id,provider,provider_payment_id,amount,currency,status) values(o.id,p_provider,p_ref,o.price,o.currency,'succeeded')
    on conflict(provider,provider_payment_id) do update set updated_at=now()
      where p.order_id=o.id and p.amount=o.price and p.currency=o.currency and p.status='succeeded';
  if not found then raise exception 'Payment already used'; end if;
  update public.orders set status=next_state,paid_at=now(),updated_at=now() where id=o.id;
  insert into public.audit_events(event,actor_id,order_id,detail) values
    ('order_paid',p_actor,o.id,jsonb_build_object('provider',p_provider)),('order_queued',p_actor,o.id,'{}');
end $$;
create function public.buy_order_with_credits(p_user uuid,p_order uuid,p_price integer,p_size integer,p_pieces integer)
returns text language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; tx uuid;
begin
  select * into o from public.orders where id=p_order and user_id=p_user for update;
  if o.status is distinct from 'awaiting_payment' or o.price<>p_price or o.price<=0 or retention_private.payment_recorded(o.id) then return 'changed'; end if;
  tx:=public.credit_spend(p_user,round(o.price/100.0)::int,o.id,'Order '||upper(left(o.id::text,8)));
  if tx is null then return 'insufficient'; end if;
  perform payment_private.start_order(o,'credits',tx::text,p_user,p_size,p_pieces);
  return 'paid';
end $$;
create function public.submit_alipay_order(p_user uuid,p_order uuid,p_price int,p_use int,p_ref text,p_size int,p_pieces int)
returns jsonb language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; claim uuid; balance_now int;
begin
  select * into strict o from public.orders where id=p_order and user_id=p_user for update;
  perform id from public.profiles where id=p_user for no key update;
  if o.status<>'awaiting_payment' or o.price<>p_price or p_use is null or p_use<0 or retention_private.payment_recorded(o.id) then return jsonb_build_object('state','changed'); end if;
  if exists(select from public.audit_events where event='payment_claim_fake' and detail->>'customer'=p_user::text) then return jsonb_build_object('state','blocked'); end if;
  insert into public.credit_accounts(user_id,balance) values(p_user,0) on conflict do nothing;
  select balance into balance_now from public.credit_accounts where user_id=p_user for update;
  if balance_now<>p_use or balance_now*100::bigint>=o.price then return jsonb_build_object('state','changed'); end if;
  insert into public.payment_claims(order_id,user_id,method,payer_reference,amount) values(o.id,p_user,'alipay',btrim(p_ref),o.price-p_use*100) returning id into claim;
  if p_use>0 then
    if public.credit_spend(p_user,p_use,o.id,'Order '||upper(left(o.id::text,8))||': credits used first, rest by Alipay') is null then raise exception 'Balance changed'; end if;
  end if;
  perform payment_private.start_order(o,'alipay',claim::text,p_user,p_size,p_pieces);
  insert into public.audit_events(event,actor_id,order_id,detail) values('payment_claim_submitted',p_user,o.id,jsonb_build_object('claim',claim,'method','alipay','creditsUsed',p_use,'started',true));
  return jsonb_build_object('state','started','id',claim);
end $$;

create function public.submit_alipay_topup(p_user uuid,p_usd int,p_credits int,p_ref text) returns jsonb language plpgsql security definer set search_path='' as $$
declare tid uuid; immediate boolean;
begin
  perform id from public.profiles where id=p_user for no key update;
  if not found then raise exception 'Unknown user'; end if;
  if (select count(*) from public.credit_topups where user_id=p_user and status='pending')>=5 then raise exception 'Too many pending top-ups'; end if;
  insert into public.credit_topups(user_id,usd,amount,method,status,payer_reference) values(p_user,p_usd,p_credits,'alipay','pending',btrim(p_ref)) returning id into tid;
  immediate:=not exists(select from public.audit_events where event='payment_claim_fake' and detail->>'customer'=p_user::text);
  if immediate then
    if coalesce(public.credit_confirm_topup(tid,null,null),-1)<0 then raise exception 'Could not credit payment'; end if;
  end if;
  insert into public.audit_events(event,actor_id,detail) values(case when immediate then 'topup_credited_before_check' else 'topup_claim_submitted' end,p_user,jsonb_build_object('topup',tid,'method','alipay','usd',p_usd,'credits',p_credits));
  return jsonb_build_object('id',tid,'credited',immediate);
end $$;

create function payment_private.review_claim(p_claim uuid,p_admin uuid,p_accept boolean,p_note text,p_amount int,p_size int,p_pieces int,p_chain boolean)
returns integer language plpgsql set search_path='' as $$
declare c public.payment_claims%rowtype; o public.orders%rowtype; oid uuid; started boolean; amount integer:=0;
begin
  if p_accept is null or not exists(select from public.profiles where id=p_admin and role='admin') then raise exception 'Admin required'; end if;
  select order_id into oid from public.payment_claims where id=p_claim;
  if not found then return -1; end if;
  select * into strict o from public.orders where id=oid for update;
  select * into c from public.payment_claims where id=p_claim and order_id=o.id and user_id=o.user_id for update;
  if not found or c.status<>'pending' then return -1; end if;
  if p_chain<>(c.method='usdt_bep20') or p_amount is distinct from c.amount then raise exception 'Claim changed'; end if;
  started:=o.status<>'awaiting_payment' and exists(select from public.payments where order_id=o.id and provider=c.method and provider_payment_id=c.id::text and status='succeeded');
  if started and p_chain then raise exception 'Review closed chain payment'; end if;
  if started then perform id from public.profiles where id=c.user_id for no key update; end if;
  if p_accept and not started then
    if c.amount+payment_private.held(o.id)*100::bigint<>o.price then raise exception 'Split changed'; end if;
    perform payment_private.start_order(o,c.method,c.id::text,p_admin,p_size,p_pieces);
  elsif not p_accept and not started then
    -- Failure may already have returned the original held credits, using a historical refund note.
    if not exists(select from payment_private.failed_report_settlements where order_id=o.id) then amount:=payment_private.settle_order_credit(o.id,false); end if;
  elsif not p_accept then
    update public.payments set status='voided',updated_at=now() where order_id=o.id and provider=c.method and provider_payment_id=c.id::text and status='succeeded';
  end if;
  update public.payment_claims set status=case when p_accept then 'confirmed' else 'rejected' end,reviewed_by=p_admin,reviewed_at=now(),admin_note=left(p_note,500) where id=c.id;
  if exists(select from payment_private.failed_report_settlements where order_id=o.id) then amount:=payment_private.settle_order_credit(o.id,true); end if;
  insert into public.audit_events(event,actor_id,order_id,detail) values(case when p_accept then 'payment_claim_confirmed' when started then 'payment_claim_fake' else 'payment_claim_rejected' end,
    p_admin,o.id,jsonb_build_object('claim',c.id,'method',c.method,'customer',c.user_id,'checkedAfterStart',started,'creditsReturned',amount));
  return case when started then -2 else amount end;
end $$;
create or replace function public.review_bep20_order_claim(p_claim uuid,p_admin uuid,p_accept boolean,p_note text,p_amount integer,p_piece_size integer,p_pieces integer)
returns integer language sql security definer set search_path='' as $$ select payment_private.review_claim($1,$2,$3,$4,$5,$6,$7,true) $$;
create function public.review_manual_order_claim(p_claim uuid,p_admin uuid,p_accept boolean,p_note text,p_amount integer,p_piece_size integer,p_pieces integer)
returns integer language sql security definer set search_path='' as $$ select payment_private.review_claim($1,$2,$3,$4,$5,$6,$7,false) $$;

create function public.cancel_order_and_release(p_order uuid,p_admin uuid,p_expected public.order_status) returns boolean
language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; c public.payment_claims%rowtype; returned int:=0;
begin
  if not exists(select from public.profiles where id=p_admin and role='admin') then raise exception 'Admin required'; end if;
  select * into o from public.orders where id=p_order for update;
  if o.status is distinct from p_expected or o.status in ('completed','cancelled') then return false; end if;
  for c in select * from public.payment_claims where order_id=o.id and status='pending' for update loop
    if exists(select from public.payments where order_id=o.id and provider=c.method and provider_payment_id=c.id::text and status='succeeded') then
      insert into public.audit_events(event,actor_id,order_id,detail) values('manual_payment_review_required',p_admin,o.id,jsonb_build_object('claim',c.id));
    else
      returned:=payment_private.settle_order_credit(o.id,false);
      update public.payment_claims set status='rejected',reviewed_by=p_admin,reviewed_at=now(),admin_note='Order cancelled.' where id=c.id;
      insert into public.audit_events(event,actor_id,order_id,detail) values('payment_claim_rejected',p_admin,o.id,jsonb_build_object('claim',c.id,'creditsReturned',returned));
    end if;
  end loop;
  update public.orders set status='cancelled',cancelled_at=now(),updated_at=now() where id=o.id;
  insert into public.audit_events(event,actor_id,order_id,detail) values('status_changed',p_admin,o.id,jsonb_build_object('from',o.status,'to','cancelled'));
  return true;
end $$;
revoke all on function public.buy_order_with_credits(uuid,uuid,integer,integer,integer) from public, anon, authenticated;
grant execute on function public.buy_order_with_credits(uuid,uuid,integer,integer,integer) to service_role;
revoke all on function public.submit_alipay_order(uuid,uuid,integer,integer,text,integer,integer) from public, anon, authenticated;
grant execute on function public.submit_alipay_order(uuid,uuid,integer,integer,text,integer,integer) to service_role;
revoke all on function public.submit_alipay_topup(uuid,integer,integer,text) from public, anon, authenticated;
grant execute on function public.submit_alipay_topup(uuid,integer,integer,text) to service_role;
revoke all on function public.review_manual_order_claim(uuid,uuid,boolean,text,integer,integer,integer) from public, anon, authenticated;
grant execute on function public.review_manual_order_claim(uuid,uuid,boolean,text,integer,integer,integer) to service_role;
revoke all on function public.cancel_order_and_release(uuid,uuid,public.order_status) from public, anon, authenticated;
grant execute on function public.cancel_order_and_release(uuid,uuid,public.order_status) to service_role;

alter table public.credit_topups add column recovery_remaining integer check(recovery_remaining between 0 and amount);
create index topup_pending_recovery on public.credit_topups(id) where recovery_remaining>0;
create table payment_private.topup_recovery_requests(id uuid primary key,topup_id uuid not null references public.credit_topups(id),taken integer not null,remaining integer not null);

create function public.recover_unreceived_topup(p_topup uuid,p_admin uuid,p_request uuid,p_note text,p_retry boolean) returns jsonb
language plpgsql security definer set search_path='' as $$
declare t public.credit_topups%rowtype; outstanding int; available int; taken int; after_balance int; prior payment_private.topup_recovery_requests%rowtype;
begin
  if p_request is null or not exists(select from public.profiles where id=p_admin and role='admin') then raise exception 'Admin required'; end if;
  -- Same lock order as immediate-credit top-ups.
  perform id from public.profiles where id=(select user_id from public.credit_topups where id=p_topup) for no key update;
  select * into strict t from public.credit_topups where id=p_topup for update;
  select * into prior from payment_private.topup_recovery_requests where id=p_request and topup_id=t.id;
  if found then return jsonb_build_object('changed',false,'taken',prior.taken,'remaining',prior.remaining); end if;
  if p_retry then
    if t.status<>'rejected' or coalesce(t.recovery_remaining,0)=0 then return null; end if;
    outstanding:=t.recovery_remaining;
  else
    if t.status<>'confirmed' or t.reviewed_by is not null or t.method not in ('paypal','alipay','payme','bank_transfer') or
       not exists(select from public.credit_transactions where user_id=t.user_id and topup_id=t.id and kind='topup' and delta=t.amount) then return null; end if;
    outstanding:=t.amount;
  end if;
  select balance into available from public.credit_accounts where user_id=t.user_id for update;
  taken:=least(coalesce(available,0),outstanding);
  if taken>0 then
    update public.credit_accounts set balance=balance-taken,updated_at=now() where user_id=t.user_id returning balance into strict after_balance;
    insert into public.credit_transactions(user_id,delta,balance_after,kind,topup_id,note) values(t.user_id,-taken,after_balance,'adjustment',t.id,'Top-up '||upper(left(t.id::text,8))||' payment not found');
  end if;
  update public.credit_topups set status='rejected',recovery_remaining=outstanding-taken,reviewed_by=p_admin,admin_note=coalesce(nullif(left(p_note,500),''),admin_note,'Payment not found') where id=t.id;
  insert into payment_private.topup_recovery_requests values(p_request,t.id,taken,outstanding-taken);
  insert into public.audit_events(event,actor_id,detail) values(case when p_retry then 'topup_recovery_retried' else 'payment_claim_fake' end,p_admin,
    jsonb_build_object('customer',t.user_id,'topup',t.id,'credits',t.amount,'takenBack',taken,'remaining',outstanding-taken,'method',t.method));
  return jsonb_build_object('changed',true,'taken',taken,'remaining',outstanding-taken);
end $$;
revoke all on function public.recover_unreceived_topup(uuid,uuid,uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.recover_unreceived_topup(uuid,uuid,uuid,text,boolean) to service_role;
revoke all on schema payment_private from public,anon,authenticated;
revoke all on all functions in schema payment_private from public,anon,authenticated;

-- Hosted checkout callbacks, owner tests and daily reports share the same order lock as expiry.
create function public.record_external_order_payment(p_order uuid,p_provider text,p_ref text,p_amount integer,p_currency text,p_size integer,p_pieces integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; prior public.payments%rowtype;
begin
  select * into o from public.orders where id=p_order for update;
  if not found then return jsonb_build_object('state','missing'); end if;
  if p_provider not in ('stripe','admin_free','free_daily','dev') or o.price is distinct from p_amount or o.currency is distinct from lower(p_currency) then return jsonb_build_object('state','mismatch'); end if;
  select * into prior from public.payments where provider=p_provider and provider_payment_id=p_ref;
  if prior.id is not null and (prior.order_id<>o.id or prior.status<>'succeeded') then raise exception 'Payment reference changed'; end if;
  if o.status<>'awaiting_payment' then
    if prior.id is not null then return jsonb_build_object('state','duplicate'); end if;
    if p_provider='stripe' then
      insert into public.payments(order_id,provider,provider_payment_id,amount,currency,status) values(o.id,p_provider,p_ref,p_amount,o.currency,'succeeded');
      insert into public.audit_events(event,order_id,detail) values('payment_after_close',o.id,jsonb_build_object('provider',p_provider,'status',o.status));
    end if;
    return jsonb_build_object('state','closed','status',o.status);
  end if;
  perform payment_private.start_order(o,p_provider,p_ref,o.user_id,p_size,p_pieces);
  return jsonb_build_object('state','paid');
end $$;
revoke all on function public.record_external_order_payment(uuid,text,text,integer,text,integer,integer) from public, anon, authenticated;
grant execute on function public.record_external_order_payment(uuid,text,text,integer,text,integer,integer) to service_role;
