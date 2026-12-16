// יעד: supabase/functions/_shared/email.ts
//
// שכבת המייל של המערכת: Resend או Brevo, לפי השירות שנבחר בסקיל email-service.
//
// זה אותו קובץ כמו בסקיל logs-and-errors (הדוח השבועי), עם שלוש תוספות:
//   1. מצב בדיקה, למי שעוד אין לה דומיין: כשכתובת השולח היא onboarding@resend.dev, כל מייל
//      הולך רק אל EMAIL_TEST_TO (המייל שאיתו נפתח החשבון ב-Resend), עם "[בדיקה]" בנושא
//      ושורה שאומרת למי הוא היה נשלח. ככה Resend עובד בלי דומיין: רק אל בעלת החשבון.
//   2. cleanAddress() ו-isEmail(): ניקוי ובדיקה של כתובת נמען לפני שליחה.
//   3. sendEmail() מחזיר גם את מזהה ההודעה אצל השירות (id), לשורה ביומן המיילים.
// הדוח השבועי ממשיך לעבוד עם הקובץ הזה בלי שינוי: אותם חמישה שמות, אותו שימוש.
//
// הכללים, מהבדיקות של רות לשירותי מיילים (security-code-review: Resend ו-Brevo):
// • המפתח נקרא רק בשרת, מהסודות של Supabase: RESEND_API_KEY או BREVO_API_KEY.
// • כתובת השולח קבועה בקוד, על הדומיין המאומת. ⚠️ להתאים: SENDER_EMAIL ו-SENDER_NAME,
//   מ"מיילים מהמערכת.md". בייצור, עם לקוחות אמיתיות, אף פעם לא onboarding@resend.dev.
// • כתובת נמען מנוקה מתווי בקרה ומסימני כיוון בלתי נראים (נפוץ בהקלדה בעברית).
// • שגיאה מהשירות לא מוצגת לאף אחת: היא חוזרת לקוראת, ונרשמת ביומן השגיאות.

/** ⚠️ להתאים: כתובת השולח על הדומיין המאומת, ושם השולח (בדרך כלל שם המערכת).
 *  עוד אין דומיין? "onboarding@resend.dev", וזה מצב בדיקה. */
const SENDER_EMAIL = "system@example.com";
const SENDER_NAME = "<שם המערכת>";

/** מצב בדיקה: נקבע לפי כתובת השולח, ולא בדגל נפרד, כדי שלא יישאר בטעות. */
export const TEST_MODE = SENDER_EMAIL === "onboarding@resend.dev";

// deno-lint-ignore no-explicit-any
type SupabaseClient = any;

export const esc = (s: string) =>
  (s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** מוריד רווחים, ירידות שורה, תווי בקרה, וסימני כיוון בלתי נראים (U+200E, U+200F, U+202A-U+202E,
 *  U+2066-U+2069, U+FEFF). */
export function cleanAddress(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F​-‏‪-‮⁦-⁩﻿]/g, "")
    .trim()
    .toLowerCase();
}

/** כתובת אחת, בלי רווחים, בלי פסיקים ובלי סוגריים זוויתיים. */
export const isEmail = (s: string) => /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']{2,}$/.test(s) && s.length <= 254;

export type EmailConfig = {
  provider: "resend" | "brevo";
  apiKey: string;
  sender: { email: string; name: string };
  /** במצב בדיקה: לאן הולך כל מייל. */
  testTo: string | null;
};

/** השירות והמפתח, מהסודות של Supabase. חסר משהו? זורק, וה-catch העליון רושם ביומן. */
export async function loadEmailConfig(_supabase?: SupabaseClient): Promise<EmailConfig> {
  const resend = Deno.env.get("RESEND_API_KEY");
  const brevo = Deno.env.get("BREVO_API_KEY");
  const sender = { email: SENDER_EMAIL, name: TEST_MODE ? `${SENDER_NAME} (בדיקה)` : SENDER_NAME };
  let testTo: string | null = null;
  if (TEST_MODE) {
    testTo = cleanAddress(Deno.env.get("EMAIL_TEST_TO"));
    if (!isEmail(testTo)) throw new Error("test mode: missing EMAIL_TEST_TO in Supabase secrets");
    if (!resend) throw new Error("test mode needs RESEND_API_KEY in Supabase secrets");
    return { provider: "resend", apiKey: resend, sender, testTo };
  }
  if (resend) return { provider: "resend", apiKey: resend, sender, testTo };
  if (brevo) return { provider: "brevo", apiKey: brevo, sender, testTo };
  throw new Error("missing RESEND_API_KEY / BREVO_API_KEY in Supabase secrets");
}

