-- Reconstruct the remaining amount on old revoked top-ups. This imports review metadata only.
-- Historical negative adjustments used the first eight characters of the top-up ID and did not set topup_id.
with prior as (
  select t.id,t.user_id,t.amount,
    (select count(*) from public.credit_topups s where s.user_id=t.user_id and left(s.id::text,8)=left(t.id::text,8)) as matches,
    (select count(*) from public.credit_transactions l where l.topup_id=t.id and l.user_id=t.user_id and l.kind='topup' and l.delta=t.amount) as original_entries
  from public.credit_topups t where t.status='rejected' and t.recovery_remaining is null and t.reviewed_by is not null
    and t.method in ('alipay','paypal','payme','bank_transfer')
), checked as (
  select p.*,
    (select coalesce(sum(-l.delta),0) from public.credit_transactions l where l.user_id=p.user_id and l.kind='adjustment' and l.delta<0
      and (l.topup_id=p.id or (l.topup_id is null and l.note='Top-up '||upper(left(p.id::text,8))||' payment not found'))) as recovered,
    (select count(*) from public.audit_events e where e.event='payment_claim_fake' and e.detail->>'topup'=p.id::text and e.detail->>'customer'=p.user_id::text) as review_events,
    (select max(case when e.detail->>'takenBack' ~ '^[0-9]{1,8}$' then (e.detail->>'takenBack')::integer end)
      from public.audit_events e where e.event='payment_claim_fake' and e.detail->>'topup'=p.id::text and e.detail->>'customer'=p.user_id::text) as recorded
  from prior p where p.matches=1 and p.original_entries=1 and not exists(select from public.credit_transactions l where l.user_id=p.user_id
    and l.kind='adjustment' and l.delta<0 and l.topup_id is null and coalesce(l.note,'') not like 'Top-up % payment not found')
), updated as (
  update public.credit_topups t set recovery_remaining=c.amount-c.recovered::integer from checked c
   where t.id=c.id and t.recovery_remaining is null and c.review_events=1 and c.recorded=c.recovered and c.recovered between 0 and c.amount
   returning t.id,t.recovery_remaining,c.recovered
)
insert into public.audit_events(event,detail)
select 'legacy_topup_recovery_recorded',jsonb_build_object('topup',id,'previouslyRecovered',recovered,'remaining',recovery_remaining)
from updated;
