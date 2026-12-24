-- ============================================================================
-- הסוכן, חלק ב: לומד מההחלטות, ומבצע לבד פעולות שאפשר לבטל
-- ============================================================================
-- ⚠️ שם הקובץ במערכת: supabase/migrations/<YYYYMMDDHHMMSS>_ai_agent_auto.sql
-- ⚠️ להתאים: רק סעיף 3, רשימת הפעולות.
-- דורש את migration_ai_agent.sql (חלק א), ואת has_role() ו-is_allowed() מהסקיל permissions.
--
-- הקובץ רק מוסיף. ההרצות, ההצעות וההחלטות שכבר יש נשארות, ונספרות. decide_ai_proposal() לא משתנה,
-- ולכן גם המסך שכבר בייצור ממשיך לעבוד. אפשר להריץ שוב: מה שהודלק ומה ששונה במספרים לא מתאפס.
--
-- ai_proposals     עמודות חדשות: למה נדחתה, מי ביצעה, ומה בוטל.
-- ai_auto_rules    שורה אחת, עם כל המספרים: כמה החלטות צריך, כמה דחיות מותר, וכמה ביום.
-- ai_auto_actions  שורה לכל פעולה בכל משימה: האם אפשר לבטל אותה, והאם היא מבוצעת לבד.
-- ai_auto_log      מה הודלק, מה כובה, מתי, ועל ידי מי.
--
-- "לבד" = בלי לחכות לאישור, כשמישהי מפעילה את הסוכן. שום דבר כאן לא רץ מעצמו בשרת.
--
-- הכללים נאכפים כאן, במסד, ולא רק במסך:
--   • רק בעלת העסק מדליקה, ורק פעולה שאפשר לבטל, ורק אחרי מספיק החלטות וכמעט בלי דחיות.
--   • ביטול נספר כדחייה. נשבר התנאי? הפעולה חוזרת להציע, לבד, ולא נדלקת שוב בלי בעלת העסק.
--   • רק החלטה של אדם נספרת לטובת הסוכן. מה שהוא ביצע לבד לא נספר, אלא אם בוטל.
--   • מכסה ל-24 שעות, ולא פעמיים על אותה שורה בתוך כמה ימים.
-- ============================================================================

begin;

do $$
begin
  if to_regclass('public.ai_proposals') is null
     or to_regprocedure('public.decide_ai_proposal(uuid,text)') is null
     or to_regprocedure('public.has_role(text)') is null
     or to_regprocedure('public.is_allowed()') is null then
    raise exception 'ai-agent: part A (migration_ai_agent.sql) or permissions is missing';
  end if;
end $$;

-- ----------------------------------------------------------------------------
-- 1. עמודות חדשות. שורות ישנות מקבלות ריק: "בלי סיבה", ו"אדם ביצע"
-- ----------------------------------------------------------------------------
alter table public.ai_runs
  add column if not exists decisions_used int not null default 0;   -- כמה החלטות קודמות הסוכן קיבל בהרצה

alter table public.ai_proposals
  add column if not exists reject_reason text,          -- קוד מהרשימה הקבועה
  add column if not exists reject_note   text,          -- רשות, עד 200 תווים
  add column if not exists executed_by   text,          -- 'person' (אחרי אישור) או 'agent' (לבד)
  add column if not exists executed_at   timestamptz,   -- מתי הפעולה הסתיימה בהצלחה
  add column if not exists undo_data     jsonb,         -- מה צריך כדי לבטל: מזהים וערך קודם, בלי פרטים אישיים
  add column if not exists undone_at     timestamptz,
  add column if not exists undone_by     uuid references auth.users(id) on delete set null,
  add column if not exists auto_tried_at timestamptz;   -- מתי הסוכן לקח אותה לבד. פעם אחת בלבד לכל הצעה

alter table public.ai_proposals drop constraint if exists ai_proposals_reject_reason_check;
alter table public.ai_proposals add  constraint ai_proposals_reject_reason_check
  check (reject_reason in ('already_done', 'bad_timing', 'wrong_target', 'wrong_details', 'not_useful', 'other'));
alter table public.ai_proposals drop constraint if exists ai_proposals_reject_note_check;
alter table public.ai_proposals add  constraint ai_proposals_reject_note_check
  check (char_length(reject_note) <= 200);
