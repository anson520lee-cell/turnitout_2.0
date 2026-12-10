-- Integration regression suite for a disposable local Supabase database. Every fixture rolls back.
-- psql -v ON_ERROR_STOP=1 -c "set turnitout.local_tests='on'" -f supabase/tests/website_audit.sql
begin;
do $$ begin if current_setting('turnitout.local_tests',true) is distinct from 'on' then raise exception 'Local test database required'; end if; end $$;
create function pg_temp.check_true(test boolean,label text) returns void language plpgsql as $$
begin if test is distinct from true then raise exception 'Failed assertion: %',label; end if; end $$;
create function pg_temp.customer() returns uuid language plpgsql as $$
declare uid uuid:=gen_random_uuid(); begin insert into auth.users(id,email) values(uid,uid||'@example.invalid'); return uid; end $$;
create function pg_temp.new_order(uid uuid) returns uuid language plpgsql as $$
declare order_id uuid; begin
  insert into public.orders(user_id,title,service_type,source_text,price,integrity_confirmed) values(uid,'Integration fixture','combined_screening','Synthetic original',800,true) returning id into order_id;
  return order_id;
end $$;
do $tests$
declare staff uuid:=pg_temp.customer(); u uuid; oid uuid; other uuid; c uuid; r uuid; attempt uuid; q uuid; tx uuid; token uuid;
  response jsonb; row_counted int; wanted int; test_number int; stamp timestamptz; obj record; other_obj record; checked_number numeric;
