-- Every newly accepted inquiry gets a separate delivery record for each team inbox.
create schema contact_mail_private;
revoke all on schema contact_mail_private from public, anon, authenticated;

create table contact_mail_private.deliveries (
  inquiry_id bigint not null references public.cafe_contact_inquiries(id) on delete cascade,
  recipient text not null,
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  accepted_at timestamptz,
  last_error text,
  primary key (inquiry_id, recipient)
);
create index deliveries_due on contact_mail_private.deliveries (available_at, inquiry_id)
  where accepted_at is null;
revoke all on contact_mail_private.deliveries from public, anon, authenticated;

create function contact_mail_private.queue_inquiry() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into contact_mail_private.deliveries (inquiry_id, recipient) values
    (new.id, 'harante@baseeredgeai.tech'),
    (new.id, 'yali@baseeredgeai.tech'),
    (new.id, 'yhasan@baseeredgeai.tech');
  return new;
end;
$$;
revoke all on function contact_mail_private.queue_inquiry() from public, anon, authenticated;
create trigger enqueue_team_email after insert on public.cafe_contact_inquiries
  for each row execute function contact_mail_private.queue_inquiry();
