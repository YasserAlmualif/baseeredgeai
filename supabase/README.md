# Café live delivery

## Contact form email

The existing `submit_cafe_inquiry` form RPC saves the inquiry and queues one email to `harante@baseeredgeai.tech` in the same transaction. The private worker sends plain text through Namecheap using the same mailbox and sets the visitor’s email for replies. The scheduler checks for pending deliveries every minute. The mailbox owner can forward these inquiries manually or use a Namecheap filter matching the subject prefix `Website contact inquiry #`.

Set the mailbox’s Namecheap mail app password as the Supabase Edge Function secret `CONTACT_SMTP_PASSWORD`. The function reads it at runtime. The database stores a separate random dispatch credential in Vault as `contact_mail_dispatch_token`, shared with the worker via the Edge Function secret `CONTACT_MAIL_DISPATCH_TOKEN`.

The `contact_mail_private.deliveries` table tracks each recipient separately. `accepted_at` records Namecheap’s SMTP acceptance. Pending deliveries retry with backoff. An authorized POST to `contact-inquiry-mail?check=smtp` with the dispatch token in `X-Dispatch-Token` verifies connectivity and mailbox authentication without sending a message. The transaction in `supabase/tests/contact_email.sql` checks queue creation, permissions, leases and retries, then rolls back.

## Café replay deployment

The hosted project already has three legacy migrations for replay and website inquiries. Use a private deployment working directory with the CLI linked to the intended project. Run `supabase migration list` there and reconcile it with the hosted history before applying v3. If those earlier migrations are missing locally, use `supabase migration fetch` in the private directory, then copy this repository's v3 migration, config and function into it. Keep legacy SQL in the private working directory because it can include access-code configuration.

Run a dry run and check that only the new v3 migration is pending before deploying.

```sh
supabase db push --dry-run
supabase db push
supabase functions deploy ingest-occupancy --no-verify-jwt
```

Use the linked project for the intended environment. The migration creates a private device registry, runs, clip sessions and immutable records. The public current-state table is readable by authenticated members of its site and is included in the Realtime publication. The existing replay archive and contact form use their original tables and functions.

## Provision the device and a viewer

Generate a unique random credential of at least 32 random bytes, encode it as a text token, and store the token in the protected worker configuration. Compute the lowercase SHA-256 hex digest over the exact UTF-8 token with no trailing newline. Run these statements with a database administrator account, replacing the placeholders. Use the digest in SQL and the token on the device.

```sql
insert into cafe_live_private.devices (site_id, device_id, token_sha256)
values ('cafe-demo', 'pi5-01', '<64 lowercase hex characters>');

insert into public.cafe_live_viewers (site_id, user_id)
values ('cafe-demo', '<existing viewer auth.users UUID>')
on conflict do nothing;
```

To rotate the device credential, update its digest and install the matching token on the Pi. Setting `enabled = false` on the device row suspends ingestion. Deleting a membership revokes that user's site access.

### Live Demo Webcam

The USB webcam uses the same site membership and physical snapshot API with its own registered device ID, `pi5-01-webcam`. On the Pi, its private credential and retry queue live in `~/operator_demo/cloud/webcam/`. Provision that device with its own token and store its SHA-256 digest in the device registry. The RTSP visit uses `pi5-01`. The website filters current counts, history charts and doorway activity by the selected device. Starting **Live Webcam** in the operator dashboard publishes a snapshot about every ten seconds and a final snapshot on stop. Each snapshot contains counts and timestamps. Preview images stay on the operator LAN.

Only designated webcam operators can clear the USB webcam's history from Live Demo Webcam. A database administrator can grant this to an existing site member by adding their `(site_id, user_id)` to `cafe_live_private.webcam_operators`. The button clears the webcam's stored snapshots, latest reading, charts and doorway history. The Pi can continue uploading new observations.

## Device and website interfaces

POST the v3 envelope to `/functions/v1/ingest-occupancy` with `Content-Type: application/json`, the project's publishable `apikey`, and `X-Device-Token`. The equivalent Data API route is `/rest/v1/rpc/ingest_cafe_v3` with the publishable `apikey`, JSON content type, and body `{"envelope":{...},"device_token":"..."}`. Both routes execute the same transaction. A success response contains `session_id`, the number of newly `accepted` records and the number of identical `duplicates`. A conflict returns HTTP 409 and rolls back the whole batch. Preserve that batch for diagnosis.

Every record in a session has a positive sequence and carries all twelve confirmed counts. Use a JSON null plus an availability reason for each unavailable field. `observed_at` is the source time, `produced_at` is the Pi wall clock, and `received_at` is assigned in PostgreSQL. The first accepted record in a newer run or segment can advance the live view. Delayed records remain in history. The site row's `version` increases only when its displayed state advances.

After authentication, fetch and subscribe to `public.cafe_live_state` for the selected site ID. On subscription or reconnection, refetch the state and apply only higher versions. Use `produced_at` to distinguish delayed replay uploads from new readings, and `received_at` to show when the database received the displayed state.

## Doorway crossings

Camera 1 also reports confirmed doorway crossings. Its gate follows one track from entrance 1 to entrance 2 for an entry and in reverse for an exit. Current producers add `entered` and `exited` to the count map. These are observed totals since the operator started this run, carried across playlist clips. Each `doorway_crossing` stores its direction, destination frame and source timestamp in `crossing_frame` and `crossed_at`. The record’s ordinary frame and observation time correspond to confirmation. Each physical track stays local to the Pi. The same record sequence on retry represents the same event. Older producers and saved runs have occupancy-only records and the website displays their directional totals as unavailable.

## Database checks

Run `supabase/tests/cafe_live.sql` with an administrator connection to a disposable migrated database. The script exercises the actual `anon` and `authenticated` roles, two clip baselines, doorway events, retries, conflicts, delayed events, terminal state, and site isolation. The test transaction rolls back.
