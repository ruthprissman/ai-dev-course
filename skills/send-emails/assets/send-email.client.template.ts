// יעד: app/src/lib/send-email.ts
//
// הפונקציה שהמסכים קוראים לה כדי לשלוח מייל: sendSystemEmail('<סוג>', <מזהה השורה>).
// היא שולחת לשרת רק את הסוג ואת המזהה. את הנמען ואת התוכן השרת בונה בעצמו.
//
// מה המסך מקבל בחזרה:
//   { ok: true, test }      נשלח. test = true: במצב בדיקה, והמייל הלך אלייך.
//   { ok: false, message }  משפט אחד בעברית, מוכן להצגה. הפרטים כבר ביומן השגיאות, בשרת.
//
// ⚠️ להתאים: הייבוא של קובץ החיבור ל-Supabase, לפי מה שכבר יש במערכת (בדרך כלל בתיקייה src).

import { FunctionsFetchError, FunctionsHttpError } from "@supabase/supabase-js";
import { supabase } from "../supabase";

export type SendEmailResult = { ok: true; test: boolean } | { ok: false; message: string };

const GENERIC = "לא הצלחנו לשלוח את המייל. נסי שוב בעוד רגע.";

export async function sendSystemEmail(kind: string, id: string | number): Promise<SendEmailResult> {
  try {
    const { data, error } = await supabase.functions.invoke("send-email", {
      body: { kind, id: String(id) },
    });
    if (!error) return { ok: true, test: Boolean(data?.test) };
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
