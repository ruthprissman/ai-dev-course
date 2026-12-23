// הסקריפט ששולח את המיילים של המערכת מחשבון ה-Gmail הזה.
//
// הוא יושב ב-script.google.com, בחשבון ששולח, ומתפרסם כאפליקציית אינטרנט (Web app). פונקציית
// השרת של המערכת שולחת לו בקשה אחת לכל מייל. הכתובת שלו פתוחה, ולכן הוא שולח רק כשבבקשה יש
// הסוד שכתוב כאן למטה. בלי הסוד הוא לא עושה כלום.
//
// לא משתפים את הפרויקט הזה עם אף אחת: מי שרואה את הקוד רואה את הסוד.
// שינית משהו? שמירה לא מספיקה: Deploy > Manage deployments > עריכה > New version > Deploy.
//
// רק MailApp ו-ContentService. שירות נוסף של גוגל ישנה את ההרשאות שמאשרים בפרסום.

var SECRET = '__GMAIL_SCRIPT_SECRET__';

var FIELDS = ['secret', 'check', 'to', 'subject', 'fromName', 'replyTo', 'text', 'html'];
var ADDRESS = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']{2,}$/;
var CONTROL = /[\u0000-\u001F\u007F]/;
var MAX_REQUEST_CHARS = 500000;
var MAX_MAIL_BYTES = 190000; // גוגל: עד 200KB למייל בחשבון רגיל

function doPost(e) {
  var result;
  try {
    result = handle_(e);
  } catch (err) {
    result = no_('error');
  }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function handle_(e) {
  if (!/^[0-9a-f]{64}$/.test(SECRET)) return no_('setup');

  var raw = e && e.postData && typeof e.postData.contents === 'string' ? e.postData.contents : '';
  if (!raw) return no_('bad_request');
  if (raw.length > MAX_REQUEST_CHARS) return no_('too_big');
  var b;
  try {
    b = JSON.parse(raw);
  } catch (err) {
    return no_('bad_request');
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return no_('bad_request');
  if (!same_(b.secret, SECRET)) return no_('secret');

  for (var key in b) {
    if (FIELDS.indexOf(key) === -1) return no_('bad_request');
  }

  // נכשל? ההרשאה לשלוח מיילים חסרה בחשבון.
  var left;
  try {
    left = MailApp.getRemainingDailyQuota();
  } catch (err) {
    console.error(String(err));
    return no_('auth');
  }
  if (b.check === true) return { ok: true, left: left };

  // נמענת אחת בלבד: בלי פסיקים, בלי רווחים ובלי סוגריים.
  if (!address_(b.to)) return no_('to');
  if (typeof b.subject !== 'string' || !b.subject || b.subject.length > 250 || CONTROL.test(b.subject)) return no_('subject');
  if (!optionalText_(b.text) || !optionalText_(b.html) || !(b.text || b.html)) return no_('body');
  if (utf8Length_(b.text || '') + utf8Length_(b.html || '') > MAX_MAIL_BYTES) return no_('too_big');
  if (b.replyTo !== undefined && !address_(b.replyTo)) return no_('reply_to');
  if (left < 1) return no_('quota');

  var mail = { to: b.to, subject: b.subject };
  if (b.text) mail.body = b.text;
  if (b.html) mail.htmlBody = b.html;
  if (b.replyTo) mail.replyTo = b.replyTo;
  var name = typeof b.fromName === 'string' ? b.fromName.replace(/[\u0000-\u001F\u007F<>"]/g, ' ').trim().slice(0, 100) : '';
  if (name) mail.name = name;

  try {
    MailApp.sendEmail(mail);
  } catch (err) {
    // הסיבה המלאה רק כאן, בעמוד Executions. ההודעות של גוגל מגיעות בשפת החשבון, ולכן לא מחפשים בהן מילים.
    console.error(String(err));
    return no_(remaining_() < 1 ? 'quota' : 'send');
  }
  return { ok: true, left: left - 1 };
}

function no_(code) {
  return { ok: false, error: code };
}

// עוברת תמיד על כל הסוד, גם כשהתו הראשון כבר שונה.
function same_(given, real) {
  var s = typeof given === 'string' ? given : '';
  var diff = s.length ^ real.length;
  for (var i = 0; i < real.length; i++) diff |= (s.charCodeAt(i) || 0) ^ real.charCodeAt(i);
  return diff === 0;
}

function address_(v) {
  return typeof v === 'string' && v.length <= 254 && ADDRESS.test(v) && !CONTROL.test(v);
}

function optionalText_(v) {
  return v === undefined || typeof v === 'string';
}

function remaining_() {
  try {
    return MailApp.getRemainingDailyQuota();
  } catch (err) {
    return 1;
  }
}

function utf8Length_(s) {
  var n = 0;
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdfff ? 2 : 3;
  }
  return n;
}
