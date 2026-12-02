-- Four-camera runs are separate from the legacy access-code replay archive.
begin;

create schema cafe_live_private;
revoke all on schema cafe_live_private from public, anon, authenticated;

create table cafe_live_private.devices (
  site_id text not null,
  device_id text not null,
  token_sha256 text not null unique check (token_sha256 ~ '^[0-9a-f]{64}$'),
  enabled boolean not null default true,
  primary key (site_id, device_id)
);

create table cafe_live_private.runs (
  site_id text not null,
  device_id text not null,
  run_id uuid not null,
  run_started_at timestamptz not null,
  primary key (site_id, device_id, run_id),
  foreign key (site_id, device_id) references cafe_live_private.devices
);

create table cafe_live_private.segments (
  site_id text not null,
  device_id text not null,
  session_id uuid not null,
  run_id uuid not null,
  segment_index integer not null,
  clip_id integer not null,
  source text not null,
  calibration_revision text not null,
  primary key (site_id, device_id, session_id),
  unique (site_id, device_id, run_id, segment_index),
  foreign key (site_id, device_id, run_id) references cafe_live_private.runs
);

create table cafe_live_private.records (
  site_id text not null,
  device_id text not null,
  session_id uuid not null,
  sequence integer not null,
  record jsonb not null,
  received_at timestamptz not null default clock_timestamp(),
  primary key (site_id, device_id, session_id, sequence),
  foreign key (site_id, device_id, session_id) references cafe_live_private.segments
);

create table public.cafe_live_viewers (
  site_id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  primary key (site_id, user_id)
);

create table public.cafe_live_state (
  site_id text primary key,
  device_id text not null,
  run_id uuid not null,
  run_started_at timestamptz not null,
  session_id uuid not null,
  segment_index integer not null,
  clip_id integer not null,
  source text not null,
  calibration_revision text not null,
  sequence integer not null,
  frame integer not null,
  observed_at timestamptz not null,
  produced_at timestamptz not null,
  received_at timestamptz not null,
  counts jsonb not null,
  availability jsonb not null,
  status text not null check (status in ('running','finished','stopped','failed')),
  version bigint not null
);

alter table public.cafe_live_viewers enable row level security;
alter table public.cafe_live_state enable row level security;
revoke all on public.cafe_live_viewers, public.cafe_live_state from public, anon, authenticated;
grant select on public.cafe_live_viewers, public.cafe_live_state to authenticated;
create policy own_site_memberships on public.cafe_live_viewers
  for select to authenticated using (user_id = (select auth.uid()));
create policy read_own_site on public.cafe_live_state
  for select to authenticated using (exists (
    select 1 from public.cafe_live_viewers v
    where v.site_id = cafe_live_state.site_id and v.user_id = (select auth.uid())
  ));
alter publication supabase_realtime add table public.cafe_live_state;

create function cafe_live_private.is_integer(value jsonb, minimum integer)
returns boolean language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(value) = 'number' and value::text ~ '^(0|[1-9][0-9]{0,9})$'
    then (value::text)::bigint between minimum and 2147483647 else false end;
$$;

create function cafe_live_private.timestamp_with_offset(value text)
returns timestamptz language plpgsql stable set search_path = '' as $$
begin
  if value is null or value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$' then
    raise sqlstate 'PT400' using message='Expected an ISO timestamp with timezone';
  end if;
  return value::timestamptz;
end;
$$;

create function cafe_live_private.validate_record(item jsonb)
returns void language plpgsql set search_path = '' as $$
declare
  areas constant text[] := array['room_visible','entrance1_presence','entrance2_presence','queue','cashier',
    'table1','table2','table3','table4','tablehigh','outside_tables_c3','outside_estimate'];
  required constant text[] := array['sequence','kind','frame','observed_at','produced_at','counts','availability'];
  area text;
  reading jsonb;
  reason jsonb;
  kind text := item->>'kind';
