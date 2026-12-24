// נשאר בסקיל, ולא עובר למערכת. Claude מריץ אותו כשמחברים Gmail (שלב 2ב).
//
// הסוד של הסקריפט נוצר כאן, נכנס לקוד שהיא מעתיקה, ועובר לסודות של Supabase, בלי להיות מודפס.
// כל הקבצים בתיקייה זמנית אחת, מחוץ למערכת, ונמחקים בסוף.
//
//   node gmail-setup.mjs code  <תיקייה> [--new]                     יוצר סוד, וכותב את הקוד המלא ל-code.txt
//   node gmail-setup.mjs check <תיקייה> <כתובת הסקריפט>             בודק את הסקריפט שפורסם, בלי לשלוח מייל
//   node gmail-setup.mjs env   <תיקייה> <כתובת> --test-to=<מייל>    כותב secrets.env, במצב בדיקה
//   node gmail-setup.mjs env   <תיקייה> <כתובת> --keep-mode         אותו דבר, בלי לגעת במצב (EMAIL_TEST_TO)
//   node gmail-setup.mjs clean <תיקייה>                             מוחק את code.txt ואת secrets.env

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), "gmail-script.template.gs");
const PLACEHOLDER = "__GMAIL_SCRIPT_SECRET__";
const URL_OK =
  /^https:\/\/script\.google\.com\/(?:macros|a\/macros\/[^\/\s?#]+|a\/[^\/\s?#]+\/macros)\/s\/[A-Za-z0-9_-]+\/exec$/;
const MAIL_OK = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']{2,}$/;

const [command, dir, ...rest] = process.argv.slice(2);
const say = (line) => process.stdout.write(`${line}\n`);
const stop = (line) => {
  process.stderr.write(`${line}\n`);
  process.exit(1);
};
if (!command || !dir) stop("usage: node gmail-setup.mjs code|check|env|clean <dir> ...");

const codeFile = join(dir, "code.txt");
const envFile = join(dir, "secrets.env");

function readSecret() {
  if (!existsSync(codeFile)) stop("no code.txt in this folder: run `code` first");
  const m = readFileSync(codeFile, "utf8").match(/^var SECRET = '([0-9a-f]{64})';/m);
  if (!m) stop("code.txt has no secret: run `code --new`");
  return m[1];
}

function readUrl() {
  const url = (rest[0] ?? "").trim();
  if (/\/dev$/.test(url)) stop("this is the /dev address, for testing only. Copy the Web app address, which ends in /exec");
  if (!URL_OK.test(url)) stop("not a web app address: https://script.google.com/macros/s/.../exec");
  return url;
}

async function check(url, secret) {
  let res, raw;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret, check: true }),
      signal: AbortSignal.timeout(40_000),
    });
    raw = await res.text();
  } catch (e) {
    return stop(e?.name === "TimeoutError" ? "timeout" : "network: script.google.com did not answer from this computer");
  }
  let answer = null;
  try {
    answer = JSON.parse(raw);
  } catch { /* דף HTML */ }
  if (answer?.ok === true) return say(`ok. recipients left today: ${Number(answer.left)}`);
  if (typeof answer?.ok === "boolean") return stop(`refused: ${/^[a-z_]{1,20}$/.test(answer.error) ? answer.error : "unknown"}`);
  const signIn = new URL(res.url || url).hostname === "accounts.google.com";
  return stop(signIn ? "sign_in: a Google sign-in page came back. Access is not Anyone" : `not_json: a web page came back (${res.status})`);
}

if (command === "code") {
  if (existsSync(codeFile) && !rest.includes("--new")) stop("code.txt already exists. Use it, or run again with --new for a new secret");
  const template = readFileSync(TEMPLATE, "utf8");
  if (template.split(PLACEHOLDER).length !== 2) stop("the template is damaged: download it again");
  mkdirSync(dir, { recursive: true });
  const secret = randomBytes(32).toString("hex");
  writeFileSync(codeFile, template.replace(PLACEHOLDER, secret), { mode: 0o600 });
  say("code.txt is ready, with a new secret inside");
} else if (command === "check") {
  await check(readUrl(), readSecret());
} else if (command === "env") {
  const url = readUrl();
  const testTo = rest.find((a) => a.startsWith("--test-to="))?.slice("--test-to=".length).trim().toLowerCase();
  if (testTo === undefined && !rest.includes("--keep-mode")) stop("choose --test-to=<email> or --keep-mode");
  if (testTo !== undefined && !MAIL_OK.test(testTo)) stop("--test-to is not an email address");
  const lines = [`GMAIL_SCRIPT_URL=${url}`, `GMAIL_SCRIPT_SECRET=${readSecret()}`];
  if (testTo !== undefined) lines.push(`EMAIL_TEST_TO=${testTo}`);
  writeFileSync(envFile, `${lines.join("\n")}\n`, { mode: 0o600 });
  say(`secrets.env is ready: ${lines.map((l) => l.split("=")[0]).join(", ")}`);
} else if (command === "clean") {
  for (const f of [codeFile, envFile]) rmSync(f, { force: true });
  try {
    rmdirSync(dir);
  } catch { /* יש בתיקייה עוד משהו, או שכבר נמחקה */ }
  say(existsSync(codeFile) || existsSync(envFile) ? "not deleted" : "deleted");
} else {
  stop("unknown command");
}