alter table public.ai_proposals drop constraint if exists ai_proposals_executed_by_check;
alter table public.ai_proposals add  constraint ai_proposals_executed_by_check
  check (executed_by in ('person', 'agent'));

create index if not exists ai_proposals_action_idx on public.ai_proposals (action, decided_at desc);

-- ----------------------------------------------------------------------------
-- 2. המספרים, במקום אחד
-- ----------------------------------------------------------------------------
-- לשנות מספר: update public.ai_auto_rules set daily_cap = 3;  (קובץ migration, דרך Claude)
-- הגבולות כאן בכוונה: "אחרי החלטה אחת", או "חצי מהן דחיות", זה כבר לא "אושרה הרבה, וכמעט בלי דחיות".
create table if not exists public.ai_auto_rules (
  id            boolean primary key default true check (id),
  min_decisions int not null default 10 check (min_decisions between 5 and 100),  -- כמה החלטות צריך, ועל כמה אחרונות מסתכלים
  max_bad       int not null default 1  check (max_bad >= 0),                     -- כמה דחיות או ביטולים מותר בהן
  daily_cap     int not null default 5  check (daily_cap between 1 and 20),       -- כמה פעמים ב-24 שעות, לכל פעולה
  repeat_days   int not null default 7  check (repeat_days between 0 and 60),     -- כמה ימים לא חוזרים לבד על אותה שורה
  constraint ai_auto_rules_few_bad check (max_bad * 5 <= min_decisions)
);
insert into public.ai_auto_rules (id) values (true) on conflict (id) do nothing;

create table if not exists public.ai_auto_actions (
  task       text not null,
  action     text not null,
  -- מה הפעולה עושה. רק 'reversible' יכולה להתבצע לבד. כל השאר תמיד מחכות לאישור.
  effect     text not null check (effect in ('reversible', 'delete', 'email', 'payment', 'external')),
  -- השדה ב-args שאומר על איזו שורה הפעולה (למשל client_id). בשבילו "לא פעמיים על אותה שורה".
  target_key text,
  enabled    boolean not null default false,
  enabled_at timestamptz,
  enabled_by uuid references auth.users(id) on delete set null,
  off_at     timestamptz,
  off_reason text,          -- 'owner' = בעלת העסק כיבתה. אחרת: הקוד של התנאי שנשבר
  primary key (task, action),
  constraint ai_auto_only_reversible check (not enabled or effect = 'reversible'),
  -- רשת ביטחון לפי השם: פעולה שהשם שלה אומר מייל, מחיקה, תשלום או משהו שיוצא מהמערכת
  -- לא יכולה להירשם כאן כ-reversible, גם בטעות.
  constraint ai_auto_never_alone check (
    effect <> 'reversible'
    or action !~* '(mail|send|sms|message|notify|invite|delete|remove|destroy|purge|pay|charge|refund|invoice|receipt|export|share|publish)'
  )
);

create table if not exists public.ai_auto_log (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  task       text not null,
  action     text not null,
  event      text not null check (event in ('on', 'off', 'all_off', 'rule_off')),
  by_user    uuid references auth.users(id) on delete set null,
  detail     text
);

comment on table public.ai_auto_rules   is 'הסוכן לבד: כל המספרים, בשורה אחת.';
comment on table public.ai_auto_actions is 'הסוכן לבד: אילו פעולות אפשר לבטל, ואילו מהן בעלת העסק הדליקה.';
comment on table public.ai_auto_log     is 'הסוכן לבד: כל הדלקה וכל כיבוי.';

-- ----------------------------------------------------------------------------
-- 3. ⚠️ להתאים: כל הפעולות של הסוכן (ACTIONS), לפי המשימות (TASKS) בפונקציה ai-agent
-- ----------------------------------------------------------------------------
-- reversible: רק אם יש לפעולה ביטול אמיתי במסך (undo בקובץ ai-agent-actions.ts).
-- מייל: email. מחיקה: delete. תשלום: payment. כל דבר אחר שיוצא מהמערכת, או שאין לו ביטול: external.
insert into public.ai_auto_actions (task, action, effect, target_key) values
  ('follow_ups', 'create_task', 'reversible', 'client_id'),
  ('follow_ups', 'send_email',  'email',      'client_id')
