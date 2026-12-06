-- Both dashboard range selectors use the same coverage and peak-count rules.
create function cafe_live_private.physical_count_buckets(
  p_site_id text, p_device_id text, p_from timestamptz, p_until timestamptz, p_stride interval
) returns table (bucket_start timestamptz, bucket_end timestamptz, shop_peak integer, areas jsonb)
language sql stable set search_path = '' as $$
  with bounds as (
    select p_from as start_at, p_until as finish, p_stride as stride
    where p_from < p_until and exists (
      select 1 from public.cafe_live_viewers v
      where v.site_id = p_site_id and v.user_id = (select auth.uid())
    )
  ), samples as materialized (
    select date_bin(b.stride,h.observed_at,b.start_at) as bucket, h.shop, h.cameras
    from bounds b join cafe_live_private.physical_history h
      on h.site_id=p_site_id and h.device_id=p_device_id and h.status='running'
      and h.observed_at >= b.start_at and h.observed_at < b.finish
  ), shop_peaks as (
    select bucket, max((shop ->> 'total')::integer) filter (where shop -> 'missing' = '[]'::jsonb) as peak
    from samples group by bucket
  ), zone_peaks as (
    select s.bucket,c.key as camera,z.key as zone,
           max(z.value::integer) filter (where c.value ->> 'visible' is not null) as peak
    from samples s cross join lateral jsonb_each(s.cameras) c
    cross join lateral jsonb_each_text(c.value -> 'zones') z
    where z.key not in ('entered','exited')
    group by s.bucket,c.key,z.key
  ), camera_peaks as (
    select bucket,camera,jsonb_object_agg(zone,peak) as zones
    from zone_peaks group by bucket,camera
  ), area_buckets as (
    select bucket,jsonb_object_agg(camera,zones) as cameras from camera_peaks group by bucket
  ), axis as (
    select t.bucket, least(t.bucket+b.stride,b.finish) as bucket_end
    from bounds b cross join lateral generate_series(b.start_at,b.finish,b.stride) t(bucket)
    where t.bucket < b.finish
  )
  select a.bucket,a.bucket_end,s.peak,coalesce(z.cameras,'{}'::jsonb)
  from axis a left join shop_peaks s using(bucket) left join area_buckets z using(bucket)
  order by a.bucket;
$$;
revoke all on function cafe_live_private.physical_count_buckets(text,text,timestamptz,timestamptz,interval)
  from public, anon, authenticated;

create or replace function public.physical_count_history(p_site_id text, p_device_id text, p_minutes integer)
returns table (bucket_start timestamptz, bucket_end timestamptz, shop_peak integer, areas jsonb)
language sql stable security definer set search_path = '' as $$
  select h.* from (values (30,1),(60,2),(360,10),(720,20),(1440,30)) t(span,step)
  cross join lateral cafe_live_private.physical_count_buckets(
    p_site_id,p_device_id,now()-make_interval(mins=>t.span),now(),make_interval(mins=>t.step)
  ) h where t.span=p_minutes order by h.bucket_start;
$$;

create function public.physical_count_date_history(p_site_id text, p_device_id text, p_from date, p_through date)
returns table (bucket_start timestamptz, bucket_end timestamptz, shop_peak integer, areas jsonb)
language sql stable security definer set search_path = '' as $$
  with dates as (
    select p_through-p_from+1 as days
    where isfinite(p_from) and isfinite(p_through) and p_from <= p_through
      and p_through <= (now() at time zone 'Asia/Bahrain')::date
  )
  select h.* from dates d cross join lateral cafe_live_private.physical_count_buckets(
    p_site_id,p_device_id,p_from::timestamp at time zone 'Asia/Bahrain',
    least((p_through+1)::timestamp at time zone 'Asia/Bahrain',now()),
    case when d.days=1 then interval '30 minutes' when d.days<=2 then interval '1 hour'
         when d.days<=4 then interval '2 hours' when d.days<=8 then interval '4 hours'
         when d.days<=15 then interval '6 hours' when d.days<=30 then interval '12 hours'
         else make_interval(hours=>24*ceil(d.days/60.0)::integer) end
  ) h order by h.bucket_start;
$$;
revoke all on function public.physical_count_date_history(text,text,date,date) from public, anon, authenticated;
grant execute on function public.physical_count_date_history(text,text,date,date) to authenticated;
