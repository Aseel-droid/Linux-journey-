/**
 * IOB UPI Expense Tracker — Google Apps Script backend
 * ----------------------------------------------------
 * - doPost(e): webhook called by MacroDroid with { "token": "...", "sms": "..." }
 * - doGet(e):  serves the dashboard shell (NO data). Data is fetched only via
 *              getDashboardData(token) after the token is checked server-side.
 *
 * SECRETS: nothing is hardcoded. Set AUTH_TOKEN in
 *          Project Settings > Script Properties.
 *
 * NOTE ON STATUS CODES: Apps Script web apps cannot set an HTTP status code;
 * every ContentService response is sent as HTTP 200. Rejections are therefore
 * returned as JSON { "ok": false, "code": 401, "error": "Unauthorized" } and
 * NOTHING is written to the sheet.
 */

// ---------- Configuration (no secrets here) ----------
const SHEET_NAME = 'Transactions';
const HEADERS = ['Logged At', 'Txn Date', 'Payee', 'Amount (INR)', 'Category', 'Ref No'];
const MIN_TOKEN_LENGTH = 32;      // refuse to run with a weak token
const MAX_SMS_LENGTH = 400;       // IOB alerts are ~170 chars; reject anything huge
const MAX_DASHBOARD_ROWS = 5000;  // cap on rows sent to the browser

// Keyword -> category. First match wins. A keyword matches at the START of a word in the
// payee (so SNACK matches SNACKPETTI, but OLA does not match COCA COLA).
const CATEGORY_RULES = [
  ['Food & Snacks', ['SNACK', 'FOOD', 'SWIGGY', 'ZOMATO', 'CAFE', 'COFFEE', 'TEA', 'BAKERY', 'BAKES',
                     'HOTEL', 'RESTAURANT', 'BIRYANI', 'PIZZA', 'BURGER', 'DOMINOS', 'KFC', 'MCDONALD',
                     'JUICE', 'SWEETS', 'MESS', 'CANTEEN', 'DHABA', 'KITCHEN']],
  ['Groceries',     ['GROCER', 'MART', 'SUPERMARKET', 'BIGBASKET', 'BLINKIT', 'ZEPTO', 'DMART',
                     'INSTAMART', 'KIRANA', 'VEG', 'FRUIT', 'MILK', 'DAIRY', 'AAVIN', 'STORES']],
  ['Travel',        ['UBER', 'OLA', 'RAPIDO', 'IRCTC', 'REDBUS', 'METRO', 'RAILWAY', 'BUS', 'TRAVEL',
                     'PETROL', 'FUEL', 'HPCL', 'BPCL', 'IOCL', 'INDIAN OIL', 'SHELL', 'PARKING',
                     'FASTAG', 'TOLL', 'MAKEMYTRIP', 'AUTO', 'CAB']],
  ['Shopping',      ['AMAZON', 'FLIPKART', 'MYNTRA', 'AJIO', 'MEESHO', 'NYKAA', 'TRENDS', 'DECATHLON',
                     'SHOP', 'FASHION', 'TEXTILE', 'SILKS', 'FOOTWEAR', 'ELECTRONICS', 'CROMA']],
  ['Bills & Recharge', ['AIRTEL', 'JIO', 'VODAFONE', 'BSNL', 'RECHARGE', 'ELECTRICITY',
                     'TNEB', 'TANGEDCO', 'BROADBAND', 'GAS', 'INDANE', 'BILL', 'DTH', 'TATAPLAY']],
  ['Entertainment', ['NETFLIX', 'SPOTIFY', 'HOTSTAR', 'PRIME', 'BOOKMYSHOW', 'PVR', 'INOX', 'CINEMA',
                     'THEATRE', 'GAME', 'YOUTUBE']],
  ['Health',        ['PHARMA', 'MEDICAL', 'MEDICALS', 'CLINIC', 'HOSPITAL', 'APOLLO', 'MEDPLUS',
                     'HEALTH', 'DENTAL', 'LAB', 'DIAGNOSTIC']],
  ['Education',     ['COLLEGE', 'SCHOOL', 'UNIVERSITY', 'BOOK', 'COURSE', 'UDEMY', 'COURSERA',
                     'XEROX', 'STATIONERY', 'EXAM', 'FEES']],
];
const DEFAULT_CATEGORY = 'Other';

// ======================================================================
// WEBHOOK
// ======================================================================

