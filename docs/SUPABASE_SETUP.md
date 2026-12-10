# Connecting accounts (Supabase)

## 1. Create or select the project

Use a separate Supabase project for each environment. Keep its database password and service-role key in the environment's secret store.

## 2. Apply the schema and configure background work

1. Run `supabase link --project-ref <project-ref>` against the intended project, then `supabase db push`. The installation source is the complete ordered directory `supabase/migrations/`. For a new local database, `supabase start` applies those migrations.
2. In the new project's SQL Editor as database owner, run `select scheduler_private.configure_queue('https://your-site.example');`, replacing the URL with this environment's trusted HTTPS origin. It registers the minute job and stores its credential in Vault. Existing deployments keep their runner until explicitly reconfigured.
3. Check `select jobname, schedule, active from cron.job where jobname in ('chunk-queue-runner','report-state-maintenance');`. The maintenance job does its work inside Postgres. An idle report queue skips the HTTP call.
4. Deploy the Worker with its daily trigger from `wrangler.jsonc`, configure `CRON_SECRET`, and confirm the last successful run in Admin Settings.

## 3. Sign-in settings
Authentication → **URL Configuration**:
- Site URL: your real site address (e.g. `https://yourdomain.com`)
- Redirect URLs: add `https://yourdomain.com/auth/callback` and `https://yourdomain.com/auth/confirm` (plus the Vercel preview address if you test there).

Authentication → **Providers → Email**: to let people in without a confirmation email, turn **Confirm email** off. Leave it on if you want to verify emails.

## 4. Copy three values into Vercel
Supabase → Project Settings → **API**. Vercel → your project → Settings → **Environment Variables** (tick Production and Preview):

| Vercel name | Supabase value |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `anon` `public` key |
| `SUPABASE_SERVICE_ROLE_KEY` | `service_role` key (secret, never share it) |

Also set `NEXT_PUBLIC_APP_URL` to your real site address. Then **Redeploy** (Deployments → ⋯ → Redeploy). Env changes only apply after a redeploy.

## 5. Make yourself admin
Sign up on the site once, then in SQL Editor run:
```sql
update public.profiles set role = 'admin' where email = 'your-email@example.com';
```

## Check it works
Sign up → you land logged in → open Get a report → paste text → Enter → you reach the payment page. Admin appears under /admin.

## Vercel variable types
`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` are public by design: choose type **Config**. Only `SUPABASE_SERVICE_ROLE_KEY` is **Secret**. After changing variables, a push (or Redeploy of the *Preview* deployment) is needed so the new build sees them.
