-- ============================================================================
-- יומן המיילים: כל מייל שהמערכת שלחה, או ניסתה לשלוח
-- ============================================================================
-- ⚠️ שם הקובץ במערכת: supabase/migrations/<YYYYMMDDHHMMSS>_sent_emails.sql
-- דורש את has_role() מהסקיל permissions.
--
-- למה טבלה משלו:
--   1. לדעת מה נשלח, למי ומתי (ומה נכשל), בלי לחפש בחשבון של שירות המיילים.
--   2. לעצור לחיצה כפולה: אותו מייל לאותה שורה, פעמיים בתוך כמה דקות.
--   3. לעצור הצפה: יותר מדי מיילים מאותה משתמשת בשעה אחת.
-- בלי תוכן המייל: רק הסוג, השורה, הנמען והתוצאה. אין כאן סוד.
--
-- מי רואה: רק בעלת העסק. מי כותבת: רק פונקציית השרת (service_role). מהדפדפן אף אחת
-- לא מוסיפה, לא משנה ולא מוחקת.
-- ============================================================================

begin;

create table if not exists public.sent_emails (
  id                  uuid        primary key default gen_random_uuid(),
  created_at          timestamptz not null default now(),
  kind                text        not null,
  row_id              text,
  to_email            text        not null,
  status              text        not null check (status in ('sent', 'failed')),
  test_mode           boolean     not null default false,
  sent_by             uuid        references auth.users(id) on delete set null,
  provider_message_id text,
  error               text
);

comment on table  public.sent_emails            is 'כל מייל שהמערכת שלחה או ניסתה לשלוח. בלי תוכן המייל.';
comment on column public.sent_emails.kind       is 'סוג המייל, מהרשימה הסגורה בפונקציה send-email';
comment on column public.sent_emails.row_id     is 'המזהה של השורה שהמייל עליה, למשל הלקוחה';
comment on column public.sent_emails.to_email   is 'הנמען האמיתי. במצב בדיקה המייל עצמו הלך לבעלת חשבון Resend';
comment on column public.sent_emails.error      is 'תיאור קצר של הכישלון. הפרטים המלאים ביומן השגיאות';

create index if not exists sent_emails_created_at_idx on public.sent_emails (created_at desc);
create index if not exists sent_emails_kind_row_idx   on public.sent_emails (kind, row_id, created_at desc);
create index if not exists sent_emails_sent_by_idx    on public.sent_emails (sent_by, created_at desc);

alter table public.sent_emails enable row level security;

revoke all on public.sent_emails from anon, authenticated;
grant select on public.sent_emails to authenticated;
grant all on public.sent_emails to service_role;

drop policy if exists sent_emails_owner_read on public.sent_emails;
create policy sent_emails_owner_read on public.sent_emails
  for select to authenticated
  using ((select public.has_role('owner')));

commit;