begin
  update public.profiles set role='admin' where id=staff;
  perform pg_temp.check_true(not has_table_privilege('anon','public.v_var1','select') and not has_table_privilege('authenticated','public.v_var1','select') and has_table_privilege('service_role','public.v_var1','select'),'experiment view grants');
  perform pg_temp.check_true(not has_column_privilege('authenticated','public.screening_results','admin_notes','select') and has_column_privilege('authenticated','public.screening_results','ai_indicator','select'),'customer-visible report columns');
  perform pg_temp.check_true(not has_function_privilege('authenticated','public.recover_unreceived_topup(uuid,uuid,uuid,text,boolean)','execute'),'financial RPC is service-only');
  perform pg_temp.check_true(not has_function_privilege('authenticated','public.retention_job_health()','execute') and has_function_privilege('service_role','public.retention_job_health()','execute'),'maintenance counts are service-only');
  raise notice 'PASS role grants and report columns';

  for test_number in 1..4 loop
    u:=pg_temp.customer(); oid:=pg_temp.new_order(u);
    perform public.credit_add(u,3,'adjustment',null,null,'Fixture opening balance');
    response:=public.submit_alipay_order(u,oid,800,3,'audit-'||oid,350,1);
    c:=(response->>'id')::uuid;
    perform pg_temp.check_true(response->>'state'='started' and (select balance=0 from public.credit_accounts where user_id=u),'split started');
    if test_number in (1,3) then perform public.fail_report_and_settle(oid,'Synthetic provider failure',null); end if;
    perform public.review_manual_order_claim(c,staff,test_number<=2,null,500,350,1);
    perform public.fail_report_and_settle(oid,'Synthetic provider failure',null);
    perform public.fail_report_and_settle(oid,'Retry',null);
    perform pg_temp.check_true(public.review_manual_order_claim(c,staff,true,null,500,350,1)=-1,'second review is closed');
    wanted:=case when test_number<=2 then 8 else 3 end;
    perform pg_temp.check_true((select balance=wanted from public.credit_accounts where user_id=u),'refund total for review ordering '||test_number);
    perform pg_temp.check_true((select count(*)=1 from public.audit_events where order_id=oid and event='report_failed'),'one terminal event');
  end loop;
  raise notice 'PASS four failure/review orders, genuine and unreceived amounts, replay';

  for test_number in 1..2 loop
    u:=pg_temp.customer(); oid:=pg_temp.new_order(u);
    perform public.credit_add(u,3,'adjustment',null,null,'Fixture'); c:=public.submit_bep20_order_claim(u,oid,800,3,'0x'||md5(oid::text)||md5(u::text),'Order fixture credits used first');
    perform pg_temp.check_true(not public.cancel_unpaid_for_cleanup(oid,u),'reported payment protects manuscript');
    if test_number=2 then perform public.review_bep20_order_claim(c,staff,false,null,500,350,1); end if;
    perform pg_temp.check_true(public.cancel_order_and_release(oid,staff,'awaiting_payment'),'admin cancelled');
    perform pg_temp.check_true(public.review_bep20_order_claim(c,staff,false,null,500,350,1)=-1,'BEP20 duplicate rejected');
    perform pg_temp.check_true((select balance=3 from public.credit_accounts where user_id=u),'held credits actually restored once');
    perform pg_temp.check_true((select source_text='Synthetic original' from public.orders where id=oid),'admin cancellation kept source');
  end loop;
  raise notice 'PASS two mixed BEP20 cancellation orders';

  u:=pg_temp.customer(); q:=public.prepare_bep20_quote(u,10000,104000);
  perform pg_temp.check_true(q is not null and public.prepare_bep20_quote(u,10000,104000)=q,'repeat maximum quote');
  r:=public.submit_bep20_topup(u,q,'0x'||md5(q::text)||md5(u::text));
  perform pg_temp.check_true((select amount=104000 and usd=10000 and status='pending' from public.credit_topups where id=r),'maximum quote persisted');
  perform pg_temp.check_true(public.submit_bep20_topup(u,q,'0x'||md5(q::text)||md5(u::text))=r,'same receipt retry');

  u:=pg_temp.customer(); oid:=pg_temp.new_order(u); r:=gen_random_uuid();
  response:=public.submit_alipay_topup(u,5,40,' TEST-'||r||' ');
  begin
    insert into public.payment_claims(order_id,user_id,method,payer_reference,amount) values(oid,u,'alipay','test-'||r,800);
    raise exception 'Duplicate receipt accepted';
  exception when unique_violation then null; end;
  c:=(response->>'id')::uuid;
  perform public.credit_spend(u,37,oid,'Synthetic purchase');
  token:=gen_random_uuid(); response:=public.recover_unreceived_topup(c,staff,token,null,false);
  perform pg_temp.check_true(response->>'taken'='3' and response->>'remaining'='37','actual recovery and remainder');
  perform public.credit_add(u,4,'adjustment',null,null,'Synthetic deposit');
  response:=public.recover_unreceived_topup(c,staff,token,null,false);
  perform pg_temp.check_true(response->>'changed'='false' and (select balance=4 from public.credit_accounts where user_id=u),'replay preserves new balance');
  response:=public.recover_unreceived_topup(c,staff,gen_random_uuid(),null,true);
  perform pg_temp.check_true(response->>'taken'='4' and response->>'remaining'='33','new recovery uses actual available credits');
  raise notice 'PASS maximum transfer, cross-table receipt registry, actual recoveries and replay';

  u:=pg_temp.customer(); oid:=pg_temp.new_order(u); perform public.credit_add(u,20,'adjustment',null,null,'Fixture');
  perform pg_temp.check_true(public.buy_order_with_credits(u,oid,800,350,1)='paid','credit purchase');
  stamp:=now()+interval '2 minutes'; update public.auto_reports set lease_until=stamp where order_id=oid;
  perform pg_temp.check_true(public.save_report_piece(oid,stamp,0,1,'Synthetic response',true,false,12),'piece saved');
  perform pg_temp.check_true(not public.finish_automatic_report(oid,stamp-interval '1 second','{}',false),'outdated lease');
  perform pg_temp.check_true(public.finish_automatic_report(oid,stamp,'{"synthetic":true}',false),'atomic completion');
  perform pg_temp.check_true((select status='completed' and source_text='Synthetic original' from public.orders where id=oid) and not exists(select from public.auto_report_pieces where order_id=oid),'order completed, pieces removed');
  perform pg_temp.check_true(not public.save_report_piece(oid,stamp,0,1,'Delayed response',true,false,12),'late piece ignored');
  perform pg_temp.check_true(public.fail_report_and_settle(oid,'late worker',stamp)->>'state'='done','late failure preserves completed report');
  attempt:=gen_random_uuid();
  response:=public.begin_report_rewrite(oid,u,6,attempt);
  perform pg_temp.check_true(response->>'state'='reserved' and (select balance=6 from public.credit_accounts where user_id=u),'real balance reserved');
  perform pg_temp.check_true(public.begin_report_rewrite(oid,u,6,gen_random_uuid())->>'state'='busy','concurrent request waits');
  response:=public.finish_report_rewrite(oid,attempt,'{"items":[]}',u);
  perform pg_temp.check_true(response is null and (select balance=12 from public.credit_accounts where user_id=u),'no suggestions returns hold');
  attempt:=gen_random_uuid(); perform public.begin_report_rewrite(oid,u,6,attempt);
  update public.auto_reports set rewrite_lease=now()-interval '1 second' where order_id=oid;
  perform public.reap_report_rewrite_holds();
  perform pg_temp.check_true((select balance=12 from public.credit_accounts where user_id=u),'abandoned reservation refunded');
  token:=gen_random_uuid(); perform public.begin_report_rewrite(oid,u,6,token);
  perform pg_temp.check_true(not public.release_report_rewrite(oid,attempt),'stale attempt cannot release new hold');
  response:=public.finish_report_rewrite(oid,token,'{"items":[{"rewrite":"Synthetic revision"}]}',u);
  perform pg_temp.check_true(response->>'credits'='6' and (select balance=6 from public.credit_accounts where user_id=u),'committed content and single charge');
  perform pg_temp.check_true(public.begin_report_rewrite(oid,u,6,gen_random_uuid())->>'state'='saved','existing rewrite reused');
  raise notice 'PASS credit purchase, report delivery, terminal lease and rewrite holds';

  update retention_private.policy_epoch set installed_at=now()-interval '10 days';
  row_counted:=(public.retention_job_health()->>'unpaid')::int;
  other:=pg_temp.new_order(u);
  update public.orders set created_at=now()-interval '20 days' where id=other;
  oid:=pg_temp.new_order(u); update public.orders set created_at=now()-interval '8 days' where id=oid;
  insert into public.order_files(order_id,storage_path,file_name,mime_type,file_size,verified) values(oid,'synthetic/'||oid,'synthetic.pdf','application/pdf',10,true);
  perform pg_temp.check_true((public.retention_job_health()->>'unpaid')::int=row_counted+1,'backlog counts only eligible orders');
  perform public.run_retention_batch();
  perform pg_temp.check_true((public.retention_job_health()->>'files')::int>0,'pending file counted before storage confirms removal');
  perform pg_temp.check_true((select status='awaiting_payment' and source_text is not null from public.orders where id=other),'no retroactive cleanup');
  perform pg_temp.check_true((select status='cancelled' and source_deleted_at is null and source_cleanup_requested_at is not null and source_text is null from public.orders where id=oid),'file removal pending');
  select * into obj from public.claim_cleanup_objects(oid,10); perform public.ack_cleanup_object(obj.bucket,obj.object_path,obj.attempt,false);
  perform pg_temp.check_true((select source_deleted_at is null from public.orders where id=oid),'storage failure stays pending');
  update retention_private.object_cleanup set next_try=now() where order_id=oid;
  select * into other_obj from public.claim_cleanup_objects(oid,10);
  perform public.ack_cleanup_object(obj.bucket,obj.object_path,obj.attempt,true);
  perform pg_temp.check_true((select source_deleted_at is null from public.orders where id=oid),'stale storage acknowledgement ignored');
  perform public.ack_cleanup_object(other_obj.bucket,other_obj.object_path,other_obj.attempt,true);
  perform pg_temp.check_true((select source_deleted_at is not null from public.orders where id=oid),'successful storage cleanup recorded');
  oid:=pg_temp.new_order(u); update public.orders set status='completed',completed_at=now()-interval '91 days' where id=oid;
  insert into public.refinement_results(order_id,revised_text) values(oid,'Synthetic revision');
  insert into public.screening_results(order_id,admin_notes,report_storage_path) values(oid,'Internal fixture','reports/'||oid);
  insert into public.auto_reports(order_id,status,total_pieces,piece_size,result) values(oid,'done',1,350,'{}');
  insert into public.free_report_usage(kind,subject,usage_date,used) values('ip','synthetic-'||u,(now() at time zone 'Asia/Hong_Kong')::date-1,1);
  perform public.run_retention_batch();
  perform pg_temp.check_true((select source_text='Synthetic original' and report_expired_at is not null from public.orders where id=oid) and
    not exists(select from public.auto_reports where order_id=oid) and not exists(select from public.refinement_results where order_id=oid)
    and not exists(select from public.screening_results where order_id=oid) and not exists(select from public.free_report_usage where subject='synthetic-'||u),'aged delivery copies and temporary counter removed, original kept');
  raise notice 'PASS cutoff, original manuscripts, legacy results, file retry and free quota';

  perform scheduler_private.configure_queue('https://fixture.invalid');
  perform scheduler_private.configure_queue('https://fixture.invalid');
  perform pg_temp.check_true((select count(*)=1 from cron.job where jobname='chunk-queue-runner' and active) and exists(select from public.site_settings where key='chunk_queue_key_hash' and length(value)=64),'repeatable queue installation');
  raise notice 'PASS fresh scheduler setup';
