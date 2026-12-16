// יעד: supabase/functions/send-email/index.ts
//
// פונקציית השרת ששולחת מייל מהמערכת, כשמשתמשת לוחצת על כפתור במסך.
//
// מה הדפדפן שולח: רק שני דברים, סוג המייל (kind) ומזהה השורה (id). לא נמען, לא נושא, לא
// תוכן. את כל אלה הפונקציה בונה בעצמה, מהמסד. אחרת כל מי שמחוברת הייתה יכולה לשלוח כל
// מייל לכל כתובת, בשם הדומיין שלך.
//
// מה הפונקציה עושה, לפי הסדר:
//   1. מי שואלת? בודקת את הכניסה מול Supabase (auth.getUser). בלי כניסה: 401.
//   2. מה מבקשים? סוג מהרשימה הסגורה KINDS, ומזהה. משהו אחר: 400.
//   3. מותר לה? היא ברשימת המורשות, פעילה, ובתפקיד שמותר לו לשלוח את הסוג הזה. אחרת: 403.
//   4. לא יותר מדי: אותו מייל לאותה שורה פעם אחת בכל DUPLICATE_MINUTES דקות (409), ולא יותר
//      מ-MAX_PER_HOUR מיילים בשעה ממשתמשת אחת (429).
//   5. בונה את המייל מהמסד, עם ההרשאות שלה: שורה שהיא לא רואה, היא גם לא שולחת עליה.
//   6. שולחת דרך _shared/email.ts, ורושמת שורה ב-sent_emails, גם כשהשליחה נכשלה.
//   7. עונה למסך: הצליח, או הודעה ברורה בעברית. פרטי התקלה רק ביומן השגיאות.
//
// העלאה: npx supabase functions deploy send-email --project-ref <ref> --use-api --no-verify-jwt
// למה --no-verify-jwt: הבדיקה של מי שואלת נעשית כאן בקוד (צעד 1), מול Supabase עצמו. ככה זה
// עובד עם כל סוג של מפתחות בפרויקט, גם החדשים. בלי הצעד הזה בקוד, אסור להוריד את הבדיקה.
//
// ⚠️ להתאים: ALLOWED_ORIGINS, ו-KINDS (הסוג שבחרה, מי מותר לה, והתוכן).

import { createClient } from "jsr:@supabase/supabase-js@2";
import { cleanAddress, emailShell, esc, isEmail, loadEmailConfig, sendEmail, TEST_MODE } from "../_shared/email.ts";
import { logFunctionError } from "../_shared/log-error.ts";

const FUNCTION_NAME = "send-email";

/** ⚠️ להתאים: מאיפה מותר לקרוא לפונקציה. הכתובת בייצור, והמחשב שלך בזמן פיתוח. */
const ALLOWED_ORIGINS = ["https://<הכתובת בייצור>", "http://localhost:5173"];

/** אותו מייל לאותה שורה: פעם אחת בכל כמה דקות. עוצר לחיצה כפולה. */
const DUPLICATE_MINUTES = 10;

/** תקרה למשתמשת אחת, בשעה. עוצרת הצפה, גם מחשבון שנפרץ. */
const MAX_PER_HOUR = 30;

// deno-lint-ignore no-explicit-any
type Db = any;

type Built = { to: string; subject: string; html: string; text: string };

type Kind = {
  /** התפקידים (מרשימת המורשות) שמותר להם לשלוח את הסוג הזה. */
  roles: string[];
  /** בונה את המייל מהמסד, עם ההרשאות של מי שלחצה. null: השורה לא נמצאה, או שאין לה גישה אליה. */
  build: (db: Db, id: string) => Promise<Built | null>;
};

/**
 * ⚠️ להתאים: סוגי המיילים של המערכת. כל סוג חדש נכנס כאן, ורק כאן.
 * הדוגמה: תזכורת ללקוחה. מחליפים בטבלה, בשדות, בתפקידים ובתוכן של המערכת שלך.
 * כל ערך מהמסד שנכנס ל-HTML עובר esc().
 */
const KINDS: Record<string, Kind> = {
  client_reminder: {
    roles: ["owner"],
    build: async (db, id) => {
      const { data, error } = await db.from("clients").select("full_name, email").eq("id", id).maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const name = String(data.full_name ?? "").trim();
      return {
        to: String(data.email ?? ""),
        subject: "תזכורת קצרה",
        html: emailShell(`<p>שלום ${esc(name)},</p><p>רצינו להזכיר לך ש...</p>`),
        text: `שלום ${name},\n\nרצינו להזכיר לך ש...`,
      };
    },
  },
};

/** מפתח של הפרויקט, מהמשתנים ש-Supabase נותן לכל פונקציה. קודם המפתחות החדשים (JSON עם "default"),
 *  ואם אין, הישנים. בפרויקטים חדשים יש לפעמים רק את החדשים, ובישנים רק את הישנים. */
