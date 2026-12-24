// יעד: app/src/lib/ai-agent-actions.ts
//
// הסוכן, חלק ב: מה קורה במסך בכל פעולה של הסוכן, ואיך מבטלים אותה.
// ⚠️ זה הקובץ של המערכת: מתאימים אותו. המנגנון עצמו בקובץ ai-agent-auto.ts, ושם לא משנים כלום.
//
// לכל פעולה מ-ACTIONS שבפונקציה ai-agent, אחת משתי צורות. TypeScript לא מקבל צורה שלישית:
//
//   אפשר לבטל:   { label, run, undo }
//       run  מבצעת, דרך הפונקציה הקיימת של המערכת, ומחזירה מה צריך כדי לבטל (מזהה, ערך קודם).
//       undo מבטלת. מחזירה true אם ביטלה, ו-false אם השורה השתנתה מאז, ואז לא נוגעים בה.
//
//   אי אפשר:     { label, oneWay, run }
//       oneWay = "email" | "delete" | "payment" | "external". אין לה undo, והיא תמיד מחכה לאישור.
//
// רק פעולה עם undo יכולה להתבצע לבד, וגם זה רק אחרי שהמסד מרשה (claim_ai_auto).
// לפני שכותבים undo בודקים את הפונקציה של המערכת: היא שולחת מייל? קוראת לשירות אחר? יש על הטבלה
// טריגר שעושה את זה? אז הפעולה יוצאת מהמערכת, והיא oneWay, גם אם את השורה עצמה אפשר להחזיר.
//
// data מגיע מהדפדפן של מי שביצעה, ובעלת העסק יכולה לבטל פעולה של מישהי אחרת. לכן undo לא סומכת על
// המזהה לבדו: היא מוודאת גם מול args (שם הערכים עברו את הבדיקה בשרת) שזו השורה של ההצעה הזו.

import { addTask, changeClientStatus, removeNewTask } from "../api";
import { sendSystemEmail } from "./send-email";

export type ActionArgs = Record<string, unknown>;
/** מה שנשמר במסד כדי לבטל. מזהים וערכים קודמים בלבד: בלי שמות, מיילים וטקסט חופשי. */
export type UndoData = Record<string, string | number | boolean | null>;

export type ReversibleAction = {
  label: string;
  run: (args: ActionArgs) => Promise<UndoData>;
  undo: (args: ActionArgs, data: UndoData) => Promise<boolean>;
  oneWay?: never;
};
export type OneWayAction = {
  label: string;
  oneWay: "email" | "delete" | "payment" | "external";
  run: (args: ActionArgs) => Promise<void>;
  undo?: never;
};
export type AgentAction = ReversibleAction | OneWayAction;

/** שגיאה עם משפט בעברית שמותר להראות במסך. כל שגיאה אחרת מוצגת במשפט הכללי. */
export class ActionError extends Error {}

/** ⚠️ להתאים: הפעולות, באותם שמות כמו ב-ACTIONS. הדוגמה: מערכת עם לקוחות ומשימות. */
export const AGENT_ACTIONS: Record<string, AgentAction> = {
  // הוספה. הביטול מוחק רק את השורה שהפעולה הזו הוסיפה, אצל אותה לקוחה, ורק אם עוד לא נגעו בה.
  create_task: {
    label: "משימה חדשה",
    run: async (a) => {
      const id = await addTask({
        clientId: String(a.client_id),
        title: String(a.title),
        dueInDays: Number(a.due_in_days),
      });
      return { task_id: id };
    },
    undo: async (a, d) => await removeNewTask(String(d.task_id), { onlyIfClient: String(a.client_id) }),
  },
  // שינוי ערך. הביטול מחזיר את הערך הקודם, רק אם הערך עכשיו הוא זה שהפעולה כתבה.
  change_status: {
    label: "שינוי מצב",
    run: async (a) => {
      const before = await changeClientStatus(String(a.client_id), { to: String(a.status) });
      return { before };
    },
    undo: async (a, d) =>
      (await changeClientStatus(String(a.client_id), { to: String(d.before), onlyIf: String(a.status) })) !== null,
  },
  // מייל: יצא, ואי אפשר להחזיר אותו. תמיד מחכה לאישור.
  send_email: {
    label: "מייל ללקוחה",
    oneWay: "email",
    run: async (a) => {
      const r = await sendSystemEmail(String(a.kind), String(a.client_id));
      if (!r.ok) throw new ActionError(r.message);
    },
  },
};

/** ⚠️ להתאים: השמות של המשימות, כמו ה-label ב-TASKS. */
export const AGENT_TASKS: Record<string, string> = {
  follow_ups: "למי כדאי לחזור השבוע",
};

/** ⚠️ להתאים: יש יומן פעולות (logEvent מהסקיל logs-and-errors)? קוראים לו כאן. אין? נשאר ריק. */
export function logAgentEvent(type: string, details: Record<string, string>): void {
  void type;
  void details;
}