end $tests$;
do $directory$
declare u uuid:=pg_temp.customer(); staff uuid:=pg_temp.customer(); oldest uuid:=pg_temp.new_order(u); id uuid; result record; checked integer;
begin
  update public.orders set title='oldest searchable synthetic order',created_at=now()-interval '5 years' where orders.id=oldest;
  insert into public.orders(user_id,title,service_type,source_text,price,integrity_confirmed,status,completed_at)
    select u,'Directory fixture '||n,'combined_screening','Synthetic',800,true,case when n<=27 then 'completed'::public.order_status else 'awaiting_payment'::public.order_status end,
    case when n<=27 then now() end from generate_series(1,1001)n;
  select count(*) into checked from public.admin_activity_directory where search_text ilike '%'||oldest::text||'%';
  perform pg_temp.check_true(checked=1 and (select count(*)>1000 from public.admin_activity_directory where created_at>(select created_at from public.orders where orders.id=oldest)),'global order search past row 1000');
  insert into auth.users(id,email) select new_id,new_id||'@example.invalid' from (select gen_random_uuid() new_id from generate_series(1,502)) batch;
  update public.profiles set created_at=now()-interval '5 years' where profiles.id=u;
  select order_count into checked from public.admin_user_directory where search_text ilike '%'||u::text||'%';
  perform pg_temp.check_true(checked=1002 and (select count(*)>500 from public.profiles where created_at>(select created_at from public.profiles where profiles.id=u)),'global member search past row 500');
  perform set_config('request.jwt.claim.sub',u::text,true);
  select * into result from public.personal_order_counts();
  perform pg_temp.check_true(result.completed=27 and result.unpaid=975,'customer totals include all pages');
  update public.profiles set role='admin' where profiles.id=staff;
  perform set_config('request.jwt.claim.sub',staff::text,true);
  select * into result from public.personal_order_counts();
  perform pg_temp.check_true(result.completed=0 and result.unpaid=0,'admin personal totals exclude other accounts');
  raise notice 'PASS member 503+, order 1002, dashboard beyond 20, personal staff account';
end $directory$;
rollback;