on conflict (task, action) do update
  set effect     = excluded.effect,
      target_key = excluded.target_key,
      enabled    = public.ai_auto_actions.enabled and excluded.effect = 'reversible';

-- ----------------------------------------------------------------------------
-- 4. מי רואה ומי כותבת: בעלת העסק רואה. אף אחת לא כותבת ישירות, גם לא המפתח של השרת.
-- ----------------------------------------------------------------------------
alter table public.ai_auto_rules   enable row level security;
alter table public.ai_auto_actions enable row level security;
alter table public.ai_auto_log     enable row level security;

revoke all on public.ai_auto_rules, public.ai_auto_actions, public.ai_auto_log from anon, authenticated, service_role;
grant select on public.ai_auto_rules, public.ai_auto_actions, public.ai_auto_log to authenticated, service_role;

drop policy if exists ai_auto_rules_read on public.ai_auto_rules;
create policy ai_auto_rules_read on public.ai_auto_rules
  for select to authenticated using ((select public.has_role('owner')));
drop policy if exists ai_auto_actions_read on public.ai_auto_actions;
create policy ai_auto_actions_read on public.ai_auto_actions
  for select to authenticated using ((select public.has_role('owner')));
drop policy if exists ai_auto_log_read on public.ai_auto_log;
create policy ai_auto_log_read on public.ai_auto_log
  for select to authenticated using ((select public.has_role('owner')));

-- ----------------------------------------------------------------------------
-- 5. התנאי, מחושב מההחלטות השמורות
-- ----------------------------------------------------------------------------
-- decisions: כל ההחלטות על הפעולה הזו במשימה הזו. bad: דחיות וביטולים בין ה-min_decisions האחרונות.
create or replace function public.ai_auto_counts(p_task text, p_action text)
returns table (decisions int, bad int)
language sql stable security definer set search_path = public as $$
  with d as (
    select p.id,
           (p.status = 'rejected' or p.undone_at is not null) as is_bad,
           coalesce(p.undone_at, p.decided_at) as at
      from public.ai_proposals p
      join public.ai_runs r on r.id = p.run_id
     where r.task = p_task
       and p.action = p_action
       and p.status <> 'pending'
       and p.decided_at is not null
       and (p.executed_by is distinct from 'agent' or p.undone_at is not null)
  ), last_ones as (
    select is_bad from d
     order by at desc, id
     limit (select min_decisions from public.ai_auto_rules)
  )
  select (select count(*) from d)::int,
         (select count(*) from last_ones where is_bad)::int;
$$;

-- 'ok', או הסיבה: 'not_listed', 'not_reversible', 'few_decisions', 'too_many_bad'
create or replace function public.ai_auto_why(p_task text, p_action text)
returns text
language plpgsql stable security definer set search_path = public as $$
declare
  v_effect text;
  v_rules  public.ai_auto_rules%rowtype;
  v_count  record;
begin
  select effect into v_effect from public.ai_auto_actions where task = p_task and action = p_action;
  if not found then return 'not_listed'; end if;
  if v_effect <> 'reversible' then return 'not_reversible'; end if;
  select * into strict v_rules from public.ai_auto_rules;
  select * into v_count from public.ai_auto_counts(p_task, p_action);
  if v_count.decisions < v_rules.min_decisions then return 'few_decisions'; end if;
  if v_count.bad > v_rules.max_bad then return 'too_many_bad'; end if;
  return 'ok';
end;
$$;

-- פעולה דלוקה שהתנאי שלה נשבר: נכבית, ונרשם למה.
create or replace function public.ai_auto_recheck(p_task text, p_action text)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_why text;
begin
  perform 1 from public.ai_auto_actions
    where task = p_task and action = p_action and enabled for update;
  if not found then return; end if;
  v_why := public.ai_auto_why(p_task, p_action);
  if v_why = 'ok' then return; end if;
  update public.ai_auto_actions
     set enabled = false, off_at = now(), off_reason = v_why
   where task = p_task and action = p_action;
  insert into public.ai_auto_log (task, action, event, by_user, detail)
  values (p_task, p_action, 'rule_off', auth.uid(), v_why);
