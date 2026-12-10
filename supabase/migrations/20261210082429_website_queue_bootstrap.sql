-- Extensions are available on hosted Supabase and the official local stack.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
create extension if not exists supabase_vault with schema vault;
create schema scheduler_private;
revoke all on schema scheduler_private from public,anon,authenticated,service_role;
create table scheduler_private.queue_config(singleton boolean primary key default true check(singleton),origin text not null);

create function scheduler_private.maintain_reports() returns void language plpgsql security definer set search_path='' as $$
declare r record;
begin
  perform public.reap_report_rewrite_holds();
  for r in select o.id from public.orders o join public.auto_reports a on a.order_id=o.id
    where o.status in ('paid','queued','screening') and a.status='done' and a.result is not null
    order by o.updated_at limit 40 for update of o skip locked loop
    perform public.finish_automatic_report(r.id,null,null,false);
  end loop;
end $$;
select cron.schedule('report-state-maintenance','* * * * *','select scheduler_private.maintain_reports()');

create function scheduler_private.tick_queue() returns void language plpgsql security definer set search_path='' as $$
declare target text; queue_key text;
begin
  if public.next_idle_report(now()-interval '90 seconds') is null and not exists(select from public.chunk_queue where status in ('queued','running') and coalesce(lease_until,'-infinity')<now())
    and not exists(select from public.auto_reports where status='done' and rewrite is not null and rewrite->>'createdAt'>=to_char((now()-interval '45 minutes') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') and coalesce(rewrite_lease,'-infinity')<now())
    then return; end if;
  select origin into strict target from scheduler_private.queue_config;
  select decrypted_secret into strict queue_key from vault.decrypted_secrets where name='turnitout_chunk_queue_key';
  perform net.http_post(url:=target||'/api/cron/chunk-queue',headers:=jsonb_build_object('Content-Type','application/json','x-queue-key',queue_key),body:='{}'::jsonb,timeout_milliseconds:=120000);
end $$;
-- Run once per new project as the database owner. Reconfiguration is explicit, including its HTTPS destination.
create function scheduler_private.configure_queue(p_origin text) returns void language plpgsql security definer set search_path='' as $$
declare origin text:=rtrim(p_origin,'/'); key_value text;
begin
  if origin is null or origin !~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?$' then raise exception 'Supply the trusted HTTPS site origin for this project'; end if;
  perform pg_advisory_xact_lock(632952012);
  select decrypted_secret into key_value from vault.decrypted_secrets where name='turnitout_chunk_queue_key';
  if key_value is null then
    key_value:=encode(extensions.gen_random_bytes(32),'hex');
    perform vault.create_secret(key_value,'turnitout_chunk_queue_key');
  end if;
  insert into scheduler_private.queue_config values(true,origin) on conflict(singleton) do update set origin=excluded.origin;
  insert into public.site_settings(key,value) values('chunk_queue_key_hash',encode(extensions.digest(key_value,'sha256'),'hex'))
    on conflict(key) do update set value=excluded.value,updated_at=now();
  perform cron.schedule('chunk-queue-runner','* * * * *','select scheduler_private.tick_queue()');
end $$;
revoke all on all functions in schema scheduler_private from public,anon,authenticated,service_role;
