-- Physical-camera snapshots have arbitrary zone names and a separate clock from café replay.
create table public.physical_camera_state (
  site_id text not null,
  device_id text not null,
  run_id uuid not null,
  started_at timestamptz not null,
  sequence bigint not null,
  observed_at timestamptz not null,
  received_at timestamptz not null default clock_timestamp(),
  status text not null,
  cameras jsonb not null,
  primary key (site_id, device_id)
);
alter table public.physical_camera_state enable row level security;
revoke all on public.physical_camera_state from public, anon, authenticated;
grant select on public.physical_camera_state to authenticated;
create policy read_physical_for_site on public.physical_camera_state for select to authenticated using (
  exists (select 1 from public.cafe_live_viewers v where v.site_id=physical_camera_state.site_id and v.user_id=(select auth.uid()))
);
create table cafe_live_private.physical_history (
  site_id text not null, device_id text not null, run_id uuid not null, sequence bigint not null,
  observed_at timestamptz not null, status text not null, cameras jsonb not null,
  primary key(site_id,device_id,run_id,sequence)
);
revoke all on cafe_live_private.physical_history from public, anon, authenticated;

create function public.ingest_physical_v1(envelope jsonb, device_token text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  dev cafe_live_private.devices%rowtype;
  cam record; zone record;
  started timestamptz; observed timestamptz; stream uuid; seq bigint;
  fields text[] := array['run_id','started_at','sequence','observed_at','status','cameras'];
begin
  select * into dev from cafe_live_private.devices d where d.enabled
    and length(device_token) between 32 and 256
    and d.token_sha256=encode(sha256(convert_to(device_token,'UTF8')),'hex');
  if not found then raise sqlstate 'PT401' using message='Device authentication failed'; end if;
  if jsonb_typeof(envelope) is distinct from 'object' or not(envelope ?& fields)
     or envelope-fields <> '{}'::jsonb or octet_length(envelope::text)>65536
     or jsonb_typeof(envelope->'cameras') is distinct from 'object'
     or envelope->>'status' is null or envelope->>'status' not in ('running','stopped','finished','error')
     or not cafe_live_private.is_integer(envelope->'sequence',1) then
    raise sqlstate 'PT400' using message='Invalid physical snapshot';
  end if;
  stream := (envelope->>'run_id')::uuid;
  seq := (envelope->>'sequence')::bigint;
  started := cafe_live_private.timestamp_with_offset(envelope->>'started_at');
  observed := cafe_live_private.timestamp_with_offset(envelope->>'observed_at');
  if stream is null or observed<started or observed>clock_timestamp()+interval '5 minutes' then
    raise sqlstate 'PT400' using message='Invalid snapshot clock';
  end if;
  for cam in select * from jsonb_each(envelope->'cameras') loop
    if cam.key !~ '^[1-4]$' or jsonb_typeof(cam.value) is distinct from 'object'
      or not (cam.value ?& array['revision','visible','zones'])
      or cam.value-array['revision','visible','zones'] <> '{}'::jsonb
      or coalesce(cam.value->>'revision','') !~ '^[0-9a-f]{64}$'
      or (cam.value->'visible' <> 'null' and not cafe_live_private.is_integer(cam.value->'visible',0))
      or jsonb_typeof(cam.value->'zones') is distinct from 'object' then
      raise sqlstate 'PT400' using message='Invalid camera reading';
    end if;
    for zone in select * from jsonb_each(cam.value->'zones') loop
      if length(zone.key) not between 1 and 64 or zone.key ~ '[[:cntrl:]]' or lower(zone.key) in ('entry1','entry2','mirror')
        or (zone.value <> 'null' and not cafe_live_private.is_integer(zone.value,0)) then
        raise sqlstate 'PT400' using message='Invalid zone reading';
      end if;
    end loop;
  end loop;
  insert into cafe_live_private.physical_history values
    (dev.site_id,dev.device_id,stream,seq,observed,envelope->>'status',envelope->'cameras')
    on conflict do nothing;
  if found then
    insert into public.physical_camera_state as s
      (site_id,device_id,run_id,started_at,sequence,observed_at,status,cameras)
      values (dev.site_id,dev.device_id,stream,started,seq,observed,envelope->>'status',envelope->'cameras')
      on conflict(site_id,device_id) do update set
        run_id=excluded.run_id, started_at=excluded.started_at, sequence=excluded.sequence, observed_at=excluded.observed_at,
        received_at=clock_timestamp(), status=excluded.status, cameras=excluded.cameras
      where (excluded.started_at,excluded.run_id,excluded.sequence)>(s.started_at,s.run_id,s.sequence);
  end if;
  return jsonb_build_object('run_id',stream,'sequence',seq);
end $$;
revoke all on function public.ingest_physical_v1(jsonb,text) from public,anon,authenticated;
grant execute on function public.ingest_physical_v1(jsonb,text) to anon;
