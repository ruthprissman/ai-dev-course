// יעד: app/src/lib/ai-agent.ts
//
// מה המסך קורא כדי להפעיל את הסוכן, ואחר כך כדי לאשר או לדחות הצעה.
//
//   runAgent('<משימה>', טקסט?)   מפעיל את הסוכן. מחזיר סיכום והצעות, או משפט בעברית.
//   decideProposal(id, 'approved' | 'rejected')
//                                מסמן הצעה. מאשרים רק אחרי שהפעולה עצמה הצליחה במסך.
//
// הסוכן לא עושה כלום לבד. ב"אישור" המסך מריץ את הפעולה בעצמו, דרך הקוד הרגיל של המערכת
// (למשל הוספת משימה, או sendSystemEmail מהסקיל send-emails), ורק אם היא הצליחה, decideProposal.
//
// ⚠️ להתאים: הייבוא של קובץ החיבור ל-Supabase.

import { FunctionsFetchError, FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "../supabase";

export type AgentProposal = {
  id: string;
  action: string;
  args: Record<string, unknown>;
  reason: string;
};

export type AgentResult =
  | { ok: true; runId: string; summary: string; proposals: AgentProposal[]; ignored: number }
  | { ok: false; message: string };

const GENERIC = "הסוכן לא הצליח לעבוד כרגע. נסי שוב בעוד רגע.";

export async function runAgent(task: string, input?: string): Promise<AgentResult> {
  try {
    const { data, error } = await supabase.functions.invoke("ai-agent", {
      body: input ? { task, input } : { task },
    });
    if (!error && data?.ok) {
      return {
        ok: true,
        runId: String(data.runId),
        summary: String(data.summary ?? ""),
        proposals: Array.isArray(data.proposals) ? data.proposals : [],
        ignored: Number(data.ignored ?? 0),
      };
    }
    if (error instanceof FunctionsHttpError) {
      const body = await error.context.json().catch(() => null);
      return { ok: false, message: typeof body?.message === "string" ? body.message : GENERIC };
    }
    if (error instanceof FunctionsFetchError) {
      return { ok: false, message: "אין חיבור כרגע. נסי שוב בעוד רגע." };
    }
    return { ok: false, message: GENERIC };
  } catch {
    return { ok: false, message: GENERIC };
  }
}

// מחזירה true רק אם ההצעה עכשיו במצב שביקשו. הצעה שכבר נדחתה לא תסומן כמאושרת.
export async function decideProposal(id: string, decision: "approved" | "rejected"): Promise<boolean> {
  const { data, error } = await supabase.rpc("decide_ai_proposal", { p_id: id, p_decision: decision });
  return !error && data === decision;
}
