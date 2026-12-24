// יעד: app/src/components/AgentAuto.tsx
//
// הסוכן, חלק ב: שלושה רכיבים, שנכנסים לפאנל של הסוכן שכבר יש במסך.
//
//   <RejectReasons onReject onCancel />    נפתח בלחיצה על "דחייה": לחיצה אחת על סיבה, והערה רשות.
//   <DoneActions rows describe onUndone /> מה בוצע: "בוצע לבד" או "אושר ובוצע", עם "ביטול".
//   <AgentAutoPanel refreshKey />          רק לבעלת העסק: כל פעולה, המתג שלה, ו"לכבות הכול".
//                                          refreshKey: מספר שעולה אחרי כל הרצה, החלטה וביטול.
//
// ⚠️ להתאים: העיצוב, לפי סקיל המותג ולפי הרכיבים שכבר יש במערכת (כפתור, מתג, כרטיס). כאן יש רק
// מבנה, טקסטים ונגישות. describe היא הפונקציה שהפאנל כבר משתמש בה: פעולה וארגומנטים → משפט,
// עם השם מהמידע שבמסך.

import { useCallback, useEffect, useState } from "react";
import { type ActionArgs, AGENT_ACTIONS, AGENT_TASKS } from "../lib/ai-agent-actions";
import {
  allOff,
  type AutoRow,
  autoStatus,
  canTurnOn,
  type DoneAction,
  isReversible,
  REJECT_REASONS,
  type RejectReason,
  setAuto,
  undoProposal,
  whyText,
} from "../lib/ai-agent-auto";

/** למה פעולה דלוקה חזרה לחכות לאישור (off_reason במסד). כיבוי של בעלת העסק עצמה לא מוצג. */
const BACK: Record<string, string> = {
  too_many_bad: "כי היו דחיות או ביטולים.",
  few_decisions: "כי המספרים השתנו.",
  model_changed: "כי המודל הוחלף.",
};

const when = (iso: string) => new Date(iso).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" });

export function RejectReasons(props: { onReject: (reason: RejectReason, note: string) => void; onCancel: () => void }) {
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  return (
    <fieldset className="agent-reject" disabled={sent}>
      <legend>למה לא? הסוכן ילמד מזה.</legend>
      <label>
        הערה, רשות (בלי מייל וטלפון)
        <input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="agent-reject-reasons">
        {REJECT_REASONS.map((r) => (
          <button key={r.code} type="button" onClick={() => { setSent(true); props.onReject(r.code, note); }}>
            {r.label}
          </button>
        ))}
        <button type="button" onClick={props.onCancel}>חזרה</button>
      </div>
    </fieldset>
  );
}

export function DoneActions(props: {
  rows: DoneAction[];
  describe: (action: string, args: ActionArgs) => string;
  onUndone: (row: DoneAction) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const undo = async (row: DoneAction) => {
    setBusy(row.id);
    setMessage("");
    const r = await undoProposal(row);
    setBusy(null);
    setMessage(r.ok ? "בוטל." : r.message);
    if (r.ok) props.onUndone(row);
  };
  return (
    <section aria-label="מה בוצע">
      <ul className="agent-done">
        {props.rows.map((row) => (
          <li key={row.id}>
            <strong>{row.undone ? "בוצע, ובוטל" : row.alone ? "בוצע לבד" : "אושר ובוצע"}</strong>{" "}
            <span>{props.describe(row.action, row.args)}</span>{" "}
            <bdi>{when(row.at)}</bdi>
            {row.reason && <p>{row.reason}</p>}
            {!row.finished && <p>לא נרשם שהפעולה הסתיימה. כדאי לבדוק במסך אם היא קרתה.</p>}
            {row.finished && !row.undone && row.undoData && isReversible(AGENT_ACTIONS[row.action]) && (
              <button
                type="button"
                disabled={busy !== null}
                aria-label={`ביטול: ${props.describe(row.action, row.args)}`}
                onClick={() => undo(row)}
              >
                ביטול
              </button>
            )}
          </li>
        ))}
      </ul>
      <p role="status">{message}</p>
    </section>
  );
}

export function AgentAutoPanel(props: { refreshKey?: number }) {
  const [rows, setRows] = useState<AutoRow[] | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const show = useCallback((r: AutoRow[] | null) => {
    setRows(r);
    setState(r ? "ready" : "failed");
  }, []);
  useEffect(() => {
    let open = true;
    void autoStatus().then((r) => {
      if (!open) return;
      show(r);
      setMessage("");
    });
    return () => { open = false; };
  }, [show, props.refreshKey]);

  const act = async (run: () => Promise<{ ok: true } | { ok: false; message: string }>, done: string) => {
    setBusy(true);
    const r = await run();
    show(await autoStatus());
    setMessage(r.ok ? done : r.message);
    setBusy(false);
  };

  if (state === "loading") return <p>טוען...</p>;
  if (state === "failed" || !rows) {
    return <p>לא הצלחנו לטעון. <button type="button" onClick={() => void autoStatus().then(show)}>לנסות שוב</button></p>;
  }
  const rules = rows[0];
  return (
    <section aria-labelledby="agent-auto-title">
      <h2 id="agent-auto-title">מה הסוכן מבצע לבד</h2>
      <p>לבד: בלי לחכות לאישור, כשמפעילים את הסוכן. הוא לא רץ מעצמו, וכל פעולה כזו אפשר לבטל.</p>
      {rules && (
        <p>
          אפשר להדליק פעולה אחרי {rules.min_decisions} החלטות, אם ב-{rules.min_decisions} האחרונות{" "}
          {rules.max_bad === 0
            ? "אין אף דחייה או ביטול"
            : rules.max_bad === 1
            ? "יש לכל היותר דחייה אחת או ביטול אחד"
            : `יש לכל היותר ${rules.max_bad} דחיות או ביטולים`}. ביטול נספר כדחייה.
        </p>
      )}
      <ul className="agent-auto">
        {rows.map((row) => {
          const name = AGENT_ACTIONS[row.action]?.label ?? row.action;
          const back = row.enabled ? undefined : BACK[row.off_reason ?? ""];
          return (
            <li key={`${row.task}/${row.action}`}>
              <strong>{name}</strong> <span>({AGENT_TASKS[row.task] ?? row.task})</span>
              <p>
                החלטות עד עכשיו: <bdi>{row.decisions}</bdi>. {whyText(row)}
              </p>
              {back && row.off_at && (
                <p className="agent-auto-back">
                  ב-<bdi>{when(row.off_at)}</bdi> חזרה מעצמה לחכות לאישור, {back}
                </p>
              )}
              {row.effect === "reversible" && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={row.enabled}
                  aria-label={`${name}: לבצע לבד`}
                  disabled={busy || (!row.enabled && !canTurnOn(row))}
                  onClick={() =>
                    void act(() => setAuto(row, !row.enabled), row.enabled ? "כבוי. הפעולה מחכה לאישור." : "דלוק. הפעולה תבוצע לבד.")}
                >
                  {row.enabled ? "לבד: דלוק" : "לבד: כבוי"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <button type="button" disabled={busy || !rows.some((r) => r.enabled)} onClick={() => void act(allOff, "הכול כבוי. כל הפעולות מחכות לאישור.")}>
        לכבות הכול
      </button>
      <p role="status">{message}</p>
    </section>
  );
}
