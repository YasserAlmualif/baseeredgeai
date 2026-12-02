begin;
set local role anon;
select public.submit_cafe_inquiry('Contact mail check', 'contact-check@example.invalid', 'Rolled-back delivery check');
reset role;

do $$
declare
  test_id bigint := currval(pg_get_serial_sequence('public.cafe_contact_inquiries','id'));
  delivery record;
  actual_recipients text[];
begin
  select array_agg(recipient order by recipient) into actual_recipients
    from contact_mail_private.deliveries where inquiry_id = test_id;
  if actual_recipients is distinct from array['harante@baseeredgeai.tech'] then
    raise exception 'Expected exactly one delivery to the contact mailbox';
  end if;
  if has_function_privilege('anon', 'public.claim_contact_email()', 'execute')
     or has_function_privilege('authenticated', 'public.finish_contact_email(bigint,text,uuid,text)', 'execute') then
    raise exception 'Mail delivery is accessible to a website visitor';
  end if;
  update contact_mail_private.deliveries set available_at = '-infinity' where inquiry_id = test_id;
  select * into strict delivery from public.claim_contact_email();
  if delivery.inquiry_id::bigint <> test_id or delivery.recipient <> 'harante@baseeredgeai.tech'
     or delivery.reply_email <> 'contact-check@example.invalid' then
    raise exception 'Incorrect contact delivery';
  end if;
  if public.finish_contact_email(test_id, delivery.recipient, gen_random_uuid(), null) then
    raise exception 'An unrelated lease cannot acknowledge a message';
  end if;
  if not public.finish_contact_email(test_id, delivery.recipient, delivery.lease_token, 'smtp_failure') then
    raise exception 'Valid failure acknowledgement was lost';
  end if;
  if not exists (select 1 from contact_mail_private.deliveries where inquiry_id = test_id and
       last_error = 'smtp_failure' and available_at > now() and lease_token is null) then
    raise exception 'Failed delivery was not scheduled for retry';
  end if;
  update contact_mail_private.deliveries set available_at = '-infinity' where inquiry_id = test_id;
  select * into strict delivery from public.claim_contact_email();
  if delivery.inquiry_id::bigint <> test_id or
     not public.finish_contact_email(test_id, delivery.recipient, delivery.lease_token, null) then
    raise exception 'Retried delivery was not acknowledged';
  end if;
  if (select count(*) from contact_mail_private.deliveries where inquiry_id = test_id and accepted_at is not null) <> 1 then
    raise exception 'Expected one accepted message';
  end if;
end;
$$;
rollback;
