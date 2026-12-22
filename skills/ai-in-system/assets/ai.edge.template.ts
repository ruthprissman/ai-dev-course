// יעד: supabase/functions/_shared/ai.ts
//
// שכבת ה-AI של המערכת: קריאה אחת למודל.
// עובד עם OpenRouter (חינמי או בתשלום), Gemini של גוגל ו-GPT ישירות (בצורה של OpenAI, chat/completions),
// ועם Claude ישירות (בצורה של Anthropic, messages). מחליפים שירות או מודל בסודות של Supabase,
// בלי לשנות קוד ובלי להעלות מחדש.
//
// שלושה סודות (מהסקיל ai-in-system, שלב 2):
//   AI_API_KEY   המפתח. סוד.
//   AI_BASE_URL  הכתובת של השירות. למשל https://openrouter.ai/api/v1
//                או https://generativelanguage.googleapis.com/v1beta/openai
//                או https://api.openai.com/v1 או https://api.anthropic.com/v1
//   AI_MODEL     שם המודל, כמו שהשירות כותב אותו. למשל openrouter/free או claude-haiku-5-5
//
// הכללים:
// • המפתח נקרא רק כאן, בשרת. לא בדפדפן, לא בקוד, לא בשיחה.
// • שגיאה מהשירות לא מוצגת כמו שהיא: היא חוזרת עם סוג (kind), והמסך מקבל משפט בעברית.
// • כל קריאה עם תקרת זמן, כדי שהפונקציה לא תיתקע.

export type AiConfig = { baseUrl: string; apiKey: string; model: string };

export function loadAiConfig(): AiConfig {
  const apiKey = Deno.env.get("AI_API_KEY") ?? "";
  const baseUrl = (Deno.env.get("AI_BASE_URL") ?? "").trim().replace(/\/+$/, "");
  const model = (Deno.env.get("AI_MODEL") ?? "").trim();
  if (!apiKey || !baseUrl || !model) throw new Error("missing AI_API_KEY / AI_BASE_URL / AI_MODEL in Supabase secrets");
  if (!baseUrl.startsWith("https://")) throw new Error("AI_BASE_URL must start with https://");
  return { apiKey, baseUrl, model };
}

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/** סוגי תקלות, כדי שהמסך יגיד משפט נכון. */
export type AiFailure = "key" | "credit" | "limit" | "busy" | "bad_answer" | "other";

export type AiResult = { ok: true; text: string } | { ok: false; kind: AiFailure; detail: string };

/** ⚠️ להתאים: שם המערכת באנגלית, והכתובת בייצור. OpenRouter מציג אותם ברשימת השימוש שלך (רשות).
 *  השם רק באותיות לטיניות: כותרת של בקשת HTTP לא מקבלת עברית, ועם עברית כל קריאה הייתה נכשלת. */
const APP_TITLE = "<System name in English>";
const APP_URL = "https://<הכתובת בייצור>";

const isAsciiHeader = (v: string) => /^[\x20-\x7E]+$/.test(v) && !v.includes("<");

/** סוג התקלה: קודם לפי הסוג והקוד שהשירות כותב בשגיאה, ואם אין, לפי קוד התשובה.
 *  חשוב בקרדיט: ב-OpenAI קרדיט שנגמר, או תקרה חודשית, חוזרים כ-429, כמו מגבלת קצב,
 *  וב-Anthropic תקרה חודשית חוזרת כ-429 עם enforced_spend_limit_reached. */
function failureKind(status: number, body = ""): AiFailure {
  let type = "", code = "";
  try {
    const e = JSON.parse(body)?.error;
    type = typeof e?.type === "string" ? e.type : "";
    code = typeof e?.code === "string" ? e.code
      : typeof e?.details?.error_code === "string" ? e.details.error_code : "";
  } catch { /* לא JSON: לפי קוד התשובה */ }
  const CREDIT_CODES = [
    "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded",
    "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded", "insufficient_quota",
    "enforced_spend_limit_reached",
  ];
  if (type === "billing_error" || type === "insufficient_quota" || CREDIT_CODES.includes(code)) return "credit";
  if (type === "authentication_error" || type === "permission_error") return "key";
  if (type === "rate_limit_error") return "limit";
  if (type === "overloaded_error" || type === "api_error") return "busy";
  return status === 401 || status === 403 ? "key"
    : status === 402 ? "credit"
    : status === 429 ? "limit"
    : status >= 500 ? "busy"
    : "other";
}

/** Claude ישירות, בצורה של Anthropic (POST /v1/messages). ההוראות הולכות בשדה system נפרד,
 *  ובלי temperature: במודלים החדשים של Claude ערך אחר מברירת המחדל נדחה. */
