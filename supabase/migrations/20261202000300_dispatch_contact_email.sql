create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

alter table contact_mail_private.deliveries add column lease_token uuid;

create function public.claim_contact_email()
returns table (inquiry_id text, recipient text, lease_token uuid, sender_name text, reply_email text, message text)
language sql security definer set search_path = '' as $$
  with due as (
    select d.inquiry_id, d.recipient from contact_mail_private.deliveries d
    where d.accepted_at is null and d.available_at <= now()
    order by d.available_at, d.inquiry_id, d.recipient
    limit 1 for update skip locked
  ), leased as (
    update contact_mail_private.deliveries d
    set lease_token = gen_random_uuid(), available_at = now() + interval '4 minutes', attempts = attempts + 1
    from due where (d.inquiry_id, d.recipient) = (due.inquiry_id, due.recipient)
    returning d.inquiry_id, d.recipient, d.lease_token
  )
  select l.inquiry_id::text, l.recipient, l.lease_token, i.sender_name, i.reply_email, i.message
  from leased l join public.cafe_contact_inquiries i on i.id = l.inquiry_id;
$$;

create function public.finish_contact_email(p_inquiry_id bigint, p_recipient text, p_lease_token uuid, p_error text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_error is not null and p_error not in ('smtp_auth', 'smtp_failure') then
    raise exception 'Invalid delivery result';
  end if;
  update contact_mail_private.deliveries d
  set accepted_at = case when p_error is null then now() end,
      available_at = case when p_error is null then 'infinity'::timestamptz
        else now() + make_interval(mins => least(60, 1 << least(d.attempts, 6))) end,
      lease_token = null, last_error = p_error
  where d.inquiry_id = p_inquiry_id and d.recipient = p_recipient
    and d.lease_token = p_lease_token and d.accepted_at is null;
  return found;
end;
$$;
revoke all on function public.claim_contact_email(), public.finish_contact_email(bigint,text,uuid,text)
  from public, anon, authenticated;
grant execute on function public.claim_contact_email(), public.finish_contact_email(bigint,text,uuid,text)
  to service_role;

create function contact_mail_private.dispatch_due() returns void
language plpgsql security definer set search_path = '' as $$
declare dispatch_token text;
begin
  if not exists (select 1 from contact_mail_private.deliveries where accepted_at is null and available_at <= now()) then
    return;
  end if;
  select decrypted_secret into dispatch_token from vault.decrypted_secrets where name = 'contact_mail_dispatch_token';
  if dispatch_token is null then return; end if;
  perform net.http_post(
    url := 'https://dvaldagcmheqhzkrzozv.supabase.co/functions/v1/contact-inquiry-mail',
    headers := jsonb_build_object('Content-Type','application/json','X-Dispatch-Token',dispatch_token),
    body := '{}'::jsonb, timeout_milliseconds := 90000
  );
end;
$$;
revoke all on function contact_mail_private.dispatch_due() from public, anon, authenticated;
select cron.schedule('dispatch-contact-inquiry-email', '* * * * *', 'select contact_mail_private.dispatch_due()');