end;
$$;

-- אחרי כל החלטה וכל ביטול: בודקים שוב
create or replace function public.ai_proposals_after_decision() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.ai_auto_recheck((select task from public.ai_runs where id = new.run_id), new.action);
  return null;
end;
$$;
drop trigger if exists ai_proposals_after_decision on public.ai_proposals;
create trigger ai_proposals_after_decision
  after update of status, undone_at on public.ai_proposals
  for each row
  when (old.status is distinct from new.status or old.undone_at is distinct from new.undone_at)
  execute function public.ai_proposals_after_decision();

-- אחרי שינוי של המספרים: בודקים שוב את כל מה שדלוק
create or replace function public.ai_auto_rules_changed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.ai_auto_recheck(a.task, a.action) from public.ai_auto_actions a where a.enabled;
  return null;
end;
$$;
drop trigger if exists ai_auto_rules_changed on public.ai_auto_rules;
create trigger ai_auto_rules_changed after update on public.ai_auto_rules
  for each row execute function public.ai_auto_rules_changed();

-- הצעה שחוזרת להמתנה (הפעולה נכשלה אחרי האישור) חוזרת נקייה.
-- פעולה שכבר הסתיימה לא חוזרת להמתנה: אחרת היא הייתה יכולה לקרות פעמיים. בשבילה יש "ביטול".
create or replace function public.ai_proposals_back_to_pending() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.executed_at is not null then
    raise exception 'already executed' using errcode = '55000';
  end if;
  new.executed_by := null;
  new.undo_data   := null;
  return new;
end;
$$;
drop trigger if exists ai_proposals_back_to_pending on public.ai_proposals;
create trigger ai_proposals_back_to_pending
  before update of status on public.ai_proposals
  for each row
  when (old.status <> 'pending' and new.status = 'pending')
  execute function public.ai_proposals_back_to_pending();

-- ----------------------------------------------------------------------------
-- 6. מה שהמסך קורא
-- ----------------------------------------------------------------------------
-- דחייה עם סיבה. true רק אם הקריאה הזו שינתה את ההצעה, כמו ב-decide_ai_proposal.
create or replace function public.reject_ai_proposal(p_id uuid, p_reason text, p_note text default null)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if p_reason is null
     or p_reason not in ('already_done', 'bad_timing', 'wrong_target', 'wrong_details', 'not_useful', 'other') then
    raise exception 'invalid reason' using errcode = '22023';
  end if;
  if not public.decide_ai_proposal(p_id, 'rejected') then   -- כאן נבדק גם מי מחליטה
    return false;
  end if;
  update public.ai_proposals
     set reject_reason = p_reason,
         reject_note   = nullif(left(btrim(coalesce(p_note, '')), 200), '')
   where id = p_id;
  return true;
end;
$$;

-- הסוכן מבקש לבצע לבד. 'run' = מותר, וההצעה נתפסה. כל תשובה אחרת = מחכה לאישור, כמו בחלק א:
-- 'off' לא דלוקה, 'rule' התנאי נשבר, 'cap' המכסה ל-24 שעות, 'repeat' כבר נעשתה על אותה שורה,
-- 'old' הצעה ישנה, 'taken' כבר טופלה או כבר נוסתה.
-- רק מי שהפעילה את הסוכן, ורק מיד אחרי ההרצה: הצעות ישנות לא מתבצעות לבד כשפותחים את המסך.
create or replace function public.claim_ai_auto(p_id uuid)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_row    public.ai_proposals%rowtype;
  v_task   text;
  v_action public.ai_auto_actions%rowtype;
  v_rules  public.ai_auto_rules%rowtype;
  v_used   int;
  v_target text;
