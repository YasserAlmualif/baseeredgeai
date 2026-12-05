create index physical_history_observed_idx
  on cafe_live_private.physical_history (site_id, device_id, observed_at desc);

-- The Pi sends cumulative counters. Consecutive snapshots bound each crossing in time.
create function public.recent_physical_doorway_events(p_site_id text, p_device_id text)
returns table (window_start timestamptz, window_end timestamptz, camera_id integer,
               entered integer, exited integer)
language sql stable security definer set search_path = '' as $$
  select prev.observed_at, curr.observed_at, cam.key::integer, delta.entered, delta.exited
  from cafe_live_private.physical_history curr
  join cafe_live_private.physical_history prev
    on (prev.site_id, prev.device_id, prev.run_id, prev.sequence)
     = (curr.site_id, curr.device_id, curr.run_id, curr.sequence - 1)
  cross join lateral jsonb_each(curr.cameras) cam
  cross join lateral (select
    (cam.value #>> '{zones,entered}')::integer -
      (prev.cameras -> cam.key #>> '{zones,entered}')::integer as entered,
    (cam.value #>> '{zones,exited}')::integer -
      (prev.cameras -> cam.key #>> '{zones,exited}')::integer as exited
  ) delta
  where curr.site_id = p_site_id and curr.device_id = p_device_id
    and exists (select 1 from public.cafe_live_viewers v
                where v.site_id = p_site_id and v.user_id = (select auth.uid()))
    and curr.observed_at between now() - interval '24 hours' and now()
    and prev.observed_at <= curr.observed_at
    and cam.value ->> 'revision' = prev.cameras -> cam.key ->> 'revision'
    and delta.entered >= 0 and delta.exited >= 0
    and (delta.entered > 0 or delta.exited > 0)
  order by curr.observed_at desc, curr.run_id, curr.sequence desc, cam.key
  limit 20;
$$;

revoke all on function public.recent_physical_doorway_events(text,text) from public, anon, authenticated;
grant execute on function public.recent_physical_doorway_events(text,text) to authenticated;
