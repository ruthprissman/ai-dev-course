-- הדגמה ובדיקה: מה קורה כשהסוכן "מוכן" לבצע לבד. שום דבר לא נשמר.
-- הבדיקה עוברת את כל הדרך על משימה מדומה בשם __check__, עם החלטות מדומות, ועם הפונקציות והמספרים
-- האמיתיים של המערכת. בסוף היא נעצרת בשגיאה מכוונת שמתחילה ב-auto-check, ולכן המסד מבטל את הכול,
-- והתוצאות חוזרות בתוך השגיאה. ההחלטות האמיתיות לא נספרות כאן, ולא משתנות.
-- אין כאן מה למלא ואין מיילים: בעלת העסק נקראת מרשימת המורשות.
do $check$
declare
  v_owner_id uuid; v_owner_email text;
  v_rules public.ai_auto_rules%rowtype;
  v_run   uuid;
  results jsonb := '[]';
  ids     uuid[] := '{}';
  v_id uuid; v_got text; v_n int; i int;
  c_task constant text := '__check__';
  c_act  constant text := 'check_task';
  owner_claims text; other_claims text;
begin
  select u.id, a.email into v_owner_id, v_owner_email
    from public.allowed_users a join auth.users u on lower(u.email) = lower(a.email)
   where a.role = 'owner' and a.is_active order by a.id limit 1;
  if v_owner_id is null then
    raise exception 'auto-check: no active owner who has signed in';
  end if;
  select * into strict v_rules from public.ai_auto_rules;
  owner_claims := jsonb_build_object('sub', v_owner_id, 'role', 'authenticated', 'email', lower(v_owner_email))::text;
  other_claims := jsonb_build_object('sub', gen_random_uuid(), 'role', 'authenticated', 'email', 'not-listed@example.invalid')::text;

  -- הכנה: משימה מדומה, פעולה שאפשר לבטל ומייל, ואישורים מדומים, אחד פחות ממה שצריך
  insert into public.ai_auto_actions (task, action, effect, target_key) values
    (c_task, c_act, 'reversible', 'row_id'), (c_task, 'check_email', 'email', 'row_id');
  insert into public.ai_runs (created_by, task, model, status) values (v_owner_id, c_task, 'check', 'done') returning id into v_run;
  insert into public.ai_proposals (run_id, created_by, action, args, status, decided_at, decided_by)
    select v_run, v_owner_id, c_act, jsonb_build_object('row_id', 'old' || g), 'approved', now() - interval '90 days', v_owner_id
      from generate_series(1, v_rules.min_decisions - 1) g;
  for i in 1 .. v_rules.daily_cap + v_rules.max_bad + 3 loop
    insert into public.ai_proposals (run_id, created_by, action, args)
      values (v_run, v_owner_id, c_act, jsonb_build_object('row_id', case when i = 2 then 'r1' else 'r' || i end)) returning id into v_id;
    ids := ids || v_id;
  end loop;

  perform set_config('role', 'authenticated', true);
  if current_user <> 'authenticated' then raise exception 'auto-check: cannot run as another role'; end if;
  perform set_config('request.jwt.claims', owner_claims, true);

  v_got := public.set_ai_auto(c_task, c_act, true);
  results := results || jsonb_build_object('what', format('%s אישורים, ומנסים להדליק', v_rules.min_decisions - 1), 'want', 'few_decisions', 'got', v_got);

  perform set_config('role', 'none', true);
  insert into public.ai_proposals (run_id, created_by, action, args, status, decided_at, decided_by)
    values (v_run, v_owner_id, c_act, '{"row_id": "old0"}', 'approved', now() - interval '89 days', v_owner_id);
  perform set_config('role', 'authenticated', true);

  v_got := public.set_ai_auto(c_task, 'check_email', true);
  results := results || jsonb_build_object('what', 'מנסים להדליק מייל', 'want', 'not_reversible', 'got', v_got);

  perform set_config('request.jwt.claims', other_claims, true);
  begin
    v_got := public.set_ai_auto(c_task, c_act, true);
  exception when others then v_got := sqlstate;
  end;
  results := results || jsonb_build_object('what', 'מי שלא ברשימת המורשות מנסה להדליק', 'want', '42501', 'got', v_got);
  perform set_config('request.jwt.claims', owner_claims, true);

  v_got := public.set_ai_auto(c_task, c_act, true);
  results := results || jsonb_build_object('what', format('%s אישורים, ובעלת העסק מדליקה', v_rules.min_decisions), 'want', 'ok', 'got', v_got);

  v_got := public.claim_ai_auto(ids[1]);
  perform public.finish_ai_proposal(ids[1], '{"row_id": "r1"}');
  results := results || jsonb_build_object('what', 'הצעה חדשה: מותר לבצע לבד?', 'want', 'run', 'got', v_got);

  if v_rules.repeat_days > 0 and v_rules.daily_cap > 1 then
    v_got := public.claim_ai_auto(ids[2]);
    results := results || jsonb_build_object('what', 'שוב על אותה שורה, באותו שבוע', 'want', 'repeat', 'got', v_got);
  end if;

  v_n := 1;
  for i in 3 .. v_rules.daily_cap + 2 loop
    v_got := public.claim_ai_auto(ids[i]);
    if v_got = 'run' then v_n := v_n + 1; end if;
  end loop;
  results := results || jsonb_build_object('what', 'כמה בוצעו לבד עד שהמכסה ל-24 שעות עצרה', 'want', v_rules.daily_cap || ' cap', 'got', v_n || ' ' || v_got);

  perform public.set_ai_undone(ids[1], true);
  for i in 1 .. v_rules.max_bad loop
    perform public.reject_ai_proposal(ids[v_rules.daily_cap + 2 + i], 'not_useful');
  end loop;
  select case when enabled then 'on' else 'off ' || off_reason end into v_got
    from public.ai_auto_actions where task = c_task and action = c_act;
  results := results || jsonb_build_object('what', format('ביטול אחד ועוד דחיות: %s (מותר %s). מה מצב המתג?', v_rules.max_bad, v_rules.max_bad), 'want', 'off too_many_bad', 'got', v_got);

  v_got := public.claim_ai_auto(ids[array_length(ids, 1)]);
  results := results || jsonb_build_object('what', 'הצעה נוספת, אחרי שהמתג נכבה', 'want', 'off', 'got', v_got);

  raise exception 'auto-check %', (select jsonb_agg(r || jsonb_build_object('ok', r ->> 'want' = r ->> 'got')) from jsonb_array_elements(results) r);
end $check$;
