-- Never expire a closed order's original manuscript. Avoid retroactive cleanup at activation.
create schema retention_private;
revoke all on schema retention_private from public,anon,authenticated;
create table retention_private.policy_epoch(id boolean primary key default true check(id), installed_at timestamptz not null default now());
insert into retention_private.policy_epoch default values;
alter table public.orders add column source_cleanup_requested_at timestamptz, add column report_expired_at timestamptz;
create table retention_private.object_cleanup(
  bucket text not null, object_path text not null, order_id uuid not null references public.orders(id),
  attempt uuid, next_try timestamptz not null default now(), retries integer not null default 0,
  primary key(bucket,object_path)
);
create index object_cleanup_due on retention_private.object_cleanup(next_try);

create function retention_private.payment_recorded(p_order uuid) returns boolean language sql stable set search_path='' as $$
  select exists(select from public.payment_claims where order_id=p_order and status in ('pending','confirmed'))
    or exists(select from public.payments where order_id=p_order and status='succeeded')
    or coalesce((select sum(-delta) from public.credit_transactions where order_id=p_order and
      ((kind='spend' and position('credits used first' in note)>0) or (kind='refund' and note like 'Returned:%'))),0)>0
$$;

create function public.cancel_unpaid_for_cleanup(p_order uuid,p_actor uuid) returns boolean language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; files integer;
begin
  select * into o from public.orders where id=p_order for update;
  if o.status is distinct from 'awaiting_payment' or (p_actor is not null and o.user_id<>p_actor)
     or retention_private.payment_recorded(o.id) then return false; end if;
  if p_actor is null and (o.created_at+interval '7 days'>now() or o.created_at+interval '7 days'<=(select installed_at from retention_private.policy_epoch)) then return false; end if;
  insert into retention_private.object_cleanup(bucket,object_path,order_id,next_try)
    select 'documents',storage_path,p_order,case when verified then now() else greatest(now(),created_at+interval '125 minutes') end from public.order_files where order_id=p_order on conflict do nothing;
  select count(*) into files from retention_private.object_cleanup where order_id=p_order and bucket='documents';
  update public.orders set status='cancelled',cancelled_at=now(),updated_at=now(),source_cleanup_requested_at=now(),
    source_deleted_at=case when files=0 then now() end,source_text=null where id=p_order;
  insert into public.audit_events(event,actor_id,order_id,detail) values(case when p_actor is null then 'unpaid_order_expired' else 'order_cancelled_by_user' end,p_actor,p_order,jsonb_build_object('files',files));
  return true;
end $$;

-- Claim creation and cancellation use the same order lock, including requests from the previous app revision.
create function retention_private.guard_new_claim() returns trigger language plpgsql security definer set search_path='' as $$
begin
  perform id from public.orders where id=new.order_id and user_id=new.user_id and status='awaiting_payment' for update;
  if not found then raise exception 'Order is no longer awaiting payment'; end if;
  return new;
end $$;
create trigger check_claim_order before insert on public.payment_claims for each row execute function retention_private.guard_new_claim();

create function public.claim_cleanup_objects(p_order uuid,p_limit integer) returns table(bucket text,object_path text,order_id uuid,attempt uuid)
language sql security definer set search_path='' as $$
  with candidates as (select q.bucket,q.object_path from retention_private.object_cleanup q
    where q.next_try<=now() and (p_order is null or q.order_id=p_order) order by q.next_try limit least(greatest(p_limit,1),200) for update skip locked)
  update retention_private.object_cleanup q set attempt=gen_random_uuid(),next_try=now()+interval '3 minutes',retries=q.retries+1
    from candidates c where c.bucket=q.bucket and c.object_path=q.object_path returning q.bucket,q.object_path,q.order_id,q.attempt
$$;
create function public.ack_cleanup_object(p_bucket text,p_path text,p_attempt uuid,p_removed boolean) returns void
language plpgsql security definer set search_path='' as $$
declare oid uuid; removed_order uuid;
begin
  select order_id into oid from retention_private.object_cleanup where bucket=p_bucket and object_path=p_path and attempt=p_attempt;
  if oid is null then return; end if;
  perform id from public.orders where id=oid for update;
  if not p_removed then
    update retention_private.object_cleanup set attempt=null,next_try=now()+interval '5 minutes' where bucket=p_bucket and object_path=p_path and attempt=p_attempt;
    return;
  end if;
  delete from retention_private.object_cleanup where bucket=p_bucket and object_path=p_path and attempt=p_attempt returning order_id into removed_order;
  if removed_order is null then return; end if;
  if p_bucket='documents' then
    update public.orders set source_deleted_at=now() where id=oid and source_cleanup_requested_at is not null and source_deleted_at is null
      and not exists(select from retention_private.object_cleanup where order_id=oid and bucket='documents');
  end if;