begin
  if auth.uid() is null or not public.is_allowed() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_row from public.ai_proposals where id = p_id for update;
  if not found then
    raise exception 'not found' using errcode = 'P0002';
  end if;
  if v_row.created_by is distinct from auth.uid() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_row.status <> 'pending' or v_row.auto_tried_at is not null then return 'taken'; end if;
  if v_row.created_at < now() - interval '10 minutes' then return 'old'; end if;

  select task into v_task from public.ai_runs where id = v_row.run_id;
  -- נועלים את שורת הפעולה: שתי לשוניות יחד לא יכולות לעבור את המכסה
  select * into v_action from public.ai_auto_actions
   where task = v_task and action = v_row.action for update;
  if not found or not v_action.enabled then return 'off'; end if;
  if public.ai_auto_why(v_task, v_row.action) <> 'ok' then
    perform public.ai_auto_recheck(v_task, v_row.action);
    return 'rule';
  end if;

  select * into strict v_rules from public.ai_auto_rules;
  select count(*) into v_used
    from public.ai_proposals p join public.ai_runs r on r.id = p.run_id
   where r.task = v_task and p.action = v_row.action
     and p.auto_tried_at > now() - interval '24 hours';
  if v_used >= v_rules.daily_cap then return 'cap'; end if;

  if v_action.target_key is not null and v_rules.repeat_days > 0 then
    v_target := v_row.args ->> v_action.target_key;
    if v_target is null or exists (
      select 1 from public.ai_proposals p join public.ai_runs r on r.id = p.run_id
       where r.task = v_task and p.action = v_row.action and p.id <> v_row.id
         and p.status = 'approved' and p.undone_at is null
         and p.args ->> v_action.target_key = v_target
         and p.decided_at > now() - make_interval(days => v_rules.repeat_days)
    ) then
      return 'repeat';
    end if;
  end if;

  update public.ai_proposals
     set status = 'approved', decided_at = now(), decided_by = auth.uid(),
         executed_by = 'agent', auto_tried_at = now()
   where id = p_id;
  return 'run';
end;
$$;

-- הפעולה הסתיימה בהצלחה: נרשם מתי, מי, ומה צריך כדי לבטל. נכשלה? decide_ai_proposal(id, 'pending').
create or replace function public.finish_ai_proposal(p_id uuid, p_undo jsonb default null)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ai_proposals%rowtype;
begin
  if not public.is_allowed() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_undo is not null and (jsonb_typeof(p_undo) <> 'object' or length(p_undo::text) > 2000) then
    raise exception 'invalid undo data' using errcode = '22023';
  end if;
  select * into v_row from public.ai_proposals where id = p_id for update;
  if not found or v_row.decided_by is distinct from auth.uid() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_row.status <> 'approved' or v_row.executed_at is not null
     or v_row.decided_at < now() - interval '10 minutes' then
    return false;
  end if;
  update public.ai_proposals
     set executed_at = now(),
         executed_by = coalesce(executed_by, 'person'),
         undo_data   = p_undo
   where id = p_id;
  return true;
end;
$$;

-- ביטול של פעולה שבוצעה. p_undone = true: נתפס כאן קודם, ורק אחרי true המסך מבטל בפועל.
-- p_undone = false: הביטול נכשל, והסימון יורד. רק מי שסימנה, ורק בעשר הדקות הראשונות.
create or replace function public.set_ai_undone(p_id uuid, p_undone boolean)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ai_proposals%rowtype;
begin
  if p_undone is null then
    raise exception 'invalid value' using errcode = '22023';
  end if;
  if auth.uid() is null or not public.is_allowed() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_row from public.ai_proposals where id = p_id for update;
  if not found then
    raise exception 'not found' using errcode = 'P0002';
  end if;
  if v_row.created_by is distinct from auth.uid() and not public.has_role('owner') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if not p_undone then
    if v_row.undone_at is null or v_row.undone_by is distinct from auth.uid()
       or v_row.undone_at < now() - interval '10 minutes' then
      return false;
    end if;
    update public.ai_proposals set undone_at = null, undone_by = null where id = p_id;
    return true;
  end if;

  if v_row.status <> 'approved' or v_row.executed_at is null or v_row.undone_at is not null
     or not exists (
       select 1 from public.ai_auto_actions a join public.ai_runs r on r.task = a.task
        where r.id = v_row.run_id and a.action = v_row.action and a.effect = 'reversible') then
    return false;
  end if;
  update public.ai_proposals set undone_at = now(), undone_by = auth.uid() where id = p_id;
  return true;
end;
$$;

-- הדלקה וכיבוי: רק בעלת העסק. מחזירה 'ok', או את הסיבה שאי אפשר להדליק.
create or replace function public.set_ai_auto(p_task text, p_action text, p_enabled boolean)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_row public.ai_auto_actions%rowtype;
  v_why text;
