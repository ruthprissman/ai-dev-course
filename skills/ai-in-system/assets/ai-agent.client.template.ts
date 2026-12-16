// יעד: app/src/lib/ai-agent.ts
//
// מה המסך קורא כדי להפעיל את הסוכן, ואחר כך כדי לאשר או לדחות הצעה.
//
//   runAgent('<משימה>', טקסט?)   מפעיל את הסוכן. מחזיר סיכום והצעות, או משפט בעברית.
//   decideProposal(id, 'approved' | 'rejected')
//                                תופסת את ההצעה. true רק לקריאה הראשונה: לחיצה כפולה מקבלת false.
//   undoApproval(id)             הפעולה נכשלה אחרי האישור? ההצעה חוזרת להמתנה.
//
// הסוכן לא עושה כלום לבד. ב"אישור": קודם decideProposal(id, 'approved'). רק אם חזר true, המסך
// מריץ את הפעולה בעצמו, דרך הקוד הרגיל של המערכת (למשל הוספת משימה, או sendSystemEmail מהסקיל
// send-emails). הפעולה נכשלה? undoApproval(id), וההודעה הברורה.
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

// true רק אם הקריאה הזו שינתה את ההצעה. false: מישהי כבר החליטה (לחיצה כפולה, לשונית שנייה).
export async function decideProposal(id: string, decision: "approved" | "rejected"): Promise<boolean> {
  const { data, error } = await supabase.rpc("decide_ai_proposal", { p_id: id, p_decision: decision });
  return !error && data === true;
}

// אחרי "אישור" שהפעולה שלו נכשלה: ההצעה חוזרת להמתנה. רק מי שאישרה, ורק בעשר הדקות הראשונות.
export async function undoApproval(id: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("decide_ai_proposal", { p_id: id, p_decision: "pending" });
  return !error && data === true;
}
