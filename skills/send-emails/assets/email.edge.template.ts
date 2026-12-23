// יעד: supabase/functions/_shared/email.ts
//
// שכבת המייל של המערכת: Resend או Brevo, לפי השירות שנבחר בסקיל email-service, או Gmail,
// למי שאין לה דומיין (הסקיל send-emails, "דרך Gmail").
//
// זה אותו קובץ כמו בסקיל logs-and-errors (הדוח השבועי), עם ארבע תוספות:
//   1. מצב בדיקה, למי שעוד אין לה דומיין: כשכתובת השולח היא onboarding@resend.dev, כל מייל
//      הולך רק אל EMAIL_TEST_TO (המייל שאיתו נפתח החשבון ב-Resend), עם "[בדיקה]" בנושא
//      ושורה שאומרת למי הוא היה נשלח. ככה Resend עובד בלי דומיין: רק אל בעלת החשבון.
//   2. cleanAddress() ו-isEmail(): ניקוי ובדיקה של כתובת נמען לפני שליחה.
//   3. sendEmail() מחזיר גם את מזהה ההודעה אצל השירות (id), לשורה ביומן המיילים.
//   4. Gmail: כש-SENDER_EMAIL הוא "gmail", המיילים יוצאים מחשבון Gmail, דרך סקריפט של אותו
//      חשבון ב-Google Apps Script (assets/gmail-script.template.gs). הכתובת והסוד שלו בסודות
//      של Supabase: GMAIL_SCRIPT_URL ו-GMAIL_SCRIPT_SECRET. כאן אין הגבלה של השירות, ולכן מצב
//      הבדיקה נקבע לפי EMAIL_TEST_TO: כל עוד הסוד הזה קיים, כל מייל הולך רק אליו. מוחקים
//      אותו, והמיילים יוצאים לנמענות. ב-Resend וב-Brevo שום דבר לא השתנה.
// הדוח השבועי ממשיך לעבוד עם הקובץ הזה בלי שינוי: אותם חמישה שמות, אותו שימוש.
//
// הכללים, מהבדיקות של רות לשירותי מיילים (security-code-review: Resend ו-Brevo):
// • המפתח נקרא רק בשרת, מהסודות של Supabase: RESEND_API_KEY או BREVO_API_KEY.
// • כתובת השולח קבועה בקוד, על הדומיין המאומת. ⚠️ להתאים: SENDER_EMAIL ו-SENDER_NAME,
//   מ"מיילים מהמערכת.md". בייצור, עם לקוחות אמיתיות, אף פעם לא onboarding@resend.dev.
// • כתובת נמען מנוקה מתווי בקרה ומסימני כיוון בלתי נראים (נפוץ בהקלדה בעברית).
// • שגיאה מהשירות לא מוצגת לאף אחת: היא חוזרת לקוראת, ונרשמת ביומן השגיאות.

/** ⚠️ להתאים: כתובת השולח על הדומיין המאומת, ושם השולח (בדרך כלל שם המערכת).
 *  עוד אין דומיין? אחת משתיים:
 *  "onboarding@resend.dev": מצב בדיקה של Resend. כל מייל הולך רק אל EMAIL_TEST_TO.
 *  "gmail": דרך חשבון Gmail. השולח הוא החשבון עצמו, ולכן אין כאן כתובת. */
const SENDER_EMAIL: string = "system@example.com";
const SENDER_NAME: string = "<שם המערכת>";

const VIA_GMAIL = SENDER_EMAIL === "gmail";

/** מצב בדיקה. ב-Resend: לפי כתובת השולח, ולא בדגל נפרד, כדי שלא יישאר בטעות.
 *  ב-Gmail: כל עוד הסוד EMAIL_TEST_TO קיים. קיים ולא תקין? לא נשלח כלום (loadEmailConfig זורק). */