function doPost(e) {
  try {
    // 1. Parse JSON body. Never log the body: it contains the token and SMS.
    if (!e || !e.postData || typeof e.postData.contents !== 'string') {
      return jsonResponse_(400, 'Bad Request');
    }
    let body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (err) {
      return jsonResponse_(400, 'Bad Request');
    }
    if (!body || typeof body !== 'object') return jsonResponse_(400, 'Bad Request');

    // 2. Authenticate BEFORE looking at anything else.
    if (!isValidToken_(body.token)) {
      return jsonResponse_(401, 'Unauthorized');
    }

    // 3. Strict SMS filtering.
    const sms = typeof body.sms === 'string' ? body.sms : '';
    if (!sms || sms.length > MAX_SMS_LENGTH) return jsonResponse_(422, 'Ignored: invalid SMS');
    if (!isIobDebitSms_(sms)) return jsonResponse_(200, 'Ignored: not an IOB debit alert', true);

    // 4. Parse (account number is never captured).
    const txn = parseIobDebitSms_(sms);
    if (!txn) return jsonResponse_(422, 'Ignored: format not recognised');

    // 5. Write with a lock so two simultaneous deliveries cannot both pass the dedupe check.
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(15000)) return jsonResponse_(503, 'Busy, retry');
    try {
      const sheet = getSheet_();
      if (refExists_(sheet, txn.ref)) {
        return jsonResponse_(200, 'Duplicate ignored', true);
      }
      const row = [
        new Date(),
        sanitizeCell_(txn.date),
        sanitizeCell_(txn.payee),
        txn.amount,                    // number, not text
        sanitizeCell_(txn.category),
        sanitizeCell_(txn.ref),
      ];
      sheet.appendRow(row);
    } finally {
      lock.releaseLock();
    }
    return jsonResponse_(200, 'Logged', true);
  } catch (err) {
    // Log only the error type/message, never the payload.
    console.error('doPost error: ' + (err && err.message));
    return jsonResponse_(500, 'Server error');
  }
}

// ======================================================================
// DASHBOARD
// ======================================================================

/**
 * Serves ONLY the login/dashboard shell. No sheet data is embedded here.
 * If ?token=... is present, the page reads it client-side and still has to
 * pass the server-side check in getDashboardData().
 */
function doGet(e) {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Expense Tracker')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    // Default X-Frame-Options protection is kept (no ALLOWALL) to prevent clickjacking.
    .setSandboxMode(HtmlService.SandboxMode.IFRAME);
}

/**
 * Called from Index.html via google.script.run.
 * Returns aggregated data only if the token is valid.
 */
function getDashboardData(token) {
  if (!isValidToken_(token)) {
    // Small delay slows down online guessing (token entropy is the real defence).
    Utilities.sleep(800);
    return { ok: false, code: 401, error: 'Unauthorized' };
  }

  const sheet = getSheet_();
  const lastRow = sheet.getLastRow();
  const rows = [];
  if (lastRow >= 2) {
    const startRow = Math.max(2, lastRow - MAX_DASHBOARD_ROWS + 1);
    const values = sheet.getRange(startRow, 2, lastRow - startRow + 1, 5).getDisplayValues();
    // columns: Txn Date | Payee | Amount | Category | Ref
    values.forEach(function (r) {
      const date = String(r[0]).trim();
      const amount = parseFloat(String(r[2]).replace(/[^0-9.]/g, ''));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isFinite(amount)) return;
      rows.push({
        date: date,
        payee: String(r[1]),
        amount: Math.round(amount * 100) / 100,
        category: String(r[3]) || DEFAULT_CATEGORY,
        ref: String(r[4]),
      });
    });
  }
  rows.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });

  const months = {};
  rows.forEach(function (t) { months[t.date.slice(0, 7)] = true; });

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    months: Object.keys(months).sort().reverse(),
    transactions: rows,
  };
}

// ======================================================================
// PARSING & SECURITY HELPERS
// ======================================================================

/** Strict gate: must look like an IOB debit alert and nothing else. */
function isIobDebitSms_(sms) {
  const s = String(sms);
  if (!/\bdebited\b/i.test(s)) return false;
  if (s.indexOf('-IOB') === -1) return false;               // exact, case-sensitive signature
  if (/\bcredited\b/i.test(s)) return false;                // ignore credits / reversals
  if (/\b(OTP|one[\s-]?time\s+password|PIN)\b/i.test(s)) return false; // never process OTPs
  return true;
}

/**
 * Example:
 * "Your a/c XXXXX67 debited for payee SNACKPETTI for Rs. 48.00 on 2026-12-11,
 *  ref 671187992601.If not you, report to your bank immediately-IOB."
 *
 * The regex starts AFTER the account number, so it is never captured or stored.
 */
const IOB_DEBIT_REGEX =
  /debited\s+for\s+payee\s+(.{1,80}?)\s+for\s+Rs\.?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s+on\s+(\d{4}-\d{2}-\d{2})\s*,?\s*ref\s*(?:no\.?)?\s*:?\s*(\d{6,20})/i;

