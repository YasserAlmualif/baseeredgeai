-- Bounded occupancy peaks for the dashboard. Emit empty buckets so outages stay visible.
create function public.physical_count_history(p_site_id text, p_device_id text, p_minutes integer)
returns table (bucket_start timestamptz, bucket_end timestamptz, shop_peak integer, areas jsonb)
language sql stable security definer set search_path = '' as $$
  with bounds as (
    select now() as finish, now() - make_interval(mins => span) as start_at,
           make_interval(mins => step) as stride, span / step as bucket_count
    from (values (30,1),(60,2),(360,10),(720,20),(1440,30)) t(span,step)
    where span = p_minutes and exists (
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
    select b.start_at + i*b.stride as bucket,b.stride
    from bounds b cross join lateral generate_series(0,b.bucket_count-1) i
  )
  select a.bucket,a.bucket+a.stride,s.peak,coalesce(z.cameras,'{}'::jsonb)
  from axis a left join shop_peaks s using(bucket) left join area_buckets z using(bucket)
  order by a.bucket;
$$;
revoke all on function public.physical_count_history(text,text,integer) from public,anon,authenticated;
grant execute on function public.physical_count_history(text,text,integer) to authenticated;