export const TEST_MODE = SENDER_EMAIL === "onboarding@resend.dev" ||
  (VIA_GMAIL && Deno.env.get("EMAIL_TEST_TO") !== undefined);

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
  provider: "resend" | "brevo" | "gmail";
  /** המפתח של השירות. ב-Gmail: הסוד שהסקריפט בודק. */
  apiKey: string;
  sender: { email: string; name: string };
  /** במצב בדיקה: לאן הולך כל מייל. */
  testTo: string | null;
  /** רק ב-Gmail: כתובת הסקריפט, ולאן הולכת תשובה למייל (רשות, אחרת לחשבון עצמו). */
  scriptUrl?: string;
  replyTo?: string;
};

/** כתובת של סקריפט שפורסם, מחשבון רגיל או מחשבון של ארגון, ומסתיימת ב-/exec. (/dev היא כתובת
 *  לבדיקה, שרק מי שיכולה לערוך את הסקריפט נכנסת אליה.) */
const SCRIPT_URL =
  /^https:\/\/script\.google\.com\/(?:macros|a\/macros\/[^\/\s?#]+|a\/[^\/\s?#]+\/macros)\/s\/[A-Za-z0-9_-]+\/exec$/;

function loadGmailConfig(): EmailConfig {
  const secret = (Deno.env.get("GMAIL_SCRIPT_SECRET") ?? "").trim();
  const scriptUrl = (Deno.env.get("GMAIL_SCRIPT_URL") ?? "").trim();
  let testTo: string | null = null;
  if (TEST_MODE) {
    testTo = cleanAddress(Deno.env.get("EMAIL_TEST_TO"));
    if (!isEmail(testTo)) throw new Error("test mode: EMAIL_TEST_TO in Supabase secrets is not an email address");
  }
  if (!secret || !scriptUrl) throw new Error("missing GMAIL_SCRIPT_URL / GMAIL_SCRIPT_SECRET in Supabase secrets");
  if (!SCRIPT_URL.test(scriptUrl)) throw new Error("GMAIL_SCRIPT_URL is not a deployed web app address (…/exec)");
  const replyTo = cleanAddress(Deno.env.get("GMAIL_REPLY_TO"));
  if (replyTo && !isEmail(replyTo)) throw new Error("GMAIL_REPLY_TO in Supabase secrets is not an email address");
  return {
    provider: "gmail",
    apiKey: secret,
    sender: { email: "", name: TEST_MODE ? `${SENDER_NAME} (בדיקה)` : SENDER_NAME },
    testTo,
    scriptUrl,
    ...(replyTo ? { replyTo } : {}),
  };
}

/** השירות והמפתח, מהסודות של Supabase. חסר משהו? זורק, וה-catch העליון רושם ביומן. */
export async function loadEmailConfig(_supabase?: SupabaseClient): Promise<EmailConfig> {
  if (VIA_GMAIL) return loadGmailConfig();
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

// ── Gmail, דרך הסקריפט ──────────────────────────────────────────────────────

/** בדרך כלל התשובה חוזרת בתוך שתי שניות. */
const GMAIL_TIMEOUT_MS = 30_000;
/** גוגל מגבילה מייל אחד ל-200KB בחשבון רגיל. אות בעברית היא שני בתים. */
const GMAIL_MAX_HTML_BYTES = 100_000;
const GMAIL_MAX_TEXT_BYTES = 60_000;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

function cutToBytes(s: string, max: number): string {
  if (byteLength(s) <= max) return s;
  const cut = new TextDecoder().decode(new TextEncoder().encode(s).subarray(0, max)).replace(/\uFFFD+$/, "");
  return `${cut}\n\n… (נחתך: התוכן ארוך מדי למייל דרך Gmail)`;
}

/**
 * שולחת בקשה אחת לסקריפט. הוא עונה תמיד 200, גם כשהסוד שגוי, ולכן קובע רק ok שב-JSON.
 * השגיאות הן קודים קבועים, בלי הכתובת של הסקריפט ובלי מה שחזר ממנו: הן נשמרות ביומנים.
 */
async function sendViaGmail(
  cfg: EmailConfig,
  mail: { to: string; subject: string; html: string; text?: string; hasText: boolean; files: string[] },
): Promise<SendEmailResult> {
  const fail = (code: string): SendEmailResult => ({ ok: false, error: `gmail: ${code}` });
  let { html, text } = mail;

  // הסקריפט לא מקבל קבצים. המייל יוצא, ובראש שלו כתוב מה לא צורף.
  if (mail.files.length) {
    const note = `לא צורף למייל: ${mail.files.join(", ")}. דרך Gmail המערכת שולחת בלי קבצים מצורפים.`;
    html = withNote(html, note);
    text = `${note}\n\n${text ?? ""}`;
  }
  // ארוך מדי? נשלח רק חלק הטקסט, חתוך. אין חלק טקסט? לא שולחים חצי מייל.
  const htmlFits = byteLength(html) <= GMAIL_MAX_HTML_BYTES;
  if (!htmlFits && !mail.hasText) return fail("too_big");

  let raw: string;
  let host: string;
  let status: number;
  try {
    // הסקריפט עונה בהפניה (302) לכתובת חד-פעמית של גוגל. fetch עובר אליה ב-GET, בלי הגוף ובלי הסוד.
    const res = await fetch(cfg.scriptUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: cfg.apiKey,
        to: mail.to,
        subject: mail.subject.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 240),
        fromName: cfg.sender.name,
        ...(htmlFits ? { html } : {}),
        ...(text ? { text: cutToBytes(text, GMAIL_MAX_TEXT_BYTES) } : {}),
        ...(cfg.replyTo ? { replyTo: cfg.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(GMAIL_TIMEOUT_MS),
    });
    raw = await res.text();
    status = res.status;
    host = res.url ? new URL(res.url).hostname : "";
  } catch (e) {
    // אחרי timeout לא יודעים אם המייל יצא.
    return fail((e as { name?: string } | null)?.name === "TimeoutError" ? "timeout" : "network");
  }

  let answer: { ok?: unknown; error?: unknown } | null = null;
  try {
    answer = JSON.parse(raw);
  } catch { /* דף HTML במקום JSON */ }
  if (!answer || typeof answer.ok !== "boolean") {
    return fail(host === "accounts.google.com" ? "sign_in" : `not_json (${status})`);
  }
  if (answer.ok) return { ok: true };
  return fail(typeof answer.error === "string" && /^[a-z_]{1,20}$/.test(answer.error) ? answer.error : "unknown");
}

/** המשפט למסך כשהשליחה נכשלה, לפי sent.error. הפרטים ביומן השגיאות. */
export function sendFailMessage(error: string | undefined): string {
  if (error === "gmail: quota") return "נגמרה מכסת המיילים של היום. נסי שוב מחר.";
  if (error === "gmail: timeout") return "לא קיבלנו תשובה, וייתכן שהמייל כבר יצא. בדקי אם הוא הגיע, לפני ששולחים שוב.";
  return "לא הצלחנו לשלוח את המייל. נסי שוב בעוד כמה דקות.";
}

/** הערה בראש המייל, בתוך ה-body. */
function withNote(html: string, note: string): string {
  const p = `<p dir="rtl" style="direction:rtl;text-align:right;background:#fff8e1;border:1px solid #e6d9a8;padding:8px 12px;margin:0 0 16px;">${esc(note)}</p>`;
  return /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => m + p) : p + html;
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
      html = withNote(html, note);
      text = `${note}\n\n${text ?? ""}`;
    }
    if (!to.length || !to.every((t) => isEmail(t.email))) return { ok: false, error: "invalid recipient" };

    if (cfg.provider === "gmail") {
      if (to.length > 1) return { ok: false, error: "gmail: one_recipient" };
      const names = (input.attachments ?? []).map((a) => a.name);
      return await sendViaGmail(cfg, { to: to[0].email, subject, html, text, hasText: Boolean(input.text), files: names });
    }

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
