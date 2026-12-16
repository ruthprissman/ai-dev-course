// יעד: supabase/functions/_shared/ai.ts
//
// שכבת ה-AI של המערכת: קריאה אחת למודל, בכל שירות שמדבר בצורה של OpenAI (chat/completions).
// כך אותו קוד עובד עם OpenRouter (חינמי או בתשלום), עם Gemini של גוגל, ועם OpenAI. מחליפים שירות
// או מודל בסודות של Supabase, בלי לשנות קוד ובלי להעלות מחדש.
//
// שלושה סודות (מהסקיל ai-in-system, שלב 2):
//   AI_API_KEY   המפתח. סוד.
//   AI_BASE_URL  הכתובת של השירות. למשל https://openrouter.ai/api/v1
//                או https://generativelanguage.googleapis.com/v1beta/openai
//   AI_MODEL     שם המודל, כמו שהשירות כותב אותו. למשל openrouter/free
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

/** ⚠️ להתאים: שם המערכת והכתובת בייצור. OpenRouter מציג אותם ברשימת השימוש שלך (רשות). */
const APP_TITLE = "<שם המערכת>";
const APP_URL = "https://<הכתובת בייצור>";

export async function chat(cfg: AiConfig, messages: ChatMessage[], maxTokens = 1200): Promise<AiResult> {
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${cfg.apiKey}`,
      "Content-Type": "application/json",
    };
    if (cfg.baseUrl.includes("openrouter.ai")) {
      headers["HTTP-Referer"] = APP_URL;
      headers["X-Title"] = APP_TITLE;
    }
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: cfg.model, messages, temperature: 0.2, max_tokens: maxTokens }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = await res.text().catch(() => "");
    if (!res.ok) {
      const kind: AiFailure =
        res.status === 401 || res.status === 403 ? "key"
        : res.status === 402 ? "credit"
        : res.status === 429 ? "limit"
        : res.status >= 500 ? "busy"
        : "other";
      return { ok: false, kind, detail: `${res.status}: ${body.slice(0, 500)}` };
    }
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
