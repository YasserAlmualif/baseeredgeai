-- Add the Pi-confirmed shop total to the existing authenticated snapshot.
alter table public.physical_camera_state add column shop jsonb;
alter table cafe_live_private.physical_history add column shop jsonb;

create or replace function public.ingest_physical_v1(envelope jsonb, device_token text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  dev cafe_live_private.devices%rowtype;
  cam record; zone record;
  shop jsonb := nullif(envelope->'shop','null'::jsonb);
  started timestamptz; observed timestamptz; stream uuid; seq bigint;
  fields text[] := array['run_id','started_at','sequence','observed_at','status','cameras'];
begin
  select * into dev from cafe_live_private.devices d where d.enabled
    and length(device_token) between 32 and 256
    and d.token_sha256=encode(sha256(convert_to(device_token,'UTF8')),'hex');
  if not found then raise sqlstate 'PT401' using message='Device authentication failed'; end if;
  if jsonb_typeof(envelope) is distinct from 'object' or not(envelope ?& fields)
     or (envelope-fields-'shop') <> '{}'::jsonb or octet_length(envelope::text)>65536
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
  if shop is not null then
    if jsonb_typeof(shop) <> 'object' or not (shop ?& array['total','raw_total','hold_seconds','missing'])
       or shop-array['total','raw_total','hold_seconds','missing'] <> '{}'::jsonb
       or shop->'hold_seconds' <> '2'::jsonb or jsonb_typeof(shop->'missing') <> 'array'
       or (shop->'total' <> 'null' and not cafe_live_private.is_integer(shop->'total',0))
       or (shop->'raw_total' <> 'null' and not cafe_live_private.is_integer(shop->'raw_total',0))
       or (shop->'total' = 'null') <> (shop->'raw_total' = 'null') then
      raise sqlstate 'PT400' using message='Invalid shop reading';
    end if;
    if (shop->>'total')::bigint < (shop->>'raw_total')::bigint
       or exists (select 1 from jsonb_array_elements(shop->'missing') as x(id)
                  where not cafe_live_private.is_integer(id,1)
                     or not ((envelope->'cameras') ? (id::text)))
       or (select count(distinct id) from jsonb_array_elements(shop->'missing') as x(id))
            <> jsonb_array_length(shop->'missing') then
      raise sqlstate 'PT400' using message='Invalid shop coverage or count';
    end if;
  end if;
  insert into cafe_live_private.physical_history
    (site_id,device_id,run_id,sequence,observed_at,status,cameras,shop) values
    (dev.site_id,dev.device_id,stream,seq,observed,envelope->>'status',envelope->'cameras',shop)
    on conflict do nothing;
  if found then
    insert into public.physical_camera_state as s
      (site_id,device_id,run_id,started_at,sequence,observed_at,status,cameras,shop)
      values (dev.site_id,dev.device_id,stream,started,seq,observed,envelope->>'status',envelope->'cameras',shop)
      on conflict(site_id,device_id) do update set
        run_id=excluded.run_id, started_at=excluded.started_at, sequence=excluded.sequence, observed_at=excluded.observed_at,
        received_at=clock_timestamp(), status=excluded.status, cameras=excluded.cameras, shop=excluded.shop
      where (excluded.started_at,excluded.run_id,excluded.sequence)>(s.started_at,s.run_id,s.sequence);
  end if;
  return jsonb_build_object('run_id',stream,'sequence',seq);
end $$;
