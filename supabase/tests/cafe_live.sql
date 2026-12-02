-- Run as the local test database owner after applying migrations. Every test rolls back.
begin;

insert into cafe_live_private.devices (site_id, device_id, token_sha256)
values ('cafe-test','test-pi', encode(sha256(convert_to(repeat('x',40),'UTF8')),'hex'));

create function pg_temp.batch(clip integer, segment integer, session_id uuid)
returns jsonb language sql as $$
  select jsonb_build_object(
    'schema_version',3,'site_id','cafe-test','device_id','test-pi',
    'run_id','3be41b5b-7cc9-4607-a2d0-c0c733281800','run_started_at','2026-12-02T08:00:00Z',
    'session_id',session_id,'segment_index',segment,'clip_id',clip,'source','recorded_cafe_replay',
    'calibration_revision','2ca8839cbd2423daf977c76d466ed52e6fd86cf2bebb15c273d8a3dd7c353472',
    'records',jsonb_build_array(jsonb_build_object(
      'sequence',1,'kind','snapshot','frame',0,
      'observed_at','2026-12-01T19:00:00+03:00','produced_at','2026-12-02T08:00:01Z',
      'counts',jsonb_build_object('room_visible',12,'entrance1_presence',0,'entrance2_presence',0,'queue',0,
        'cashier',1,'table1',4,'table2',1,'table3',3,'table4',1,'tablehigh',case when clip=200 then 1 end,
        'outside_tables_c3',case when clip=200 then 0 else 1 end,'outside_estimate',case when clip=200 then 1 end),
      'availability',case when clip=200 then '{}'::jsonb
        else '{"tablehigh":"out_of_view","outside_estimate":"unavailable_estimate"}'::jsonb end)));
$$;

create function pg_temp.expect_rejection(batch jsonb, token text, expected text)
returns void language plpgsql as $$
begin
  begin
    perform public.ingest_cafe_v3(batch,token);
  exception when others then
    if sqlstate = expected then return; end if;
    raise;
  end;
  raise exception 'Expected a % rejection', expected;
end;
$$;

set local role anon;
do $$
declare
  token text := repeat('x',40);
  first_session uuid := 'fac38e79-d90d-459b-b092-1bc7fd787186';
  second_session uuid := '29c13a3b-0cde-4b4e-8b9d-0e88140aedf0';
  a jsonb := pg_temp.batch(3,0,first_session);
  b jsonb := pg_temp.batch(200,1,second_session);
  rec jsonb := a#>'{records,0}';
  ack jsonb;
  changed jsonb;