begin
  if jsonb_typeof(item) is distinct from 'object' or not item ?& required
     or (item - (required || array['area_id','previous_count'])) <> '{}'
     or not cafe_live_private.is_integer(item->'sequence',1)
     or not cafe_live_private.is_integer(item->'frame',0)
     or kind is null or kind not in ('snapshot','zone_count_changed','availability_changed','segment_finished',
       'run_finished','run_stopped','run_failed')
     or jsonb_typeof(item->'counts') is distinct from 'object'
     or jsonb_typeof(item->'availability') is distinct from 'object'
     or not (item->'counts' ?& areas) or ((item->'counts') - areas) <> '{}'
     or ((item->'availability') - areas) <> '{}' then
    raise sqlstate 'PT400' using message='Invalid record fields or count map';
  end if;
  if item ? 'area_id' and (kind not in ('zone_count_changed','availability_changed')
     or jsonb_typeof(item->'area_id') <> 'string' or not ((item->>'area_id') = any(areas))) then
    raise sqlstate 'PT400' using message='Invalid event area';
  end if;
  if item ? 'previous_count' and (not item ? 'area_id'
     or (item->'previous_count' <> 'null' and not cafe_live_private.is_integer(item->'previous_count',0))) then
    raise sqlstate 'PT400' using message='Invalid previous count';
  end if;
  perform cafe_live_private.timestamp_with_offset(item->>'observed_at');
  perform cafe_live_private.timestamp_with_offset(item->>'produced_at');
  foreach area in array areas loop
    reading := item->'counts'->area;
    reason := item->'availability'->area;
    if reading = 'null' then
      if jsonb_typeof(reason) is distinct from 'string' or item->'availability'->>area !~ '^[a-z][a-z0-9_]{0,47}$' then
        raise sqlstate 'PT400' using message='Unavailable counts require an availability reason';
      end if;
    elsif not cafe_live_private.is_integer(reading,0) or reason is not null then
      raise sqlstate 'PT400' using message='Invalid available count';
    end if;
  end loop;
end;
$$;

