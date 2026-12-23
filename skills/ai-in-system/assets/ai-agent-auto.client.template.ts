// יעד: app/src/lib/ai-agent-auto.ts
//
// הסוכן, חלק ב: המנגנון של "לומד, ומבצע לבד", בצד המסך. לא משנים כאן כלום, חוץ מהייבוא (⚠️).
// מה כל פעולה עושה, ואיך מבטלים אותה: ai-agent-actions.ts. ההפעלה של הסוכן: ai-agent.ts, כמו בחלק א.
//
//   afterRun(runId, proposals)     מיד אחרי runAgent שהצליח. מה שמותר לבצע לבד, מתבצע. השאר מחכה.
//   approveProposal(p)             "אישור": תופס, מבצע, ורושם. נכשל? ההצעה חוזרת להמתנה.
//   rejectProposal(id, קוד, הערה)   "דחייה", עם סיבה.
//   undoProposal(row)              "ביטול" של פעולה שבוצעה.
//   recentActions()                מה בוצע לאחרונה, לבד או באישור.
//   autoStatus() / setAuto() / allOff()   האזור של בעלת העסק.
//
// מי מחליט אם מותר לבצע לבד: המסד (claim_ai_auto), בכל הצעה מחדש. המסך רק שואל.
// הפעולה עצמה רצה כאן, דרך הקוד הרגיל של המערכת, עם ההרשאות של מי שהפעילה את הסוכן.
// "לבד" = בלי לחכות לאישור. הסוכן לא רץ מעצמו: מישהי לחצה על הכפתור.
//
// ⚠️ להתאים: הייבוא של קובץ החיבור ל-Supabase, כמו ב-ai-agent.ts.

import { supabase } from "../supabase";
import { type AgentProposal, decideProposal, undoApproval } from "./ai-agent";
import {
  ActionError,
  type ActionArgs,
  AGENT_ACTIONS,
  type AgentAction,
  logAgentEvent,
  type ReversibleAction,
  type UndoData,
} from "./ai-agent-actions";

/** הסיבות לדחייה. הקודים זהים לאלה שבמסד. */
export const REJECT_REASONS = [
  { code: "already_done", label: "כבר טופל" },
  { code: "bad_timing", label: "לא בזמן הזה" },
  { code: "wrong_target", label: "לא על השורה הנכונה" },
  { code: "wrong_details", label: "הפרטים לא מתאימים" },
  { code: "not_useful", label: "לא עוזר" },
  { code: "other", label: "סיבה אחרת" },
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number]["code"];

export type ActionResult = { ok: true } | { ok: false; message: string };

/** פעולה שבוצעה. finished = false: התחילה, ולא נרשם שהסתיימה (למשל הדף נסגר באמצע). */
export type DoneAction = {
  id: string;
  action: string;
  args: ActionArgs;
  reason: string;
  alone: boolean;
  finished: boolean;
  at: string;
  undone: boolean;
  undoData: UndoData | null;
};

/** הצעה שמחכה לאישור. note: למה היא לא בוצעה לבד, כשיש מה להגיד. */
export type WaitingProposal = AgentProposal & { note?: string };

export type AutoRow = {
  task: string;
  action: string;
  effect: "reversible" | "delete" | "email" | "payment" | "external";
  enabled: boolean;
  why: "ok" | "not_reversible" | "few_decisions" | "too_many_bad" | "not_listed";
  decisions: number;
  bad: number;
  min_decisions: number;
  max_bad: number;
  used_today: number;
  daily_cap: number;
  repeat_days: number;
  off_at: string | null;
  off_reason: string | null;
};

const FAILED = "הפעולה לא הצליחה, וההצעה חזרה להמתנה. נסי שוב בעוד רגע.";
const NO_CONNECTION = "אין חיבור כרגע. נסי שוב בעוד רגע.";
const ALREADY = "מישהי כבר החליטה על ההצעה הזו. רענני את הרשימה.";

const getAction = (name: string): AgentAction | undefined =>
  Object.prototype.hasOwnProperty.call(AGENT_ACTIONS, name) ? AGENT_ACTIONS[name] : undefined;

/** יש לה ביטול אמיתי בקוד? בלי זה היא לא מתבצעת לבד, גם אם במסד כתוב שמותר. */
export function isReversible(a: AgentAction | undefined): a is ReversibleAction {
  return a !== undefined && a.oneWay === undefined && typeof a.undo === "function";
}