begin
  perform pg_temp.expect_rejection(a, repeat('y',40), 'PT401');
  perform pg_temp.expect_rejection(a || '{"site_id":"somewhere-else"}', token, 'PT403');
  perform pg_temp.expect_rejection(a || '{"device_id":"other"}',token,'PT403');
  perform pg_temp.expect_rejection(a || '{"diagnostic_image":"unwanted"}',token,'PT400');
  perform pg_temp.expect_rejection(a || '{"records":[]}',token,'PT400');
  perform pg_temp.expect_rejection(jsonb_set(a,'{records,0,counts,queue}','-1'),token,'PT400');
  perform pg_temp.expect_rejection(jsonb_set(a,'{records,0,availability}','{}'),token,'PT400');
  perform pg_temp.expect_rejection(jsonb_set(a,'{records,0,produced_at}','"2026-12-01"'),token,'PT400');
  ack := public.ingest_cafe_v3(a,token);
  assert ack = jsonb_build_object('session_id',first_session,'accepted',1,'duplicates',0);
  assert public.ingest_cafe_v3(a,token)->>'duplicates' = '1';
  perform pg_temp.expect_rejection(a || '{"calibration_revision":"another-revision"}',token,'PT409');
  perform pg_temp.expect_rejection(b || '{"segment_index":0}',token,'PT409');
  perform pg_temp.expect_rejection(a || '{"run_started_at":"2027-01-01T00:00:00Z"}',token,'PT409');

  -- A conflict after a genuinely new record rolls back both history and current state.
  changed := jsonb_set(rec,'{counts,table1}','3');
  perform pg_temp.expect_rejection(a || jsonb_build_object('records',jsonb_build_array(
    rec || '{"sequence":2}', changed)),token,'PT409');
  ack := public.ingest_cafe_v3(a || jsonb_build_object('records',jsonb_build_array(
    changed || '{"sequence":2,"kind":"zone_count_changed","area_id":"table1","previous_count":4}')),token);
  assert ack->>'accepted' = '1';

  -- Clip 200 can arrive terminal-first, then receive its baseline from an older upload.
  perform public.ingest_cafe_v3(b || jsonb_build_object('records',jsonb_build_array(
    (b#>'{records,0}') || '{"sequence":2,"kind":"run_finished"}')),token);
  perform public.ingest_cafe_v3(b,token);
  perform public.ingest_cafe_v3(a || jsonb_build_object('records',jsonb_build_array(
    rec || '{"sequence":3,"kind":"segment_finished"}')),token);
  -- A completely separate run that started earlier must also stay historical.
  perform public.ingest_cafe_v3(b || '{"run_id":"08772c68-1b13-4e34-9940-ae2dd81c34ca",
    "run_started_at":"2026-12-02T07:59:00Z","session_id":"fd07ba2c-9370-4c37-817c-cb1c96c6c90b"}',token);
end;
$$;
reset role;

do $$
declare
  current_reading public.cafe_live_state%rowtype;
begin
  select * into strict current_reading from public.cafe_live_state where site_id='cafe-test';
  assert current_reading.clip_id=200 and current_reading.sequence=2 and current_reading.status='finished';
  assert current_reading.counts->>'tablehigh'='1' and current_reading.counts->>'outside_estimate'='1';
  assert current_reading.version=3;
  assert (select count(*) from cafe_live_private.records where site_id='cafe-test')=6;
  assert not has_table_privilege('anon','public.cafe_live_state','select');
  assert not has_schema_privilege('authenticated','cafe_live_private','usage');
  assert not has_table_privilege('authenticated','public.cafe_live_viewers','insert');
  assert not has_table_privilege('authenticated','public.cafe_live_state','update');
end;
$$;

insert into auth.users(id) values ('67a31199-e644-4493-9c6c-f27742e80000');
insert into public.cafe_live_viewers values ('cafe-test','67a31199-e644-4493-9c6c-f27742e80000');
set local role authenticated;
select set_config('request.jwt.claim.sub','67a31199-e644-4493-9c6c-f27742e80000',true);
do $$ begin
  assert exists(select 1 from public.cafe_live_state where site_id='cafe-test');
end $$;
select set_config('request.jwt.claim.sub','4e270a88-4a0f-4be5-b255-393ca69ba834',true);
do $$ begin
  assert not exists(select 1 from public.cafe_live_state where site_id='cafe-test');
  assert not exists(select 1 from public.cafe_live_viewers where site_id='cafe-test');
end $$;
reset role;
set local role anon;
do $$
declare
  batch jsonb := pg_temp.batch(332,0,'e2a63925-1786-43a3-ac0c-a28bbc7c9b3e')
    || '{"run_id":"3041c47a-6fec-4862-a48d-b0b88bd7e745","run_started_at":"2026-12-02T11:00:00Z"}';
  baseline jsonb := batch#>'{records,0}';
  crossed jsonb;
  duplicate jsonb;
begin
  baseline := jsonb_set(baseline,'{counts}',(baseline->'counts') || '{"entered":0,"exited":0}');
  crossed := jsonb_set(baseline,'{counts,entered}','1') || '{"sequence":2,"kind":"doorway_crossing",
    "frame":12,"direction":"entry","crossing_frame":6,"crossed_at":"2026-12-01T19:00:00.200+03:00",
    "observed_at":"2026-12-01T19:00:00.400+03:00"}';
  batch := batch || jsonb_build_object('records',jsonb_build_array(baseline,crossed));
  assert public.ingest_cafe_v3(batch,repeat('x',40))->>'accepted' = '2';
  duplicate := public.ingest_cafe_v3(batch,repeat('x',40));
  assert duplicate->>'duplicates' = '2';
  perform pg_temp.expect_rejection(jsonb_set(batch,'{records,1,direction}','"other"'),repeat('x',40),'PT400');
  perform pg_temp.expect_rejection(jsonb_set(batch,'{records,1,crossing_frame}','18'),repeat('x',40),'PT400');
  perform pg_temp.expect_rejection(jsonb_set(batch,'{records,1,track_id}','12'),repeat('x',40),'PT400');
  perform pg_temp.expect_rejection(batch #- '{records,1,counts,exited}',repeat('x',40),'PT400');
end;
$$;
reset role;
rollback;