async function chatAnthropic(cfg: AiConfig, messages: ChatMessage[], timeoutMs: number): Promise<AiResult> {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  // הודעות רצופות מאותו צד מתאחדות, כי Anthropic דורש user ו-assistant לסירוגין
  const turns: { role: "user" | "assistant"; content: string }[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const last = turns[turns.length - 1];
    if (last && last.role === m.role) last.content += `\n\n${m.content}`;
    else turns.push({ role: m.role, content: m.content });
  }
  const res = await fetch(`${cfg.baseUrl}/messages`, {
    method: "POST",
    headers: {
      "x-api-key": cfg.apiKey,
      "anthropic-version": "2026-10-21",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 8000,
      // מאמץ נמוך: המשימה קצרה (לקרוא ולהציע), וכך התשובה מהירה וזולה.
      // רק במודלים מ-Claude 5 ואילך: מודל ישן יותר עלול לדחות את ההגדרה הזאת
      // (לכן הסקיל מציע רק claude-opus-5-5 או claude-haiku-5-5)
      output_config: { effort: "low" },
      ...(system ? { system } : {}),
      messages: turns,
    }),
    signal: AbortSignal.timeout(Math.max(1_000, timeoutMs)),
  });
  const body = await res.text().catch(() => "");
  if (!res.ok) return { ok: false, kind: failureKind(res.status, body), detail: `${res.status}: ${body.slice(0, 500)}` };
  let text = "";
  try {
    const j = JSON.parse(body);
    if (j?.stop_reason === "refusal") return { ok: false, kind: "bad_answer", detail: "refusal" };
    const blocks: { type?: string; text?: string }[] = Array.isArray(j?.content) ? j.content : [];
    text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
  } catch {
    return { ok: false, kind: "bad_answer", detail: `not json: ${body.slice(0, 300)}` };
  }
  if (!text.trim()) return { ok: false, kind: "bad_answer", detail: "empty answer" };
  return { ok: true, text };
}

export async function chat(cfg: AiConfig, messages: ChatMessage[], timeoutMs = 60_000): Promise<AiResult> {
  try {
    if (cfg.baseUrl.includes("api.anthropic.com")) return await chatAnthropic(cfg, messages, timeoutMs);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${cfg.apiKey}`,
      "Content-Type": "application/json",
    };
    const openrouter = cfg.baseUrl.includes("openrouter.ai");
    if (openrouter) {
      if (isAsciiHeader(APP_URL)) headers["HTTP-Referer"] = APP_URL;
      if (isAsciiHeader(APP_TITLE)) {
        headers["X-OpenRouter-Title"] = APP_TITLE;
        headers["X-Title"] = APP_TITLE;
      }
    }
    // תקרת אורך לתשובה רק ב-OpenRouter. ב-Gemini וב-GPT, מודל שחושב לפני שהוא עונה היה יכול לגמור
    // את התקרה על המחשבה, ולהחזיר תשובה ריקה.
    // ב-GPT ישירות בלי temperature: במודלים החדשים של OpenAI ערך אחר מברירת המחדל נדחה.
    const openai = cfg.baseUrl.includes("api.openai.com");
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        messages,
        ...(openai ? {} : { temperature: 0.2 }),
        ...(openrouter ? { max_tokens: 1500 } : {}),
      }),
      signal: AbortSignal.timeout(Math.max(1_000, timeoutMs)),
    });
    const body = await res.text().catch(() => "");
    if (!res.ok) return { ok: false, kind: failureKind(res.status, body), detail: `${res.status}: ${body.slice(0, 500)}` };
    let text = "";
    try {
      const j = JSON.parse(body);
      // יש שירותים שמחזירים שגיאה עם קוד 200, בתוך התשובה
      if (j?.error) {
        const code = Number(j.error.code);
        const kind: AiFailure = code === 429 ? "limit" : code === 402 ? "credit" : code === 401 ? "key" : "busy";
        return { ok: false, kind, detail: `200+error: ${JSON.stringify(j.error).slice(0, 500)}` };
      }
      text = String(j?.choices?.[0]?.message?.content ?? "");
    } catch {
      return { ok: false, kind: "bad_answer", detail: `not json: ${body.slice(0, 300)}` };
    }
    if (!text.trim()) return { ok: false, kind: "bad_answer", detail: "empty answer" };
    return { ok: true, text };
  } catch (e) {
    const timeout = e instanceof DOMException && e.name === "TimeoutError";
    return { ok: false, kind: timeout ? "busy" : "other", detail: e instanceof Error ? e.message : String(e) };
  }
}

/** מוציא את אובייקט ה-JSON הראשון מתוך תשובה של מודל. מתעלם מ"מחשבות" (<think>) ומגדרות קוד. */
export function extractJson(text: string): Record<string, unknown> | null {
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```(?:json)?/gi, "");
  const start = t.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        try {
          const v = JSON.parse(t.slice(start, i + 1));
          return v && typeof v === "object" && !Array.isArray(v) ? v : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** המשפט למסך, לכל סוג תקלה. הפרטים הולכים ליומן השגיאות. */
export function failureMessage(kind: AiFailure): string {
  switch (kind) {
    case "key":
      return "שירות ה-AI לא מקבל את המפתח. צריך לבדוק את ההגדרות. הפרטים ביומן השגיאות.";
    case "credit":
      return "נגמר הקרדיט בשירות ה-AI. אפשר להוסיף קרדיט, או לעבור למודל חינמי.";
    case "limit":
      return "הגעת למגבלה של שירות ה-AI לעכשיו. נסי שוב בעוד כמה דקות. במודל חינמי יש גם מגבלה יומית.";
    case "busy":
      return "שירות ה-AI עמוס או איטי כרגע. נסי שוב בעוד כמה דקות.";
    case "bad_answer":
      return "הסוכן לא החזיר תשובה מסודרת. נסי שוב. אם זה חוזר, כדאי לבחור מודל אחר.";
    default:
      return "הסוכן לא הצליח לעבוד כרגע. נסי שוב בעוד רגע.";
  }
}
