# Study Duel — plain HTML, CSS and JavaScript + Supabase

No React, Vite, npm, build step or application server required.

## 1. Configure Supabase

Open `config.js` and replace the two placeholders:

- `url`: Supabase Project URL
- `publishableKey`: Supabase publishable key

Find both in Supabase → Project Settings → API Keys. Use the **publishable** key (`sb_publishable_...`) or legacy anon key. Never use a secret key or `service_role` key in browser code.

## 2. Database setup

The project expects these tables and policies to exist:

- `duel_members`
- `study_sessions`
- `study_intervals`

Run the database SQL setup provided during the Study Duel setup. Add the two Auth user IDs to `duel_members` with display names `Ishan` and `Ruhanika`.

Then run [`supabase/migrations/20261127000000_prevent_duplicate_active_study.sql`](supabase/migrations/20261127000000_prevent_duplicate_active_study.sql) in the Supabase SQL Editor. It adds database constraints so one user cannot have multiple active sessions or open intervals, including when two tabs submit at nearly the same time. Resolve any existing duplicate active sessions or open intervals before applying it.

## 3. Authentication

Both users sign in with their existing email and password. Supabase Auth persists the session in that browser, so they generally won't need to sign in again on each visit.

Public sign-ups can remain disabled because both accounts have already been created in Supabase.

## 4. Run locally

Open `index.html` in a browser. For service-worker/PWA testing, run:

```bash
python3 -m http.server 8000
```

Then visit http://localhost:8000.

## 5. GitHub Pages

Upload the contents of this folder to the root of your `Study-Duel` repository. In GitHub, go to Settings → Pages → Deploy from a branch → `main` → `/ (root)`.

Expected URL: https://ishansaini194.github.io/Study-Duel/

## How the timer works

- Start creates a study session and a focused-time interval.
- Pause closes the current interval but keeps the same session open.
- Resume adds another interval to that same session.
- Stop closes the session. Previously recorded time is retained.
- Daily totals are calculated from all intervals using Asia/Kolkata day boundaries, so stopping and starting again later the same day still adds to that day's total.
- Each person's streak is independent and requires 3 hours on a day.
- Eight hours is an achievement marker, not the minimum needed to win.

## Notes

The browser app uses Supabase directly. Row Level Security must remain enabled and correctly configured on all three tables. The publishable key is designed for frontend use only when RLS policies protect the data.