/** הכתובת בייצור, מ-system_settings.app_url (בלי / בסוף). אין? מחרוזת ריקה, והקישור לא מופיע. */
export async function loadAppUrl(supabase: SupabaseClient): Promise<string> {
  try {
    const { data } = await supabase.from("system_settings").select("value").eq("key", "app_url").maybeSingle();
    return String(data?.value ?? "").trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export type EmailAttachment = { name: string; content: Uint8Array };

export type SendEmailInput = {
  to: { email: string }[];
  subject: string;
  html: string;
  /** חלק הטקסט של המייל. */
  text?: string;
  attachments?: EmailAttachment[];
};

export type SendEmailResult = { ok: boolean; id?: string; error?: string };

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export async function sendEmail(cfg: EmailConfig, input: SendEmailInput): Promise<SendEmailResult> {
  try {
    let to = input.to.map((t) => ({ email: cleanAddress(t.email) }));
    let subject = input.subject;
    let html = input.html;
    let text = input.text;
    if (cfg.testTo) {
      const was = to.map((t) => t.email).join(", ");
      to = [{ email: cfg.testTo }];
      subject = `[בדיקה] ${subject}`;
      const note = `מצב בדיקה: במערכת האמיתית המייל הזה היה נשלח אל ${was}.`;
      const p = `<p dir="rtl" style="direction:rtl;text-align:right;background:#fff8e1;border:1px solid #e6d9a8;padding:8px 12px;margin:0 0 16px;">${esc(note)}</p>`;
      html = /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => m + p) : p + html;
      text = `${note}\n\n${text ?? ""}`;
    }
    if (!to.length || !to.every((t) => isEmail(t.email))) return { ok: false, error: "invalid recipient" };

    const files = (input.attachments ?? []).map((a) => ({ name: a.name, b64: toBase64(a.content) }));
    let res: Response;
    if (cfg.provider === "resend") {
      res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: `${cfg.sender.name} <${cfg.sender.email}>`,
          to: to.map((t) => t.email),
          subject,
          html,
          ...(text ? { text } : {}),
          ...(files.length ? { attachments: files.map((f) => ({ filename: f.name, content: f.b64 })) } : {}),
        }),
      });
    } else {
      res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": cfg.apiKey, "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          sender: cfg.sender,
          to,
          subject,
          htmlContent: html,
          ...(text ? { textContent: text } : {}),
          ...(files.length ? { attachment: files.map((f) => ({ name: f.name, content: f.b64 })) } : {}),
        }),
      });
    }
    const body = await res.text().catch(() => "");
    if (res.ok) {
      let id: string | undefined;
      try {
        const j = JSON.parse(body);
        id = String(j?.id ?? j?.messageId ?? "") || undefined;
      } catch { /* בלי מזהה */ }
      return { ok: true, id };
    }
    return { ok: false, error: `${cfg.provider} ${res.status}: ${body.slice(0, 500)}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** מעטפת RTL לכל מייל בעברית. בלוקים טכניים (JSON, stack) בתוכה: direction:ltr. */
export function emailShell(innerHtml: string): string {
  return `<!DOCTYPE html>
<html dir="rtl" lang="he">
<head><meta charset="UTF-8"></head>
<body dir="rtl" style="direction:rtl;text-align:right;font-family:Arial,Helvetica,sans-serif;color:#222;font-size:15px;line-height:1.7;margin:0;padding:20px;">
  <div dir="rtl" style="direction:rtl;text-align:right;">
  ${innerHtml}
  </div>
  <p dir="rtl" style="direction:rtl;text-align:right;color:#888;font-size:13px;margin:16px 0 0;">${esc(SENDER_NAME)}</p>
</body>
</html>`;
}
