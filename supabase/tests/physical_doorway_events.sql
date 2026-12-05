begin;
insert into auth.users (id) values ('20000000-0000-4000-8000-000000000001');
insert into public.cafe_live_viewers values ('door-test','20000000-0000-4000-8000-000000000001');

insert into cafe_live_private.physical_history (site_id,device_id,run_id,sequence,observed_at,status,cameras)
select 'door-test','pi',run::uuid,seq,now() - interval '30 min' + seq * interval '10 sec','running',
       jsonb_build_object('1',jsonb_build_object('revision',rev,'zones',
                            jsonb_build_object('entered',en,'exited',ex)))
from (values
  ('10000000-0000-4000-8000-000000000001',1,'a',5,2),
  ('10000000-0000-4000-8000-000000000001',2,'a',7,3),
  ('10000000-0000-4000-8000-000000000001',3,'a',7,3),
  ('10000000-0000-4000-8000-000000000001',4,'a',null,null),
  ('10000000-0000-4000-8000-000000000001',5,'a',9,4),
  ('10000000-0000-4000-8000-000000000001',6,'b',10,5),
  ('10000000-0000-4000-8000-000000000001',7,'b',0,0),
  ('10000000-0000-4000-8000-000000000001',9,'b',3,2),
  ('10000000-0000-4000-8000-000000000002',1,'b',15,12),
  ('10000000-0000-4000-8000-000000000002',2,'b',15,13)
) s(run,seq,rev,en,ex);

set local role authenticated;
do $$ begin
  if exists (select from public.recent_physical_doorway_events('door-test','pi')) then
    raise exception 'Viewer without membership received events';
  end if;
end $$;
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000001';
do $$ begin
  if (select count(*) from public.recent_physical_doorway_events('door-test','pi')) <> 2
     or not exists (select from public.recent_physical_doorway_events('door-test','pi')
                    where camera_id=1 and entered=2 and exited=1 and window_end-window_start=interval '10 seconds')
     or not exists (select from public.recent_physical_doorway_events('door-test','pi')
                    where entered=0 and exited=1)
     or has_function_privilege('anon','public.recent_physical_doorway_events(text,text)','execute') then
    raise exception 'Incorrect doorway intervals or permissions';
  end if;
end $$;
rollback;
