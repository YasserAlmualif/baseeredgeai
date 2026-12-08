-- The demo and the physical site share tables. The clear operation has no target argument.
create table cafe_live_private.webcam_operators (
  site_id text not null check (site_id = 'cafe-demo'),
  user_id uuid not null,
  primary key (site_id, user_id),
  foreign key (site_id, user_id) references public.cafe_live_viewers(site_id, user_id) on delete cascade
);
create table cafe_live_private.webcam_history_reset (
  device_id text primary key check (device_id = 'pi5-01-webcam'),
  cleared_through timestamptz not null
);
insert into cafe_live_private.webcam_history_reset values ('pi5-01-webcam', '-infinity');
revoke all on cafe_live_private.webcam_operators, cafe_live_private.webcam_history_reset from public, anon, authenticated;

create function public.can_clear_demo_webcam()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select from cafe_live_private.webcam_operators
                 where site_id = 'cafe-demo' and user_id = (select auth.uid()));
$$;
revoke all on function public.can_clear_demo_webcam() from public, anon, authenticated;
grant execute on function public.can_clear_demo_webcam() to authenticated;

-- An offline Pi may retry old snapshots after a clear. Skipping the history insert
-- also skips the ingest function's current-state update, while the Pi still gets its acknowledgement.
create function cafe_live_private.skip_cleared_webcam_snapshot()
returns trigger language plpgsql security definer set search_path = '' as $$
declare cutoff timestamptz;
begin
  select cleared_through into strict cutoff from cafe_live_private.webcam_history_reset
    where device_id = 'pi5-01-webcam' for share;
  if new.observed_at <= cutoff then return null; end if;
  return new;
end $$;
revoke all on function cafe_live_private.skip_cleared_webcam_snapshot() from public, anon, authenticated;
create trigger skip_cleared_webcam_snapshot before insert on cafe_live_private.physical_history
  for each row when (new.site_id = 'cafe-demo' and new.device_id = 'pi5-01-webcam')
  execute function cafe_live_private.skip_cleared_webcam_snapshot();

create function public.clear_demo_webcam_history()
returns integer language plpgsql security definer set search_path = '' as $$
declare removed integer;
begin
  if not public.can_clear_demo_webcam() then
    raise insufficient_privilege using message = 'Webcam operator access required';
  end if;
  perform 1 from cafe_live_private.webcam_history_reset where device_id = 'pi5-01-webcam' for update;
  update cafe_live_private.webcam_history_reset set cleared_through = greatest(cleared_through, clock_timestamp(), (
    select max(observed_at) from cafe_live_private.physical_history
    where site_id = 'cafe-demo' and device_id = 'pi5-01-webcam'
  )) where device_id = 'pi5-01-webcam';
  delete from cafe_live_private.physical_history where site_id = 'cafe-demo' and device_id = 'pi5-01-webcam';
  get diagnostics removed = row_count;
  delete from public.physical_camera_state where site_id = 'cafe-demo' and device_id = 'pi5-01-webcam';
  return removed;
end $$;
revoke all on function public.clear_demo_webcam_history() from public, anon, authenticated;
grant execute on function public.clear_demo_webcam_history() to authenticated;
