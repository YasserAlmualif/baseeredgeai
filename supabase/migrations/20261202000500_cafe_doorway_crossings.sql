-- Keep archived occupancy-only records readable and retryable through the same RPC.
begin;
alter function cafe_live_private.validate_record(jsonb) rename to validate_occupancy_record;

create function cafe_live_private.validate_record(item jsonb)
returns void language plpgsql set search_path = '' as $$
declare
  keys constant text[] := array['entered', 'exited'];
  counts jsonb := item->'counts';
  reasons jsonb := item->'availability';
  original jsonb := item;
  key text;
  is_crossing boolean := item->>'kind' = 'doorway_crossing';
begin
  if counts ?| keys then
    if not (counts ?& keys) then
      raise sqlstate 'PT400' using message='Both doorway totals are required';
    end if;
    foreach key in array keys loop
      if counts->key = 'null' then
        if jsonb_typeof(reasons->key) is distinct from 'string'
           or (reasons->>key) not in ('missing_frame','unconfirmed_calibration','out_of_view') then
          raise sqlstate 'PT400' using message='Unknown doorway total requires a coverage reason';
        end if;
      elsif not cafe_live_private.is_integer(counts->key,0) or reasons ? key then
        raise sqlstate 'PT400' using message='Invalid doorway total';
      end if;
    end loop;
    original := jsonb_set(jsonb_set(original,'{counts}',counts - keys),'{availability}',reasons - keys);
  end if;
  if is_crossing then
    if not (item ?& array['direction','crossing_frame','crossed_at'])
       or jsonb_typeof(item->'direction') is distinct from 'string'
       or (item->>'direction') not in ('entry','exit')
       or not cafe_live_private.is_integer(counts->'entered',0)
       or not cafe_live_private.is_integer(counts->'exited',0)
       or not cafe_live_private.is_integer(counts->(case item->>'direction' when 'entry' then 'entered' else 'exited' end),1)
       or not cafe_live_private.is_integer(item->'crossing_frame',0)
       or not cafe_live_private.is_integer(item->'frame',0)
       or (item->>'crossing_frame')::integer > (item->>'frame')::integer then
      raise sqlstate 'PT400' using message='Invalid confirmed doorway crossing';
    end if;
    if cafe_live_private.timestamp_with_offset(item->>'crossed_at') >
       cafe_live_private.timestamp_with_offset(item->>'observed_at') then
      raise sqlstate 'PT400' using message='Crossing occurs after confirmation';
    end if;
    -- Validate the remaining full-state fields with the original occupancy rules.
    original := (original - array['direction','crossing_frame','crossed_at']) || '{"kind":"snapshot"}';
  end if;
  perform cafe_live_private.validate_occupancy_record(original);
end;
$$;
notify pgrst, 'reload schema';
commit;
