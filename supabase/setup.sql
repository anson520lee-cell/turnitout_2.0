-- The complete schema and role grants live in supabase/migrations.
-- See docs/SUPABASE_SETUP.md for the fresh-project installation and scheduler setup.
do $$ begin raise exception 'Use supabase db push with the full ordered migrations directory. See docs/SUPABASE_SETUP.md.'; end $$;
