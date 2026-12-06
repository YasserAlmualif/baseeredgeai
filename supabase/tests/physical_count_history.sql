begin;
insert into auth.users (id) values ('20000000-0000-4000-8000-000000000002');
insert into public.cafe_live_viewers values ('chart-test','20000000-0000-4000-8000-000000000002');
insert into cafe_live_private.physical_history(site_id,device_id,run_id,sequence,observed_at,status,cameras,shop)
select 'chart-test','pi','10000000-0000-4000-8000-000000000003',seq,now()-age,'running',
       jsonb_build_object('1',jsonb_build_object('visible',v,'zones',jsonb_build_object('counter',v,'entered',8,'exited',3)),
                          '2',jsonb_build_object('visible',0,'zones',jsonb_build_object('counter',0))),
       jsonb_build_object('total',total,'missing',missing)
from (values (1,interval '10 seconds',2,3,'[]'::jsonb),
             (2,interval '20 seconds',1,7,'[4]'::jsonb),
             (3,interval '80 seconds',null,0,'[1]'::jsonb),
             (4,interval '2 hours',9,9,'[]'::jsonb),
             (5,interval '25 hours',50,50,'[]'::jsonb)) t(seq,age,v,total,missing);
insert into cafe_live_private.physical_history(site_id,device_id,run_id,sequence,observed_at,status,cameras,shop)
select 'chart-test','pi','10000000-0000-4000-8000-000000000003',seq,t,'running',
       jsonb_build_object('2',jsonb_build_object('visible',v,'zones',jsonb_build_object('counter',v))),
       jsonb_build_object('total',v,'missing','[]'::jsonb)
from (values (6,'2024-02-28 23:59:59+03'::timestamptz,9),(7,'2024-02-29 00:00+03',0),
             (8,'2024-02-29 23:59:59+03',3),(9,'2024-03-01 00:00+03',10)) sample(seq,t,v);
set local role authenticated;
do $$ begin
  if exists(select from public.physical_count_history('chart-test','pi',30))
     or has_function_privilege('anon','public.physical_count_history(text,text,integer)','execute')
     or has_function_privilege('anon','public.physical_count_date_history(text,text,date,date)','execute')
     or exists(select from public.physical_count_date_history('chart-test','pi','2024-02-29','2024-02-29')) then
    raise exception 'Unauthorized chart access';
  end if;
end $$;
set local request.jwt.claim.sub = '20000000-0000-4000-8000-000000000002';
do $$ begin
  if (select count(*) from public.physical_count_history('chart-test','pi',30)) <> 30
     or (select max(shop_peak) from public.physical_count_history('chart-test','pi',1440)) <> 9
     or (select max(shop_peak) from public.physical_count_history('chart-test','pi',30)) <> 3
     or not exists(select from public.physical_count_history('chart-test','pi',30)
                   where areas='{"1":{"counter":2},"2":{"counter":0}}' and shop_peak=3)
     or not exists(select from public.physical_count_history('chart-test','pi',30)
                   where areas='{"1":{"counter":null},"2":{"counter":0}}' and shop_peak is null)
     or not exists(select from public.physical_count_history('chart-test','pi',30)
                   where areas='{}' and shop_peak is null)
     or exists(select from public.physical_count_history('chart-test','pi',999)) then
    raise exception 'Incorrect history aggregation, time range, or gap handling';
  end if;
end $$;
do $$ begin
  if (select count(*) from public.physical_count_date_history('chart-test','pi','2024-02-29','2024-02-29')) <> 48
     or (select max(shop_peak) from public.physical_count_date_history('chart-test','pi','2024-02-29','2024-02-29')) <> 3
     or not exists(select from public.physical_count_date_history('chart-test','pi','2024-02-29','2024-02-29')
                   where bucket_start='2024-02-29 00:00+03' and shop_peak=0 and areas='{"2":{"counter":0}}')
     or not exists(select from public.physical_count_date_history('chart-test','pi','2024-02-29','2024-02-29')
                   where bucket_end='2024-03-01 00:00+03' and shop_peak=3 and areas='{"2":{"counter":3}}')
     or exists(select from public.physical_count_date_history('chart-test','pi','2024-03-01','2024-02-29'))
     or exists(select from public.physical_count_date_history('chart-test','pi',current_date+4,current_date+4))
     or (select count(*) from public.physical_count_date_history('chart-test','pi','2024-01-01','2024-12-31')) > 60
     or (select max(bucket_end) from public.physical_count_date_history('chart-test','pi',
            (now() at time zone 'Asia/Bahrain')::date-1,(now() at time zone 'Asia/Bahrain')::date)) <> now() then
    raise exception 'Incorrect custom dates, midnight boundaries or bucket sizing';
  end if;
end $$;
rollback;
