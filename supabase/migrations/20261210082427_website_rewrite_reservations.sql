-- A reservation is an actual ledger debit, returned exactly once by its owner token.
alter table public.auto_reports add column rewrite_attempt uuid, add column rewrite_reserved integer not null default 0 check (rewrite_reserved >= 0);
create index auto_reports_rewrite_holds on public.auto_reports(rewrite_lease) where rewrite_attempt is not null;

create function public.release_report_rewrite(p_order uuid,p_attempt uuid) returns boolean
language plpgsql set search_path='' as $$
declare a public.auto_reports%rowtype; owner_id uuid;
begin
  select * into a from public.auto_reports where order_id=p_order for update;
  if p_attempt is null or a.rewrite_attempt is distinct from p_attempt then return false; end if;
  if a.rewrite_reserved>0 then
    select user_id into strict owner_id from public.orders where id=p_order;
    perform public.credit_add(owner_id,a.rewrite_reserved,'refund',p_order,null,'Refund: Writing Refinement reservation '||p_attempt);
  end if;
  update public.auto_reports set rewrite_attempt=null,rewrite_reserved=0,rewrite_lease=null where order_id=p_order;
  return true;
end $$;

create function public.begin_report_rewrite(p_order uuid,p_actor uuid,p_credits integer,p_attempt uuid) returns jsonb
language plpgsql set search_path='' as $$
declare a public.auto_reports%rowtype; o public.orders%rowtype; is_admin boolean; available integer;
begin
  select * into o from public.orders where id=p_order for update;
  select role='admin' into is_admin from public.profiles where id=p_actor;
  if p_actor is null or p_attempt is null or p_credits is null or p_credits<0 or o.status is distinct from 'completed' or o.report_expired_at is not null or o.completed_at<=now()-interval '90 days'
     or (o.user_id is distinct from p_actor and is_admin is not true) then return jsonb_build_object('state','no_report'); end if;
  select * into a from public.auto_reports where order_id=p_order for update;
  if a.status is distinct from 'done' or a.result is null then return jsonb_build_object('state','no_report'); end if;
  if a.rewrite is not null then return jsonb_build_object('state','saved','rewrite',a.rewrite); end if;
  if a.rewrite_lease>now() then return jsonb_build_object('state','busy'); end if;
  perform public.release_report_rewrite(p_order,a.rewrite_attempt);
  if is_admin then p_credits:=0; end if;
  if p_credits>0 then
    if public.credit_spend(o.user_id,p_credits,p_order,'Writing Refinement reservation '||p_attempt) is null then
      select balance into available from public.credit_accounts where user_id=o.user_id;
      return jsonb_build_object('state','insufficient','balance',coalesce(available,0));
    end if;
  end if;
  update public.auto_reports set rewrite_attempt=p_attempt,rewrite_reserved=p_credits,rewrite_lease=now()+interval '150 seconds' where order_id=p_order;
  return jsonb_build_object('state','reserved');
end $$;

create function public.finish_report_rewrite(p_order uuid,p_attempt uuid,p_rewrite jsonb,p_actor uuid) returns jsonb
language plpgsql set search_path='' as $$
declare a public.auto_reports%rowtype; saved jsonb; suggestions integer;
begin
  select * into a from public.auto_reports where order_id=p_order for update;
  if a.rewrite is not null then return a.rewrite; end if;
  if p_attempt is null or a.rewrite_attempt is distinct from p_attempt then return null; end if;
  select count(*) into suggestions from jsonb_array_elements(p_rewrite->'items') i where length(i->>'rewrite')>0;
  if a.rewrite_lease<=now() or suggestions=0 or p_rewrite is null then
    perform public.release_report_rewrite(p_order,p_attempt); return null;
  end if;
  saved:=p_rewrite||jsonb_build_object('credits',a.rewrite_reserved);
  update public.auto_reports set rewrite=saved,rewrite_attempt=null,rewrite_reserved=0,rewrite_lease=null where order_id=p_order;
  insert into public.audit_events(event,order_id,actor_id,detail) values('report_rewrite_made',p_order,p_actor,
    jsonb_build_object('flagged',jsonb_array_length(saved->'items'),'suggested',suggestions,'credits',a.rewrite_reserved));
  return saved;
end $$;

create function public.reap_report_rewrite_holds() returns integer language plpgsql set search_path='' as $$
declare a record; n integer:=0;
begin
  for a in select order_id,rewrite_attempt from public.auto_reports where rewrite_attempt is not null and rewrite_lease<=now() order by rewrite_lease limit 200 for update skip locked loop
    if public.release_report_rewrite(a.order_id,a.rewrite_attempt) then n:=n+1; end if;
  end loop;
  return n;
end $$;
revoke all on function public.release_report_rewrite(uuid,uuid) from public, anon, authenticated;
grant execute on function public.release_report_rewrite(uuid,uuid) to service_role;
revoke all on function public.begin_report_rewrite(uuid,uuid,integer,uuid) from public, anon, authenticated;
grant execute on function public.begin_report_rewrite(uuid,uuid,integer,uuid) to service_role;
revoke all on function public.finish_report_rewrite(uuid,uuid,jsonb,uuid) from public, anon, authenticated;
grant execute on function public.finish_report_rewrite(uuid,uuid,jsonb,uuid) to service_role;
revoke all on function public.reap_report_rewrite_holds() from public, anon, authenticated;
grant execute on function public.reap_report_rewrite_holds() to service_role;
