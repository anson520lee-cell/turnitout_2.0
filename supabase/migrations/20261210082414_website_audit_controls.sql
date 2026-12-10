-- Preserve the existing experiment and its data. Only the internal service reads it.
create or replace view public.v_var1 with (security_invoker = true) as
with t as (
  select sample_id, batch,
    regexp_count(E'\n' || report, E'\n- P[0-9]+ S[0-9]+ [^\n]*\\| Risk: High',1,'i') as hi,
    regexp_count(E'\n' || report, E'\n- P[0-9]+ S[0-9]+ [^\n]*\\| Risk: Medium \\| Signals? [^:|\n]*\\m[789]',1,'i') as me789,
    regexp_count(E'\n' || report, E'\n- P[0-9]+ S[0-9]+ [^\n]*\\| Risk: Medium',1,'i') as me
  from public.chunk_trials where ok and not truncated and batch like 'var1-word1-r%'
)
select t.sample_id,s.origin,s.name,t.batch,jsonb_array_length(s.sentences) as sents,
       count(*) as pcs,sum(t.hi) as hi,sum(t.me) as me,sum(t.hi+t.me789) as counted
from t join public.chunk_samples s on s.id=t.sample_id group by t.sample_id,s.origin,s.name,t.batch,jsonb_array_length(s.sentences);
revoke all on public.v_var1 from public,anon,authenticated;
grant select on public.v_var1 to service_role;

-- RLS still limits customer reads to their completed orders. Notes and internal metadata stay staff-only.
revoke select on public.screening_results from public,anon,authenticated;
grant select(id,order_id,provider,ai_indicator,ai_indicator_note,similarity_percentage,
      screening_completed_at,report_storage_path,report_file_name) on public.screening_results to authenticated;
grant all on public.screening_results to service_role;

create or replace function public.personal_order_counts()
returns table(active bigint, completed bigint, unpaid bigint, confirming bigint)
language sql stable security invoker set search_path='' as $$
  with mine as (
    select o.status,o.service_type,
      exists(select 1 from public.payment_claims c where c.order_id=o.id and c.status='pending') as pending
    from public.orders o where o.user_id=(select auth.uid())
  )
  select count(*) filter(where status in ('paid','queued','under_review','processing','screening','report_ready')),
    count(*) filter(where status='completed' and service_type<>'refinement'),
    count(*) filter(where status='awaiting_payment' and not pending),
    count(*) filter(where status='awaiting_payment' and pending) from mine;
$$;
revoke all on function public.personal_order_counts() from public,anon;
grant execute on function public.personal_order_counts() to authenticated,service_role;

create view public.admin_user_directory with (security_invoker=true) as
select p.id,p.email,p.display_name,p.role,p.created_at,coalesce(a.balance,0) as balance,
  (select count(*) from public.orders o where o.user_id=p.id) as order_count,
  concat_ws(' ',p.id::text,p.email,p.display_name) as search_text
from public.profiles p left join public.credit_accounts a on a.user_id=p.id;

-- Use the same normalized sigmoid and risk bands as reportScore/reportOverall. Only summaries cross the Data API.
create view public.admin_activity_directory with (security_invoker=true) as
select o.id,o.service_type,o.price,o.status,o.title,o.word_count,o.created_at,p.email,
  coalesce(o.source_text<>'',false) as has_text, a.status as report_status, s.summary,
  case when o.service_type='refinement' then 'refinement' when o.price=0 then 'free_report' else 'paid_report' end as kind,
  case when risk.score is null then null when risk.score>=0.6 then 'elevated' when risk.score>=0.3 then 'moderate' else 'low' end as level,
  concat_ws(' ',o.id::text,p.email,o.title) as search_text,
  exists(select 1 from public.payment_claims c where c.order_id=o.id and c.status='pending') as payment_pending,
  coalesce((select jsonb_agg(jsonb_build_object('file_name',f.file_name,'file_size',f.file_size,'verified',f.verified) order by f.created_at,f.id)
            from public.order_files f where f.order_id=o.id),'[]'::jsonb) as files
from public.orders o join public.profiles p on p.id=o.user_id left join public.auto_reports a on a.order_id=o.id
cross join lateral (select a.result->'summary' as summary) s
cross join lateral (select coalesce(s.summary->>'countedShare',s.summary->>'flaggedShare')::float8 as share,
                     case when s.summary ? 'countedShare' then 0.4::float8 else 0.6::float8 end as centre) b
cross join lateral (select 1/(1+exp(12*b.centre)) as lo, 1/(1+exp(-12*(1-b.centre))) as hi) curve
cross join lateral (select case when b.share is not null then
  (1/(1+exp(-12*(least(1,greatest(0,b.share))-b.centre)))-curve.lo)/(curve.hi-curve.lo) end as score) risk;
revoke all on public.admin_activity_directory,public.admin_user_directory from public,anon,authenticated;
grant select on public.admin_activity_directory,public.admin_user_directory to service_role;

-- Record every committed state transition, including background jobs.
create function public.record_order_transition() returns trigger language plpgsql security definer set search_path='' as $$
begin
  insert into public.audit_events(event,order_id,actor_id,detail)
  values('order_status_transition',new.id,auth.uid(),jsonb_build_object('from',old.status,'to',new.status));
  return new;
end $$;
revoke all on function public.record_order_transition() from public, anon, authenticated;
create trigger audit_order_transition after update of status on public.orders for each row
when (old.status is distinct from new.status) execute function public.record_order_transition();

-- Overview and detail queries intentionally expose only the manuscript fields their screen needs.
create view public.admin_order_details with (security_invoker=true) as
select o.id,o.user_id,o.service_type,o.status,o.title,o.price,o.currency,o.daily_free_chars,o.word_count,o.instructions,
  o.integrity_confirmed,o.admin_checklist,o.created_at,o.updated_at,o.paid_at,o.completed_at,o.cancelled_at,o.source_deleted_at,
  coalesce(o.source_text<>'',false) as has_source, char_length(btrim(regexp_replace(o.source_text,'[[:space:]]+',' ','g'))) as characters,
  case when o.service_type='refinement' then o.source_text end as source_text,
  jsonb_build_object('email',p.email,'display_name',p.display_name) as profiles,
  (select jsonb_build_object('id',c.id,'method',c.method,'amount',c.amount,'created_at',c.created_at) from public.payment_claims c
    where c.order_id=o.id and c.status='pending' order by c.created_at,c.id limit 1) as pending_claim
from public.orders o join public.profiles p on p.id=o.user_id;
create view public.admin_receipt_directory with (security_invoker=true) as
select p.id,p.amount,p.provider,o.status as order_status,c.status as claim_status,c.amount as claim_amount,
  exists(select from public.credit_transactions t where t.order_id=o.id and t.kind='refund'
    and t.note='Refund: report '||upper(left(o.id::text,8))||' could not be completed') as refunded
from public.payments p join public.orders o on o.id=p.order_id left join public.payment_claims c
  on c.order_id=p.order_id and c.method=p.provider and c.id::text=p.provider_payment_id where p.status='succeeded';
revoke all on public.admin_order_details,public.admin_receipt_directory from public,anon,authenticated;
grant select on public.admin_order_details,public.admin_receipt_directory to service_role;