function parseIobDebitSms_(sms) {
  const m = String(sms).replace(/\s+/g, ' ').match(IOB_DEBIT_REGEX);
  if (!m) return null;

  const payee = cleanPayee_(m[1]);
  const amount = parseFloat(m[2].replace(/,/g, ''));
  const date = m[3];
  const ref = m[4];

  if (!payee || !isFinite(amount) || amount <= 0 || amount > 10000000) return null;
  if (!isValidIsoDate_(date)) return null;

  return {
    payee: payee,
    amount: Math.round(amount * 100) / 100,
    date: date,
    ref: ref,
    category: categorize_(payee),
  };
}

/** Allow-list characters, collapse whitespace, cap length, then formula-sanitize. */
function cleanPayee_(raw) {
  let p = String(raw).replace(/[^A-Za-z0-9 &.\-_'\/()]/g, '').replace(/\s+/g, ' ').trim();
  p = p.slice(0, 60);
  p = sanitizeCell_(p);
  return p;
}

function categorize_(payee) {
  const p = String(payee).toUpperCase();
  for (let i = 0; i < CATEGORY_RULES.length; i++) {
    const keywords = CATEGORY_RULES[i][1];
    for (let j = 0; j < keywords.length; j++) {
      const kw = keywords[j].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp('(^|[^A-Z0-9])' + kw).test(p)) return CATEGORY_RULES[i][0];
    }
  }
  return DEFAULT_CATEGORY;
}

/**
 * Formula-injection defence: strip leading = + - @ (plus tab/CR/LF/space,
 * which can be used to smuggle them) repeatedly until none remain.
 */
function sanitizeCell_(value) {
  let s = String(value == null ? '' : value);
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ''); // control chars
  s = s.replace(/^[=+\-@\t\r\n ]+/, '');
  return s;
}

function isValidIsoDate_(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const parts = d.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return dt.getUTCFullYear() === parts[0] && dt.getUTCMonth() === parts[1] - 1 && dt.getUTCDate() === parts[2];
}

/** Constant-time token comparison against the Script Property. Fails closed. */
function isValidToken_(supplied) {
  const expected = PropertiesService.getScriptProperties().getProperty('AUTH_TOKEN');
  if (!expected || expected.length < MIN_TOKEN_LENGTH) {
    console.error('AUTH_TOKEN missing or shorter than ' + MIN_TOKEN_LENGTH + ' chars; rejecting all requests.');
    return false;
  }
  if (typeof supplied !== 'string' || supplied.length === 0 || supplied.length > 512) return false;

  // Compare SHA-256 digests so lengths are equal and timing does not leak the prefix.
  const a = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, supplied, Utilities.Charset.UTF_8);
  const b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, expected, Utilities.Charset.UTF_8);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ^ b[i]);
  return diff === 0;
}

// ======================================================================
// SHEET HELPERS
// ======================================================================

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    // Store text columns as plain text so nothing is ever interpreted as a formula
    // and the ref number never turns into scientific notation.
    sheet.getRange('B:C').setNumberFormat('@');
    sheet.getRange('E:F').setNumberFormat('@');
    sheet.getRange('D:D').setNumberFormat('#,##0.00');
  }
  return sheet;
}

function refExists_(sheet, ref) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const finder = sheet.getRange(2, 6, lastRow - 1, 1)
    .createTextFinder(String(ref))
    .matchEntireCell(true);
  return finder.findNext() !== null;
}

function jsonResponse_(code, message, ok) {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: !!ok, code: code, message: message }))
    .setMimeType(ContentService.MimeType.JSON);
}

// ======================================================================
// MANUAL TESTS — run from the editor (Run ▶). They never touch AUTH_TOKEN.
// ======================================================================

function testParser() {
  const samples = [
    'Your a/c XXXXX67 debited for payee SNACKPETTI for Rs. 48.00 on 2026-12-11, ref 671187992601.If not you, report to your bank immediately-IOB.',
    'Your a/c XXXXX67 credited for Rs. 500.00 on 2026-12-11, ref 123456789012-IOB.',
    '123456 is your OTP for debited txn -IOB',
    'Hey, are you coming tonight?',
  ];
  samples.forEach(function (s) {
    const gate = isIobDebitSms_(s);
    console.log(JSON.stringify({ accepted: gate, parsed: gate ? parseIobDebitSms_(s) : null }));
  });
}

/** One-time helper: prints a strong random token you can paste into Script Properties. */
function generateToken() {
  const bytes = [];
  for (let i = 0; i < 4; i++) bytes.push(Utilities.getUuid());
  const raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes.join(':') + Date.now());
  const token = Utilities.base64EncodeWebSafe(raw).replace(/=+$/, '');
  console.log('Copy this into Script Properties as AUTH_TOKEN, then clear the log:\n' + token);
}