function projectKey(newName: "SUPABASE_SECRET_KEYS" | "SUPABASE_PUBLISHABLE_KEYS", legacyName: string): string {
  try {
    const k = JSON.parse(Deno.env.get(newName) ?? "{}")?.default;
    if (typeof k === "string" && k) return k;
  } catch { /* אין מפתחות חדשים */ }
  return Deno.env.get(legacyName) ?? "";
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allow = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
    });
  const fail = (status: number, message: string) => json({ ok: false, message }, status);

  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders(origin) });
  if (req.method !== "POST") return fail(405, "בקשה לא תקינה.");

  let userId: string | null = null;
  let kind = "";
  let rowId = "";

  try {
    // 1. מי שואלת
    const auth = req.headers.get("Authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return fail(401, "צריך להתחבר מחדש.");
    const url = Deno.env.get("SUPABASE_URL")!;
    const publicKey = projectKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY") || (req.headers.get("apikey") ?? "");
    const userDb = createClient(url, publicKey, {
      global: { headers: { Authorization: auth } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: who, error: whoError } = await userDb.auth.getUser(auth.slice("Bearer ".length));
    const email = who?.user?.email?.toLowerCase();
    if (whoError || !who?.user || !email) return fail(401, "צריך להתחבר מחדש.");
    userId = who.user.id;

    // 2. מה מבקשים
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "בקשה לא תקינה.");
    kind = typeof body.kind === "string" ? body.kind : "";
    rowId = typeof body.id === "string" || typeof body.id === "number" ? String(body.id) : "";
    const k = Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined;
    if (!k || !rowId || rowId.length > 100) return fail(400, "בקשה לא תקינה.");

    // 3. מותר לה
    const { data: me } = await userDb
      .from("allowed_users")
      .select("role, is_active")
      .eq("email", email)
      .maybeSingle();
    if (!me || me.is_active !== true || !k.roles.includes(String(me.role))) {
      return fail(403, "אין לך הרשאה לפעולה הזו.");
    }

    // 4. לא יותר מדי
    const admin = createClient(url, projectKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const since = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const { count: recentSame, error: dupError } = await admin
      .from("sent_emails")
      .select("id", { count: "exact", head: true })
      .eq("kind", kind)
      .eq("row_id", rowId)
      .eq("status", "sent")
      .gte("created_at", since(DUPLICATE_MINUTES));
    if (dupError) throw dupError;
    if ((recentSame ?? 0) > 0) {
      return fail(409, `המייל הזה כבר נשלח לפני כמה דקות. אפשר לשלוח אותו שוב בעוד ${DUPLICATE_MINUTES} דקות.`);
    }
    const { count: lastHour, error: rateError } = await admin
      .from("sent_emails")
      .select("id", { count: "exact", head: true })
      .eq("sent_by", userId)
      .gte("created_at", since(60));
    if (rateError) throw rateError;
    if ((lastHour ?? 0) >= MAX_PER_HOUR) {
      return fail(429, "נשלחו הרבה מיילים בשעה האחרונה. נסי שוב בעוד שעה.");
    }

    // 5. בונה את המייל, עם ההרשאות שלה
    // מזהה בצורה לא נכונה (22P02, למשל טקסט במקום מספר) נחשב כמו שורה שלא קיימת.
    const built = await k.build(userDb, rowId).catch((e) => {
      if ((e as { code?: string } | null)?.code === "22P02") return null;
      throw e;
    });
    if (!built) return fail(404, "לא מצאנו את השורה. אולי היא נמחקה.");
    const to = cleanAddress(built.to);
    if (!isEmail(to)) return fail(422, "אין בשורה הזו כתובת מייל תקינה. תקני את המייל, ונסי שוב.");

    // 6. שולחת, ורושמת
    const cfg = await loadEmailConfig();
    const sent = await sendEmail(cfg, { to: [{ email: to }], subject: built.subject, html: built.html, text: built.text });
    const { error: logError } = await admin.from("sent_emails").insert({
      kind,
      row_id: rowId,
      to_email: to,
      status: sent.ok ? "sent" : "failed",
      test_mode: TEST_MODE,
      sent_by: userId,
      provider_message_id: sent.id ?? null,
      error: sent.ok ? null : String(sent.error ?? "").slice(0, 300),
    });
    if (logError) {
      await logFunctionError({ source: FUNCTION_NAME, error: logError, level: "warning", userId, context: { kind, rowId, step: "sent_emails" } });
    }
    if (!sent.ok) {
      await logFunctionError({ source: FUNCTION_NAME, error: new Error(sent.error ?? "send failed"), userId, context: { kind, rowId } });
      return fail(502, "לא הצלחנו לשלוח את המייל. נסי שוב בעוד כמה דקות.");
    }

    // 7. הצליח
    return json({ ok: true, test: TEST_MODE });
  } catch (e) {
    await logFunctionError({ source: FUNCTION_NAME, error: e, userId, context: { kind, rowId } }).catch(() => {});
    return fail(500, "לא הצלחנו לשלוח את המייל. נסי שוב בעוד רגע.");
  }
});
