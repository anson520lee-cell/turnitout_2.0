-- Counts use the same activation boundary as run_retention_batch, so preserved historic records are excluded.
create function public.retention_job_health() returns jsonb
language sql stable security definer set search_path = '' as $$
  with runs as (
    select created_at, event, detail->>'cloudflareCron' as cron
    from public.audit_events
    where event in ('retention_run', 'retention_retry', 'retention_failed')
  )
  select jsonb_build_object(
    'lastSuccess', (select max(created_at) from runs where event = 'retention_run'),
    'lastAttempt', (select jsonb_build_object('at', created_at, 'event', event) from runs order by created_at desc limit 1),
    'lastTrigger', (select jsonb_build_object('at', created_at, 'cron', cron) from runs where cron is not null order by created_at desc limit 1),
    'unpaid', (select count(*) from public.orders o where o.status = 'awaiting_payment'
      and o.created_at + interval '7 days' > p.installed_at and o.created_at <= now() - interval '7 days'
      and not retention_private.payment_recorded(o.id)),
    'reports', (select count(*) from public.orders o where o.status = 'completed' and o.report_expired_at is null
      and o.completed_at + interval '90 days' > p.installed_at and o.completed_at <= now() - interval '90 days'),
    'savedReports', (select count(*) from public.scan_results s where s.report_text is not null
      and s.report_saved_at + interval '90 days' > p.installed_at and s.report_saved_at <= now() - interval '90 days'),
    'files', (select count(*) from retention_private.object_cleanup)
  )
  from retention_private.policy_epoch p where p.id;
$$;
revoke all on function public.retention_job_health() from public, anon, authenticated;
grant execute on function public.retention_job_health() to service_role;
