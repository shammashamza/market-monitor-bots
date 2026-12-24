-- TopG admin toggle persistence.
-- Shammas: run this once in the Supabase SQL editor so the TopG
-- enable/disable toggle in the Admin panel can save to app_settings.
-- The app works WITHOUT it: loadStratSettings() reads rows[0].topg!==false,
-- so a missing column means TopG defaults to ON. Only toggling TopG
-- off/on in Admin needs this column to persist.
alter table public.app_settings add column if not exists topg boolean default true;