begin
  if p_enabled is null then
    raise exception 'invalid value' using errcode = '22023';
  end if;
  if auth.uid() is null or not public.has_role('owner') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_row from public.ai_auto_actions
   where task = p_task and action = p_action for update;
  if not found then return 'not_listed'; end if;
  if p_enabled then
    v_why := public.ai_auto_why(p_task, p_action);
    if v_why <> 'ok' then return v_why; end if;
  end if;
  if v_row.enabled = p_enabled then return 'ok'; end if;
  if p_enabled then
    update public.ai_auto_actions
       set enabled = true, enabled_at = now(), enabled_by = auth.uid(), off_at = null, off_reason = null
     where task = p_task and action = p_action;
  else
    update public.ai_auto_actions
       set enabled = false, off_at = now(), off_reason = 'owner'
     where task = p_task and action = p_action;
  end if;
  insert into public.ai_auto_log (task, action, event, by_user)
  values (p_task, p_action, case when p_enabled then 'on' else 'off' end, auth.uid());
  return 'ok';
end;
$$;

-- כפתור אחד שמכבה הכול. מחזירה כמה פעולות כובו.
create or replace function public.ai_auto_all_off()
returns int
language plpgsql security definer set search_path = public as $$
declare
  v_count int;
begin
  if auth.uid() is null or not public.has_role('owner') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  with off as (
    update public.ai_auto_actions
       set enabled = false, off_at = now(), off_reason = 'owner'
     where enabled
    returning task, action
  ), logged as (
    insert into public.ai_auto_log (task, action, event, by_user)
    select task, action, 'all_off', auth.uid() from off
    returning 1
  )
  select count(*) into v_count from logged;
  return v_count;
end;
$$;

-- האזור של בעלת העסק: שורה לכל פעולה, עם המצב ועם הסיבה
create or replace function public.ai_auto_status()
returns table (
  task text, action text, effect text, enabled boolean, why text,
  decisions int, bad int, min_decisions int, max_bad int,
  used_today int, daily_cap int, repeat_days int, off_at timestamptz, off_reason text
)
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.has_role('owner') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
    select a.task, a.action, a.effect, a.enabled, public.ai_auto_why(a.task, a.action),
           c.decisions, c.bad, u.min_decisions, u.max_bad,
           (select count(*)::int
              from public.ai_proposals p join public.ai_runs r on r.id = p.run_id
             where r.task = a.task and p.action = a.action
               and p.auto_tried_at > now() - interval '24 hours'),
           u.daily_cap, u.repeat_days, a.off_at, a.off_reason
      from public.ai_auto_actions a
     cross join public.ai_auto_rules u
     cross join lateral public.ai_auto_counts(a.task, a.action) c
     order by a.task, a.action;
end;
$$;

-- ----------------------------------------------------------------------------
-- 7. מי מריצה כל פונקציה
-- ----------------------------------------------------------------------------
-- פנימיות: אף אחת, רק הפונקציות שלמעלה והטריגרים
revoke all on function
  public.ai_auto_counts(text, text),
  public.ai_auto_why(text, text),
  public.ai_auto_recheck(text, text),
  public.ai_proposals_after_decision(),
  public.ai_auto_rules_changed(),
  public.ai_proposals_back_to_pending()
from public, anon, authenticated, service_role;

-- מהמסך: רק מי שמחוברת, וכל פונקציה בודקת בעצמה מי זו
revoke all on function
  public.reject_ai_proposal(uuid, text, text),
  public.claim_ai_auto(uuid),
  public.finish_ai_proposal(uuid, jsonb),
  public.set_ai_undone(uuid, boolean),
  public.set_ai_auto(text, text, boolean),
  public.ai_auto_all_off(),
  public.ai_auto_status()
from public, anon, service_role;
grant execute on function
  public.reject_ai_proposal(uuid, text, text),
  public.claim_ai_auto(uuid),
  public.finish_ai_proposal(uuid, jsonb),
  public.set_ai_undone(uuid, boolean),
  public.set_ai_auto(text, text, boolean),
  public.ai_auto_all_off(),
  public.ai_auto_status()
to authenticated;

commit;

notify pgrst, 'reload schema';