const messageOf = (e: unknown, fallback: string) => (e instanceof ActionError ? e.message : fallback);

/** נרשם שהפעולה הסתיימה, עם מה שצריך כדי לבטל. נכשל? עוד ניסיון אחד. */
async function finish(id: string, undo: UndoData | null): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    const { error } = await supabase.rpc("finish_ai_proposal", { p_id: id, p_undo: undo });
    if (!error) return true;
  }
  return false;
}

/** מבצעת הצעה שכבר נתפסה (אחרי decideProposal או claim_ai_auto). */
async function runClaimed(p: AgentProposal, def: AgentAction, alone: boolean): Promise<DoneAction | { failed: string }> {
  let undo: UndoData | null = null;
  try {
    if (isReversible(def)) undo = await def.run(p.args);
    else await def.run(p.args);
  } catch (e) {
    const back = await undoApproval(p.id);
    return { failed: messageOf(e, back ? FAILED : "הפעולה לא הצליחה. רענני את הרשימה, ובדקי אם היא קרתה.") };
  }
  const finished = await finish(p.id, undo);
  logAgentEvent(alone ? "ai_action_alone" : "ai_proposal_approved", { action: p.action, id: p.id });
  return {
    id: p.id, action: p.action, args: p.args, reason: p.reason,
    alone, finished, at: new Date().toISOString(), undone: false, undoData: undo,
  };
}

const WAIT_NOTES: Record<string, string> = {
  cap: "הגיעה למכסה של היום, ולכן מחכה לאישור.",
  repeat: "כבר נעשתה פעולה כזו על אותה שורה בימים האחרונים, ולכן מחכה לאישור.",
  rule: "היו דחיות או ביטולים, ולכן הפעולה חזרה לחכות לאישור.",
};

/** מיד אחרי runAgent שהצליח, פעם אחת, בתוך הלחיצה (לא ב-useEffect). */
export async function afterRun(
  runId: string,
  proposals: AgentProposal[],
): Promise<{ done: DoneAction[]; waiting: WaitingProposal[]; decisionsUsed: number }> {
  const done: DoneAction[] = [];
  const waiting: WaitingProposal[] = [];
  for (const p of proposals) {
    const def = getAction(p.action);
    if (!isReversible(def)) {
      waiting.push(p);
      continue;
    }
    const { data: answer, error } = await supabase.rpc("claim_ai_auto", { p_id: p.id });
    if (error || answer !== "run") {
      const note = typeof answer === "string" ? WAIT_NOTES[answer] : undefined;
      waiting.push(note ? { ...p, note } : p);
      continue;
    }
    const r = await runClaimed(p, def, true);
    if ("failed" in r) waiting.push({ ...p, note: r.failed });
    else done.push(r);
  }
  const { data: run } = await supabase.from("ai_runs").select("decisions_used").eq("id", runId).maybeSingle();
  return { done, waiting, decisionsUsed: Number(run?.decisions_used ?? 0) };
}

/** "אישור". */
export async function approveProposal(p: AgentProposal): Promise<{ ok: true; done: DoneAction } | { ok: false; message: string }> {
  const def = getAction(p.action);
  if (!def) return { ok: false, message: "הפעולה הזו לא מוכרת במסך." };
  if (!(await decideProposal(p.id, "approved"))) return { ok: false, message: ALREADY };
  const r = await runClaimed(p, def, false);
  return "failed" in r ? { ok: false, message: r.failed } : { ok: true, done: r };
}

/** "דחייה", עם סיבה. */
export async function rejectProposal(id: string, reason: RejectReason, note?: string): Promise<ActionResult> {
  const { data, error } = await supabase.rpc("reject_ai_proposal", { p_id: id, p_reason: reason, p_note: note?.trim() || null });
  if (error) return { ok: false, message: NO_CONNECTION };
  if (data !== true) return { ok: false, message: ALREADY };
  logAgentEvent("ai_proposal_rejected", { id, reason });
  return { ok: true };
}