end $$;

create function retention_private.cancel_pieces() returns trigger language plpgsql security definer set search_path='' as $$
begin
  update public.auto_reports set status='failed',lease_until=null,updated_at=now() where order_id=new.id and status='running';
  delete from public.auto_report_pieces where order_id=new.id;
  return new;
end $$;
create trigger cancelled_order_pieces after update of status on public.orders for each row
when (new.status='cancelled' and old.status is distinct from new.status) execute function retention_private.cancel_pieces();

create function public.save_report_piece(p_order uuid,p_lease timestamptz,p_idx integer,p_attempts integer,p_report text,p_ok boolean,p_truncated boolean,p_ms integer)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform id from public.orders where id=p_order and status in ('paid','queued','screening') for update;
  if not found then return false; end if;
  perform order_id from public.auto_reports where order_id=p_order and status='running' and lease_until=p_lease for update;
  if not found then return false; end if;
  insert into public.auto_report_pieces(order_id,idx,attempts,report,ok,truncated,ms) values(p_order,p_idx,p_attempts,p_report,p_ok,p_truncated,p_ms)
    on conflict(order_id,idx) do update set attempts=excluded.attempts,report=excluded.report,ok=excluded.ok,truncated=excluded.truncated,ms=excluded.ms,updated_at=now();
  return true;
end $$;

create function public.finish_automatic_report(p_order uuid,p_lease timestamptz,p_result jsonb,p_reused boolean) returns boolean
language plpgsql security definer set search_path='' as $$
declare o public.orders%rowtype; a public.auto_reports%rowtype; finished timestamptz;
begin
  select * into o from public.orders where id=p_order for update;
  select * into a from public.auto_reports where order_id=p_order for update;
  if a.order_id is null or o.status not in ('paid','queued','screening','completed') then return false; end if;
  if a.status='done' and a.result is not null then finished:=a.updated_at;
  elsif a.status='running' and a.lease_until=p_lease and p_result is not null and o.status<>'completed' then
    finished:=now();
    update public.auto_reports set status='done',result=p_result,lease_until=null,updated_at=finished where order_id=p_order;
  else return false; end if;
  if o.status<>'completed' then
    update public.orders set status='completed',completed_at=coalesce(completed_at,finished),updated_at=now() where id=p_order;
    insert into public.audit_events(event,order_id,detail) values('report_completed',p_order,jsonb_build_object('pieces',a.total_pieces,'reused',p_reused));
  end if;
  delete from public.auto_report_pieces where order_id=p_order;
  return true;
end $$;
create function public.next_idle_report(p_cutoff timestamptz) returns uuid language sql stable security definer set search_path='' as $$
  select o.id from public.orders o left join public.auto_reports a on a.order_id=o.id
   where o.status in ('paid','queued','screening') and o.service_type<>'refinement' and o.source_text is not null and o.updated_at<p_cutoff
     and (a.order_id is null or a.status in ('done','failed') or (a.updated_at<p_cutoff and coalesce(a.lease_until,'-infinity')<now()))
   order by o.updated_at,o.id limit 1
