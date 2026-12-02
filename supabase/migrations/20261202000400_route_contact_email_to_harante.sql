begin;
-- Let in-flight inserts finish before switching the existing trigger's destination.
lock table public.cafe_contact_inquiries in share row exclusive mode;

create or replace function contact_mail_private.queue_inquiry() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into contact_mail_private.deliveries (inquiry_id, recipient)
    values (new.id, 'harante@baseeredgeai.tech');
  return new;
end;
$$;

-- Keep historical rows. The mailbox handles forwarding to teammates from now on.
update contact_mail_private.deliveries
  set available_at = 'infinity', lease_token = null, last_error = 'forward_via_harante'
  where recipient <> 'harante@baseeredgeai.tech' and accepted_at is null;
commit;
