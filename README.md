# Study Duel

Study Duel is a private two-person study tracker built with HTML, CSS, and vanilla JavaScript. Supabase provides authentication, PostgreSQL, and Realtime. The static app remains deployable from the repository root on GitHub Pages; there is no frontend build step.

## Configure the browser app

Edit `config.js` with the Supabase project URL and **publishable** key. The publishable key is intended for frontend use when Row Level Security protects the data. Never put a Supabase secret/service-role key or a VAPID private key in this file.

After creating the server VAPID key pair in the push setup below, copy only its public key into `STUDY_DUEL_CONFIG.vapidPublicKey` in `config.js`.

## Database setup

The existing app expects `duel_members`, `study_sessions`, and `study_intervals`. Add Ishan and Ruhanika's Auth user IDs to `duel_members`. Keep RLS enabled on those tables and preserve the existing policies.

The migrations under `supabase/migrations/` must be applied in order. Before applying them to an existing project, check the linked project's migration history and resolve any duplicate active sessions/open intervals:

```bash
supabase login
supabase link --project-ref <PROJECT_REF>
supabase migration list --linked
supabase db push
```

The first migration adds uniqueness constraints and the database clock function. The second adds per-device push subscriptions, transition events, idempotent delivery claims, and asynchronous dispatch through Vault and `pg_net`. The third adds atomic Start/Pause/Resume/Stop RPCs, blocks direct browser writes to timer tables, and emits notifications only when exactly two duel members are configured. It preserves existing session and interval rows.

After the third migration, browser timer mutations must use the new RPC functions. Authenticated users retain the existing read access, while direct INSERT/UPDATE/DELETE access to `study_sessions` and `study_intervals` is revoked to prevent non-atomic REST writes. Service-role access is not changed.

The existing RLS policies must allow both duel members to read the shared session and interval rows. Realtime follows those policies. This repository does not contain the original table/RLS setup SQL, and the live Supabase schema has not been inspected here.

## Timer and synchronization

- Start creates a running session and an open interval.
- Pause closes the interval and leaves the session paused; resume opens another interval in that same session.
- Stop completes the session and retains its intervals.
- Daily totals and history use Asia/Kolkata day boundaries. A running interval crossing midnight is split between the two days.
- Both participants' scoreboard totals tick locally from their persisted open interval. The app does not write to the database every second.
- Start, pause, resume, and stop execute in one PostgreSQL transaction each. The database clock supplies transition timestamps; the browser checks the clock RPC first and blocks a timer action if that check fails.
- Realtime announces state transitions. Foreground, `pageshow`, and network recovery refresh the saved state; a disconnected channel retries with capped exponential backoff and jitter.
- Dashboard fetches are serialized and only the newest successful fetch can replace the displayed/cached state.
- After a successful sync, a per-account browser snapshot supports read-only offline display and lets an active timer catch up after reopening. Sign-out clears that snapshot.
- Timer actions require a network connection. Offline start/pause/resume/stop actions are not queued and are not shown as saved. An already-running interval continues to accrue from its persisted timestamp and catches up when the app returns online.

## Push notification setup

Push notifications are server-sent Web Push messages. They are sent only to the other participant when a real interval starts or a running interval is paused. There are no 4-hour/8-hour or elapsed-time notifications. A per-device delivery claim suppresses concurrent/replayed sends, and the stable notification tag helps collapse a replay. Delivery is still at least once: if a push service accepts a message but the response or subsequent database update is lost, a retry after the stale-claim timeout can send it again.

### 1. Generate VAPID keys and a webhook secret

Run the Web Push key generator locally:

```bash
npx --yes web-push@3.6.7 generate-vapid-keys
openssl rand -hex 32
```

Keep the private VAPID key and generated webhook secret out of the repository. Copy the VAPID public key to `config.js`. Do not commit a `.env` file containing secrets.

### 2. Set Edge Function secrets and deploy

Link the project as above, then set these values in Supabase Edge Function Secrets (or with the CLI):

- `VAPID_PUBLIC_KEY` — generated public VAPID key
- `VAPID_PRIVATE_KEY` — generated private VAPID key
- `VAPID_SUBJECT` — an owner-provided contact URI, such as `mailto:<OWNER_EMAIL>`
- `STUDY_DUEL_WEBHOOK_SECRET` — the random value from `openssl rand -hex 32`

Supabase supplies the function's project URL and service secret at runtime. Do not add those secrets to frontend config.