$$;
revoke all on function public.cancel_unpaid_for_cleanup(uuid,uuid) from public, anon, authenticated;
grant execute on function public.cancel_unpaid_for_cleanup(uuid,uuid) to service_role;
revoke all on function public.claim_cleanup_objects(uuid,integer) from public, anon, authenticated;
grant execute on function public.claim_cleanup_objects(uuid,integer) to service_role;
revoke all on function public.ack_cleanup_object(text,text,uuid,boolean) from public, anon, authenticated;
grant execute on function public.ack_cleanup_object(text,text,uuid,boolean) to service_role;
revoke all on function public.save_report_piece(uuid,timestamptz,integer,integer,text,boolean,boolean,integer) from public, anon, authenticated;
grant execute on function public.save_report_piece(uuid,timestamptz,integer,integer,text,boolean,boolean,integer) to service_role;
revoke all on function public.finish_automatic_report(uuid,timestamptz,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.finish_automatic_report(uuid,timestamptz,jsonb,boolean) to service_role;
revoke all on function public.next_idle_report(timestamptz) from public, anon, authenticated;
grant execute on function public.next_idle_report(timestamptz) to service_role;

create function public.run_retention_batch() returns jsonb language plpgsql security definer set search_path='' as $$
declare epoch timestamptz; today_hk date:=(now() at time zone 'Asia/Hong_Kong')::date; first_day date;
  r record; unpaid integer:=0; reports integer:=0; saved integer:=0; guests integer:=0; usage_rows integer:=0; claims integer:=0;
begin
  select installed_at into strict epoch from retention_private.policy_epoch;
  first_day:=(epoch at time zone 'Asia/Hong_Kong')::date;
  for r in select o.id from public.orders o where o.status='awaiting_payment' and o.created_at+interval '7 days'>epoch
    and o.created_at<=now()-interval '7 days' and not retention_private.payment_recorded(o.id)
    order by o.created_at limit 500 for update skip locked loop
    if public.cancel_unpaid_for_cleanup(r.id,null) then unpaid:=unpaid+1; end if;
  end loop;
  for r in select o.id from public.orders o where o.status='completed' and o.report_expired_at is null
    and o.completed_at+interval '90 days'>epoch and o.completed_at<=now()-interval '90 days'
    order by o.completed_at limit 500 for update skip locked loop
    -- Release any expired rewrite reservation before deleting its parent. Active work waits for the next pass.
    if exists(select from public.auto_reports where order_id=r.id and (rewrite_attempt is not null or rewrite_lease>now())) then continue; end if;
    insert into retention_private.object_cleanup(bucket,object_path,order_id)
      select 'reports',report_storage_path,r.id from public.screening_results where order_id=r.id and report_storage_path is not null on conflict do nothing;
    delete from public.auto_report_pieces where order_id=r.id;
    delete from public.auto_reports where order_id=r.id;
    delete from public.screening_results where order_id=r.id;
    delete from public.refinement_results where order_id=r.id;
    delete from public.model_jobs where order_id=r.id and kind='refinement_draft';
    update public.orders set report_expired_at=now() where id=r.id;
    insert into public.audit_events(event,order_id) values('report_expired',r.id);
    reports:=reports+1;
  end loop;
  update public.scan_results set report_text=null,report_saved_at=null where report_saved_at+interval '90 days'>epoch
    and report_saved_at<=now()-interval '90 days' and report_text is not null;
  get diagnostics saved=row_count;
  delete from public.guest_scan_usage where usage_date>=first_day and usage_date<today_hk;
  get diagnostics guests=row_count;
  delete from public.free_report_claims where usage_date>=first_day and usage_date<today_hk;
  get diagnostics claims=row_count;
  delete from public.free_report_usage where usage_date>=first_day and usage_date<today_hk;
  get diagnostics usage_rows=row_count;
  delete from public.model_jobs where kind='scan_feedback' and expires_at>=epoch and expires_at<now();
  return jsonb_build_object('unpaid',unpaid,'reports',reports,'savedReports',saved,'guestRows',guests,'freeUsage',usage_rows,'freeClaims',claims);
end $$;
revoke all on function public.run_retention_batch() from public, anon, authenticated;
grant execute on function public.run_retention_batch() to service_role;

-- Enforce the viewing deadline even between cleanup runs and for protected legacy storage.
create policy "within screening delivery period" on public.screening_results as restrictive for select to authenticated
using(exists(select from public.orders o where o.id=order_id and o.report_expired_at is null and (o.completed_at is null or o.completed_at>now()-interval '90 days')));
create policy "within revision delivery period" on public.refinement_results as restrictive for select to authenticated
using(exists(select from public.orders o where o.id=order_id and o.report_expired_at is null and (o.completed_at is null or o.completed_at>now()-interval '90 days')));
create function public.confirm_source_upload(p_order uuid,p_user uuid,p_file uuid,p_bytes integer,p_words integer)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform id from public.orders where id=p_order and user_id=p_user and status='awaiting_payment' for update;
  if not found then return false; end if;
  update public.order_files set file_size=p_bytes,verified=true where id=p_file and order_id=p_order;
  if not found then return false; end if;
  update public.orders set word_count=p_words,updated_at=now() where id=p_order;
  return true;
end $$;
revoke all on function public.confirm_source_upload(uuid,uuid,uuid,integer,integer) from public, anon, authenticated;
grant execute on function public.confirm_source_upload(uuid,uuid,uuid,integer,integer) to service_role;
