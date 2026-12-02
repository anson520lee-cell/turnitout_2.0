-- Direct BEP20 transfers have one recipient and exact USD prices. Reserve each
-- TXID once across both sale types, even when two requests commit concurrently.
set local lock_timeout = '3s';

alter table public.payment_claims drop constraint payment_claims_method_check;
alter table public.payment_claims add constraint payment_claims_method_check
  check (method in ('alipay','payme','paypal','bank_transfer','usdt','usdc','bitcoin','usdt_bep20'));

create schema if not exists payment_private;
create table payment_private.bep20_references (
  tx_hash text primary key check (tx_hash ~ '^0x[0-9a-f]{64}$'),
  claim_table text not null,
  claim_id uuid not null
);
alter table payment_private.bep20_references enable row level security;
revoke all on payment_private.bep20_references from public, anon, authenticated;

create function payment_private.reserve_bep20_reference() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.method = 'usdt_bep20' then
    if (new.method, new.payer_reference, new.id) is distinct from (old.method, old.payer_reference, old.id) then
      raise exception 'A recorded BEP20 reference cannot be edited';
    end if;
  end if;
  if new.method <> 'usdt_bep20' then return new; end if;
  new.payer_reference := lower(trim(new.payer_reference));
  if new.payer_reference is null or new.payer_reference !~ '^0x[0-9a-f]{64}$' then
    raise exception 'Invalid BEP20 transaction hash' using errcode = '23514';
  end if;
  if new.status in ('pending','confirmed') then
    insert into payment_private.bep20_references as r (tx_hash,claim_table,claim_id)
    values (new.payer_reference, tg_table_name, new.id)
    on conflict (tx_hash) do update set claim_id = excluded.claim_id
      where r.claim_table = excluded.claim_table and r.claim_id = excluded.claim_id;
    if not found then
      raise exception 'BEP20 reference already in use' using errcode = '23505';
    end if;
  elsif new.status in ('rejected','cancelled') then
    delete from payment_private.bep20_references
    where tx_hash = new.payer_reference and claim_table = tg_table_name and claim_id = new.id;
  end if;
  return new;
end;
$$;
revoke all on function payment_private.reserve_bep20_reference() from public, anon, authenticated;
create trigger bep20_order_reference before insert or update of method,payer_reference,status on public.payment_claims
  for each row execute function payment_private.reserve_bep20_reference();
create trigger bep20_topup_reference before insert or update of method,payer_reference,status on public.credit_topups
  for each row execute function payment_private.reserve_bep20_reference();

-- Reserve the hash and hold the quoted share of account credits in one transaction.
create function public.submit_bep20_order_claim(p_user uuid, p_order uuid, p_price integer, p_use integer, p_hash text, p_note text)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare target public.orders%rowtype; balance_now integer; claim uuid;
begin
  select * into target from public.orders where id = p_order and user_id = p_user for update;
  if not found or target.status <> 'awaiting_payment' or target.price <> p_price or target.price <= 0 then
    raise exception 'Order or price changed';
  end if;
  select balance into balance_now from public.credit_accounts where user_id = p_user for update;
  balance_now := greatest(coalesce(balance_now, 0),0);
  if p_use is null or p_use <> (case when balance_now * 100::bigint < p_price then balance_now else 0 end) then
    raise exception 'Credit balance changed';
  end if;
  insert into public.payment_claims (order_id,user_id,method,payer_reference,amount)
  values (p_order,p_user,'usdt_bep20',p_hash,p_price-p_use*100) returning id into claim;
  if p_use > 0 then
    if public.credit_spend(p_user,p_use,p_order,p_note) is null then raise exception 'Credit balance changed'; end if;
  end if;
  return claim;
end;
$$;
revoke all on function public.submit_bep20_order_claim(uuid,uuid,integer,integer,text,text) from public, anon, authenticated;
grant execute on function public.submit_bep20_order_claim(uuid,uuid,integer,integer,text,text) to service_role;

-- A verified transfer, its review and its report must commit together. A retry
-- after a dropped connection cannot leave money captured with no report job.
create function public.review_bep20_order_claim(
  p_claim uuid, p_admin uuid, p_accept boolean, p_note text, p_amount integer,
  p_piece_size integer, p_pieces integer
) returns integer language plpgsql security invoker set search_path = '' as $$
declare
  c public.payment_claims%rowtype;
  o public.orders%rowtype;
  held integer;
  next_state public.order_status;
begin
  if p_accept is null or not exists (select 1 from public.profiles where id = p_admin and role = 'admin') then
    raise exception 'Admin review required';
  end if;
  select * into c from public.payment_claims where id = p_claim and method = 'usdt_bep20' for update;
  if not found or c.status <> 'pending' then return -1; end if;
  select * into strict o from public.orders where id = c.order_id and user_id = c.user_id for update;
  if p_amount is distinct from c.amount then raise exception 'Payment amount changed'; end if;
  select greatest(0,coalesce(sum(-delta),0)) into held from public.credit_transactions
    where order_id = o.id and user_id = o.user_id
    and ((kind = 'spend' and strpos(note, 'credits used first') > 0) or (kind = 'refund' and note like 'Returned:%'));

  if p_accept then
    if o.status <> 'awaiting_payment' or o.service_type = 'refinement' or o.price <> c.amount + held * 100 then
      raise exception 'Order or price changed';
    end if;
    if coalesce(o.source_text, '') <> '' then
      if coalesce(p_piece_size,0) <= 0 or coalesce(p_pieces,0) <= 0 then raise exception 'Report job is incomplete'; end if;
      insert into public.auto_reports (order_id,piece_size,total_pieces) values (o.id,p_piece_size,p_pieces);
      next_state := 'screening';
    else
      next_state := 'queued';
    end if;
    insert into public.payments (order_id,provider,provider_payment_id,amount,currency,status)
      values (o.id,c.method,c.id::text,o.price,o.currency,'succeeded');
    update public.orders set status = next_state, paid_at = now(), updated_at = now() where id = o.id;
    update public.payment_claims set status = 'confirmed', reviewed_by = p_admin, reviewed_at = now(), admin_note = p_note where id = c.id;
    insert into public.audit_events (event,actor_id,order_id,detail) values
      ('order_paid',p_admin,o.id,jsonb_build_object('provider',c.method)),
      ('order_queued',p_admin,o.id,'{}'),
      ('payment_claim_confirmed',p_admin,o.id,jsonb_build_object('claim',c.id,'method',c.method));
    return 0;
  end if;

  if held > 0 then
    perform public.credit_add(o.user_id,held,'refund',o.id,null,'Returned: BEP20 payment not confirmed');
  end if;
  update public.payment_claims set status = 'rejected', reviewed_by = p_admin, reviewed_at = now(), admin_note = p_note where id = c.id;
  insert into public.audit_events (event,actor_id,order_id,detail) values
    ('payment_claim_rejected',p_admin,o.id,jsonb_build_object('claim',c.id,'method',c.method,'creditsReturned',held));
  return held;
end;
$$;
revoke all on function public.review_bep20_order_claim(uuid,uuid,boolean,text,integer,integer,integer) from public, anon, authenticated;
grant execute on function public.review_bep20_order_claim(uuid,uuid,boolean,text,integer,integer,integer) to service_role;
