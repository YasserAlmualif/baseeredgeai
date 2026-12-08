-- Run against a disposable database containing the project migrations.
begin;
insert into auth.users(id) values ('10000000-8000-4000-8000-000000000008');
insert into public.cafe_live_viewers values ('cafe-demo','10000000-8000-4000-8000-000000000008');
insert into cafe_live_private.physical_history(site_id,device_id,run_id,sequence,observed_at,status,cameras)
select site,dev,'80000000-0000-4000-8000-000000000001',1,now()-interval '1 hour','stopped','{}'
from (values ('cafe-demo','pi5-01'),('cafe-demo','pi5-01-webcam'),('other','pi5-01-webcam')) d(site,dev);
insert into public.physical_camera_state(site_id,device_id,run_id,sequence,started_at,observed_at,status,cameras)
select site_id,device_id,run_id,sequence,observed_at,observed_at,status,cameras from cafe_live_private.physical_history;
set local role authenticated;
select set_config('request.jwt.claim.sub','10000000-8000-4000-8000-000000000008',true);
do $$ begin
  if public.can_clear_demo_webcam() or has_function_privilege('anon','public.clear_demo_webcam_history()','execute') then
    raise exception 'Clear privileges leaked'; end if;
  begin
    perform public.clear_demo_webcam_history(); raise exception 'Read-only viewer cleared history';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
insert into cafe_live_private.webcam_operators values ('cafe-demo','10000000-8000-4000-8000-000000000008');
set local role authenticated;
do $$ begin
  if public.clear_demo_webcam_history() <> 1 then raise exception 'Wrong history total'; end if;
  if public.clear_demo_webcam_history() <> 0 then raise exception 'Second clear should be empty'; end if;
end $$;
reset role;
do $$ begin
  if (select count(*) from public.physical_camera_state) <> 2 or
     exists(select from public.physical_camera_state where site_id='cafe-demo' and device_id='pi5-01-webcam') or
     (select count(*) from cafe_live_private.physical_history) <> 2 or
     exists(select from cafe_live_private.physical_history where site_id='cafe-demo' and device_id='pi5-01-webcam')
  then raise exception 'Webcam clear affected incorrect rows'; end if;
end $$;
insert into cafe_live_private.physical_history(site_id,device_id,run_id,sequence,observed_at,status,cameras)
select 'cafe-demo','pi5-01-webcam','80000000-0000-4000-8000-000000000001',seq,clock_timestamp()+age,'running','{}'
from (values (1,interval '-1 hour'),(2,interval '1 second')) v(seq,age);
do $$ begin
  if (select array_agg(sequence) from cafe_live_private.physical_history
      where site_id='cafe-demo' and device_id='pi5-01-webcam') is distinct from array[2]::bigint[]
  then raise exception 'Cleared retry reappeared or fresh webcam reading was lost'; end if;
end $$;
rollback;
