-- ============================================================================
-- הסוכן: יומן ההרצות, וההצעות שמחכות לאישור
-- ============================================================================
-- ⚠️ שם הקובץ במערכת: supabase/migrations/<YYYYMMDDHHMMSS>_ai_agent.sql
-- דורש את has_role() מהסקיל permissions.
--
-- ai_runs       כל הרצה של הסוכן: מי הפעילה, איזה מודל, כמה צעדים, והסיכום. בלי המידע שנשלח למודל.
-- ai_proposals  כל הצעה של הסוכן. מחכה (pending), עד שמי שהפעילה, או בעלת העסק, מאשרת או דוחה.
--
-- הסוכן לא עושה כלום לבד: הוא רק מציע. ב"אישור" decide_ai_proposal() תופסת את ההצעה קודם,
-- ורק אז הפעולה עצמה קורית במסך, דרך הקוד הרגיל של המערכת, עם ההרשאות של מי שאישרה.
--
-- מי רואה: מי שהפעילה רואה את ההרצות וההצעות שלה. בעלת העסק רואה הכול.
-- מי כותבת: רק פונקציית השרת (service_role). מהדפדפן רק דרך decide_ai_proposal().
-- ============================================================================

begin;

create table if not exists public.ai_runs (
  id          uuid        primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  created_by  uuid        references auth.users(id) on delete set null,
  task        text        not null,
  model       text        not null,
  status      text        not null check (status in ('done', 'failed')),
  steps       int         not null default 0,
  summary     text,
  error       text
);

create table if not exists public.ai_proposals (
  id          uuid        primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  run_id      uuid        not null references public.ai_runs(id) on delete cascade,
  created_by  uuid        references auth.users(id) on delete set null,
  action      text        not null,
  args        jsonb       not null default '{}'::jsonb,
  reason      text,
  status      text        not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_at  timestamptz,
  decided_by  uuid        references auth.users(id) on delete set null
);

comment on table public.ai_runs      is 'כל הרצה של הסוכן. בלי המידע שנשלח למודל.';
comment on table public.ai_proposals is 'הצעות הסוכן. שום דבר לא קורה בלי אישור במסך.';

create index if not exists ai_runs_created_by_idx  on public.ai_runs (created_by, created_at desc);
create index if not exists ai_proposals_run_idx    on public.ai_proposals (run_id);
create index if not exists ai_proposals_status_idx on public.ai_proposals (status, created_at desc);

alter table public.ai_runs      enable row level security;
alter table public.ai_proposals enable row level security;

revoke all on public.ai_runs, public.ai_proposals from anon, authenticated;
grant select on public.ai_runs, public.ai_proposals to authenticated;
grant all on public.ai_runs, public.ai_proposals to service_role;

drop policy if exists ai_runs_read on public.ai_runs;
create policy ai_runs_read on public.ai_runs
  for select to authenticated
  using (created_by = (select auth.uid()) or (select public.has_role('owner')));

drop policy if exists ai_proposals_read on public.ai_proposals;
create policy ai_proposals_read on public.ai_proposals
  for select to authenticated
  using (created_by = (select auth.uid()) or (select public.has_role('owner')));

-- אישור או דחייה של הצעה: רק מי שהפעילה או בעלת העסק, ורק מורשית פעילה.
-- מחזירה true רק אם הקריאה הזו שינתה את ההצעה. לחיצה כפולה, או לשונית שנייה, מקבלות false,
-- ולכן במסך "אישור" קודם תופס את ההצעה כאן, ורק אחרי true מריצים את הפעולה.
-- 'pending': הפעולה נכשלה אחרי האישור? מחזירים להמתנה. רק מי שאישרה, ורק בעשר הדקות הראשונות.
drop function if exists public.decide_ai_proposal(uuid, text);
create function public.decide_ai_proposal(p_id uuid, p_decision text)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ai_proposals%rowtype;
begin
  if p_decision not in ('approved', 'rejected', 'pending') then
    raise exception 'invalid decision' using errcode = '22023';
  end if;
  if not public.is_allowed() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_row from public.ai_proposals where id = p_id for update;
  if not found then
    raise exception 'not found' using errcode = 'P0002';
  end if;
  if v_row.created_by is distinct from auth.uid() and not public.has_role('owner') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if p_decision = 'pending' then
    if v_row.status <> 'approved'
       or v_row.decided_by is distinct from auth.uid()
       or v_row.decided_at < now() - interval '10 minutes' then
      return false;
    end if;
    update public.ai_proposals
       set status = 'pending', decided_at = null, decided_by = null
     where id = p_id;
    return true;
  end if;

  if v_row.status <> 'pending' then
    return false;
  end if;
  update public.ai_proposals
     set status = p_decision, decided_at = now(), decided_by = auth.uid()
   where id = p_id;
  return true;
end;
$$;

revoke all on function public.decide_ai_proposal(uuid, text) from public, anon;
grant execute on function public.decide_ai_proposal(uuid, text) to authenticated, service_role;

commit;