/** "ביטול" של פעולה שבוצעה. נספר כדחייה, ואם התנאי נשבר, הפעולה חוזרת לחכות לאישור. */
export async function undoProposal(row: DoneAction): Promise<ActionResult> {
  const def = getAction(row.action);
  if (!isReversible(def) || !row.undoData) return { ok: false, message: "את הפעולה הזו אי אפשר לבטל מכאן." };
  const { data, error } = await supabase.rpc("set_ai_undone", { p_id: row.id, p_undone: true });
  if (error) return { ok: false, message: NO_CONNECTION };
  if (data !== true) return { ok: false, message: "הפעולה כבר בוטלה, או שאי אפשר לבטל אותה. רענני את הרשימה." };
  let message = "השורה השתנתה מאז, ולכן לא ביטלתי. אפשר לשנות אותה במסך הרגיל.";
  try {
    if (await def.undo(row.args, row.undoData)) {
      logAgentEvent("ai_action_undone", { action: row.action, id: row.id });
      return { ok: true };
    }
  } catch (e) {
    message = messageOf(e, "הביטול לא הצליח. נסי שוב בעוד רגע.");
  }
  await supabase.rpc("set_ai_undone", { p_id: row.id, p_undone: false });
  return { ok: false, message };
}

/** מה בוצע לאחרונה. כל אחת רואה את שלה, ובעלת העסק את הכול (הכללים במסד). */
export async function recentActions(limit = 20): Promise<DoneAction[]> {
  const { data, error } = await supabase
    .from("ai_proposals")
    .select("id, action, args, reason, executed_by, executed_at, decided_at, undone_at, undo_data")
    .eq("status", "approved")
    .not("executed_by", "is", null)
    .order("decided_at", { ascending: false })
    .limit(limit);
  if (error || !data) return [];
  return data.map((r) => ({
    id: String(r.id),
    action: String(r.action),
    args: (r.args ?? {}) as ActionArgs,
    reason: String(r.reason ?? ""),
    alone: r.executed_by === "agent",
    finished: r.executed_at !== null,
    at: String(r.executed_at ?? r.decided_at),
    undone: r.undone_at !== null,
    undoData: (r.undo_data ?? null) as UndoData | null,
  }));
}

/** רק לבעלת העסק. null: לא הצליח (או שאין הרשאה). */
export async function autoStatus(): Promise<AutoRow[] | null> {
  const { data, error } = await supabase.rpc("ai_auto_status");
  return error || !Array.isArray(data) ? null : (data as AutoRow[]);
}

export async function setAuto(row: AutoRow, on: boolean): Promise<ActionResult> {
  if (on && !isReversible(getAction(row.action))) return { ok: false, message: whyText(row) };
  const { data, error } = await supabase.rpc("set_ai_auto", { p_task: row.task, p_action: row.action, p_enabled: on });
  if (error) return { ok: false, message: error.code === "42501" ? "רק בעלת העסק משנה את זה." : NO_CONNECTION };
  return data === "ok" ? { ok: true } : { ok: false, message: whyText({ ...row, enabled: false, why: data as AutoRow["why"] }) };
}

export async function allOff(): Promise<ActionResult> {
  const { error } = await supabase.rpc("ai_auto_all_off");
  return error ? { ok: false, message: NO_CONNECTION } : { ok: true };
}

/** אפשר להדליק אותה עכשיו? גם לפי המסד, וגם לפי הקוד. */
export function canTurnOn(row: AutoRow): boolean {
  return row.why === "ok" && isReversible(getAction(row.action));
}

/** משפט אחד: מה המצב של הפעולה, ולמה. */
export function whyText(row: AutoRow): string {
  if (row.effect === "email") return "מייל אף פעם לא יוצא לבד. תמיד מחכה לאישור.";
  if (row.effect !== "reversible") return "את הפעולה הזו אי אפשר לבטל, ולכן היא תמיד מחכה לאישור.";
  if (!isReversible(getAction(row.action))) return "עוד אין לפעולה הזו ביטול במסך, ולכן היא מחכה לאישור.";
  if (row.why === "few_decisions") {
    const left = row.min_decisions - row.decisions;
    return left === 1 ? "חסרה עוד החלטה אחת כדי שאפשר יהיה להדליק." : `חסרות עוד ${left} החלטות כדי שאפשר יהיה להדליק.`;
  }
  if (row.why === "too_many_bad") {
    return `ב-${row.min_decisions} ההחלטות האחרונות יש ${row.bad} דחיות או ביטולים, יותר מהמותר (${row.max_bad}).`;
  }
  if (row.why !== "ok") return "הפעולה הזו לא ברשימה.";
  return row.enabled ? `מבוצעת לבד. ב-24 השעות האחרונות: ${row.used_today} מתוך ${row.daily_cap}.` : "אפשר להדליק.";
}