create function public.ingest_cafe_v3(envelope jsonb, device_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  fields constant text[] := array['schema_version','site_id','device_id','run_id','run_started_at',
    'session_id','segment_index','clip_id','source','calibration_revision','records'];
  device cafe_live_private.devices%rowtype;
  site text := envelope->>'site_id';
  sender text := envelope->>'device_id';
  run uuid;
  started timestamptz;
  session uuid;
  segment integer;
  clip integer;
  source_name text := envelope->>'source';
  revision text := envelope->>'calibration_revision';
  item jsonb;
  seq integer;
  inserted integer;
  accepted integer := 0;
  duplicates integer := 0;
  newest jsonb;
  arrival timestamptz := clock_timestamp();
begin
  if device_token is null or length(device_token) not between 32 and 256 then
    raise sqlstate 'PT401' using message='Invalid device credential';
  end if;
  select d.* into device from cafe_live_private.devices d
    where d.token_sha256 = encode(sha256(convert_to(device_token,'UTF8')),'hex') and d.enabled;
  if not found then raise sqlstate 'PT401' using message='Invalid device credential'; end if;
  if device.site_id is distinct from site or device.device_id is distinct from sender then
    raise sqlstate 'PT403' using message='Device cannot publish to this site or device ID';
  end if;
  if jsonb_typeof(envelope) is distinct from 'object' or not envelope ?& fields
     or (envelope - fields) <> '{}' or envelope->'schema_version' <> '3'::jsonb
     or octet_length(envelope::text) > 524288
     or not cafe_live_private.is_integer(envelope->'segment_index',0)
     or not cafe_live_private.is_integer(envelope->'clip_id',0)
     or source_name is distinct from 'recorded_cafe_replay' or jsonb_typeof(envelope->'calibration_revision') <> 'string'
     or revision !~ '^[A-Za-z0-9_.-]{1,128}$' or jsonb_typeof(envelope->'records') is distinct from 'array'
     or jsonb_array_length(envelope->'records') not between 1 and 100
     or jsonb_typeof(envelope->'run_id') is distinct from 'string'
     or jsonb_typeof(envelope->'session_id') is distinct from 'string' then
    raise sqlstate 'PT400' using message='Invalid schema v3 envelope';
  end if;
  run := (envelope->>'run_id')::uuid;
  started := cafe_live_private.timestamp_with_offset(envelope->>'run_started_at');
  session := (envelope->>'session_id')::uuid;
  segment := (envelope->>'segment_index')::integer;
  clip := (envelope->>'clip_id')::integer;

  -- Serialize a site's publishers, including retries arriving in a different order.
  perform pg_advisory_xact_lock(hashtextextended('cafe-live-v3/' || site,0));
  insert into cafe_live_private.runs values (site,sender,run,started) on conflict do nothing;
  if not exists (select 1 from cafe_live_private.runs r where
    (r.site_id,r.device_id,r.run_id,r.run_started_at) = (site,sender,run,started)) then
    raise sqlstate 'PT409' using message='Run identity conflict';
  end if;
  insert into cafe_live_private.segments values (site,sender,session,run,segment,clip,source_name,revision)
    on conflict do nothing;
  if not exists (select 1 from cafe_live_private.segments s where
    (s.site_id,s.device_id,s.session_id,s.run_id,s.segment_index,s.clip_id,s.source,s.calibration_revision)
      = (site,sender,session,run,segment,clip,source_name,revision)) then
    raise sqlstate 'PT409' using message='Segment identity conflict';
  end if;

  for item in select value from jsonb_array_elements(envelope->'records') loop
    perform cafe_live_private.validate_record(item);
    seq := (item->>'sequence')::integer;
    insert into cafe_live_private.records values (site,sender,session,seq,item,arrival) on conflict do nothing;
    get diagnostics inserted = row_count;
    if inserted = 0 then
      if not exists (select 1 from cafe_live_private.records r
        where (r.site_id,r.device_id,r.session_id,r.sequence) = (site,sender,session,seq)
          and r.record = item) then
        raise sqlstate 'PT409' using message='Sequence already holds different content';
      end if;
      duplicates := duplicates + 1;
    else
      accepted := accepted + 1;
      if newest is null or seq > (newest->>'sequence')::integer then newest := item; end if;
    end if;
  end loop;

  -- All records carry complete confirmed counts; one notification per committed batch is sufficient.
  if newest is not null then
    insert into public.cafe_live_state as curr
      (site_id,device_id,run_id,run_started_at,session_id,segment_index,clip_id,source,calibration_revision,
       sequence,frame,observed_at,produced_at,received_at,counts,availability,status,version)
    values (site,sender,run,started,session,segment,clip,source_name,revision,(newest->>'sequence')::integer,
      (newest->>'frame')::integer,(newest->>'observed_at')::timestamptz,(newest->>'produced_at')::timestamptz,
      arrival,newest->'counts',newest->'availability',case newest->>'kind' when 'run_finished' then 'finished'
      when 'run_stopped' then 'stopped' when 'run_failed' then 'failed' else 'running' end,1)
    on conflict (site_id) do update set
      (device_id,run_id,run_started_at,session_id,segment_index,clip_id,source,calibration_revision,
       sequence,frame,observed_at,produced_at,received_at,counts,availability,status,version) =
      (excluded.device_id,excluded.run_id,excluded.run_started_at,excluded.session_id,excluded.segment_index,
       excluded.clip_id,excluded.source,excluded.calibration_revision,excluded.sequence,excluded.frame,excluded.observed_at,
       excluded.produced_at,excluded.received_at,excluded.counts,excluded.availability,excluded.status,curr.version+1)
    where (excluded.run_started_at,excluded.run_id,excluded.segment_index,excluded.sequence) >
          (curr.run_started_at,curr.run_id,curr.segment_index,curr.sequence);
  end if;
  return jsonb_build_object('accepted',accepted,'duplicates',duplicates,'session_id',session);
exception when data_exception then
  raise sqlstate 'PT400' using message='Invalid field value in schema v3 envelope';
end;
$$;

revoke all on function public.ingest_cafe_v3(jsonb,text) from public, anon, authenticated;
grant execute on function public.ingest_cafe_v3(jsonb,text) to anon;
notify pgrst, 'reload schema';
commit;