CLI example (replace placeholders locally; don't commit a populated secrets file):

```bash
supabase secrets set --project-ref <PROJECT_REF> \
  VAPID_PUBLIC_KEY='<GENERATED_PUBLIC_KEY>' \
  VAPID_PRIVATE_KEY='<GENERATED_PRIVATE_KEY>' \
  VAPID_SUBJECT='mailto:<OWNER_EMAIL>' \
  STUDY_DUEL_WEBHOOK_SECRET='<GENERATED_RANDOM_SECRET>'

supabase functions deploy send-study-notification --project-ref <PROJECT_REF>
```

The function disables platform JWT verification because it is called by a database webhook. It validates the separate `x-study-duel-webhook-secret` header before it reads the event or sends anything.

### 3. Configure Vault dispatch and apply the migrations

The migration installs a PostgreSQL trigger that submits each event to the Edge Function through `pg_net`. It reads its URL and headers from Vault so secrets are not embedded in the function definition. In Supabase SQL Editor, create these Vault secrets before the push migration is applied (replace every placeholder locally):

```sql
select vault.create_secret(
  'https://<PROJECT_REF>.supabase.co/functions/v1/send-study-notification',
  'study_duel_push_function_url'
);
select vault.create_secret('<SUPABASE_PUBLISHABLE_KEY>', 'study_duel_push_publishable_key');
select vault.create_secret('<GENERATED_RANDOM_SECRET>', 'study_duel_push_webhook_secret');
```

If the migrations have not been applied yet, set the Vault secrets after the Edge Function is deployed and before running `supabase db push`. The Supabase project must have the Vault and `pg_net` extensions available. The database trigger catches dispatch errors so they do not roll back a timer update; check the database logs if notifications do not arrive. Do not also create a Dashboard Database Webhook for this table, since the migration already dispatches its inserts.

The database trigger creates events from successful interval inserts and pauses only, and only while exactly two rows are configured in `duel_members`. The function checks current membership again before sending. It does not accept an actor or recipient ID from the browser. Push endpoints are resolved and validated by the function's HTTPS agent; the validated public IP address is pinned to the outbound TLS request to reject private destinations and DNS rebinding.

### 4. Enable on Android Chrome

Open the HTTPS GitHub Pages site (or localhost for development), sign in, and use **Enable notifications** on each device that should receive partner alerts. The app explains the purpose before requesting browser permission. If permission is denied, change it in the browser/site settings; the app will not keep prompting.

The service worker displays push notifications and opens/focuses the app within the `/Study-Duel/` path when one is tapped. Each device can disable its own subscription. Signing out removes that device's subscription.

For a failed delivery, use the same webhook header and replay the existing event ID; sent device deliveries are skipped:

```bash
curl --request POST 'https://<PROJECT_REF>.supabase.co/functions/v1/send-study-notification' \
  --header 'Content-Type: application/json' \
  --header 'apikey: <SUPABASE_PUBLISHABLE_KEY>' \
  --header 'x-study-duel-webhook-secret: <GENERATED_RANDOM_SECRET>' \
  --data '{"type":"RETRY","schema":"public","table":"study_duel_notification_events","record":{"id":"<EVENT_UUID>"}}'
```

This is a manual retry path. A successful push send is not proof that the operating system displayed it; test delivery with the installed PWA on both phones.

## Run locally

Serve from the repository directory so the service worker and `/Study-Duel/`-relative paths work:

```bash
python3 -m http.server 8000
```

Open `http://localhost:8000`. Supabase Edge Function local testing requires the Supabase CLI and Docker:

```bash
supabase start
supabase functions serve send-study-notification --env-file supabase/functions/.env
```

Keep `supabase/functions/.env` local and untracked. It needs the same four owner-provided secrets above. The app's `config.js` also needs its browser Supabase settings and public VAPID key.

## GitHub Pages deployment

1. Check migration history and existing duplicate active sessions/open intervals. Deploy the function, configure its Edge Function secrets, add the three Vault secrets, then apply all migrations in order. The third migration revokes direct authenticated INSERT/UPDATE/DELETE access on timer tables; other clients that write those tables must be updated to use the RPCs. Coordinate the migration and static-site update: older open tabs will receive permission errors for timer changes until they reload the new app.
2. Set the public VAPID key in `config.js`.
3. Commit and push the static app, `supabase/` migrations/function/config, and documentation to `main`.
4. In GitHub → **Settings → Pages**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`.
5. Open the published `/Study-Duel/` URL over HTTPS, sign in on both devices, enable notifications on each device, and test start/pause transitions.

The service worker uses network-first for HTML and cache-first for same-origin static assets. Bump its cache version when app assets change. It also caches only the static Supabase SDK script from the CDN so the app can reopen offline; Supabase API/auth requests are not intercepted or cached.

## Verification checklist

Automated local checks available in this repository:

```bash
node --check app.js
node --check sw.js
node --experimental-strip-types --check supabase/functions/send-study-notification/index.ts
git diff --check
```

Manual testing on two Android Chrome devices is still required for Realtime recovery, app-close timer catch-up, Web Push delivery, browser permission behavior, notification clicks, and midnight rollover. Offline actions are intentionally unsupported; they report that the change wasn't saved.
