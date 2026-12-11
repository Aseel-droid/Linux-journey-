# IOB UPI Expense Tracker (Android → Google Sheets → Dashboard)

Tracks spending automatically from Indian Overseas Bank UPI debit SMS alerts:

```
Android SMS ──(MacroDroid, only "debited" + "-IOB")──► Apps Script doPost ──► Google Sheet
                                                                         │
                         Browser ◄── doGet (login screen) ◄── token check ┘
```

| File        | Purpose |
|-------------|---------|
| `Code.gs`   | Webhook (`doPost`), dashboard data API (`getDashboardData`), parser, security helpers |
| `Index.html`| Tailwind dashboard: login screen, monthly total, category breakdown, searchable log |

---

## Security model (what is and isn't protected)

| Threat | Mitigation |
|---|---|
| Secrets in code | None in code. `AUTH_TOKEN` lives only in **Script Properties**. The backend **fails closed**: if the property is missing or under 32 characters, every request is rejected. |
| Strangers posting fake transactions | `doPost` checks the token before reading anything else (constant-time SHA-256 comparison). |
| Strangers viewing your data | `doGet` returns only an empty login page. Data comes from `getDashboardData(token)` and **only** after the token is checked on the server. |
| Formula injection (`=HYPERLINK(...)` etc.) | Payee is restricted to safe characters, then leading `= + - @` (plus tabs, CR/LF, spaces) are stripped. Text columns are set to Plain-Text format. Amount is stored as a number. |
| XSS in the dashboard | Every value is rendered with `textContent`. `innerHTML` is never used. |
| Account number leakage | The regex starts matching **after** `a/c XXXXX67`, so the account number is never captured. The raw SMS is never stored or logged. |
| Duplicate SMS triggers | Reference number is unique; the check-and-write runs under `LockService`. |
| OTPs / personal SMS | The MacroDroid trigger (regex) only fires on texts that contain `debited`, then `-IOB`, and do **not** contain `OTP`, so OTPs never leave the phone. The server checks again and also rejects `credited`, `OTP` and `PIN` texts. |
| Brute-forcing the token | 32+ random characters is far too many to guess. Failed dashboard logins are slowed down by about 0.8 seconds. |

**Two honest limitations of Google Apps Script:**
1. **No real HTTP status codes.** `ContentService` always answers with HTTP 200. A rejected request gets the body `{"ok":false,"code":401,"message":"Unauthorized"}` and **nothing is written**. Status codes such as 401 cannot be set from Apps Script.
2. **The Web App must be "Anyone" access.** MacroDroid can't sign in to Google, so the URL is public. The token is the only gate, so treat it like a password.

---

## 1. Create the Sheet and paste the code

1. Go to **sheets.google.com** and create a blank spreadsheet, for example *Expense Tracker*. **Do not share it with anyone.**
2. Open **Extensions → Apps Script**.
3. In the editor, delete the default contents of `Code.gs` and paste in this repo's `Code.gs`.
4. Click **+ (Add a file) → HTML** and name it exactly `Index`. The editor adds `.html` for you. Paste in `Index.html`.
5. Click **💾 Save**.

The `Transactions` sheet and its headers are created automatically when the first transaction is logged.

## 2. Create and store the secret `AUTH_TOKEN`

1. **Generate a strong token** (at least 32 characters). Pick one way:
   - Use your password manager's generator (40+ characters, letters and digits).
   - On a computer, run `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`.
   - Or, in the Apps Script editor, pick `generateToken` in the function dropdown and click **Run**. Copy the value from the Execution log.

   Avoid quotes `"` and backslashes `\` in the token, because it gets pasted into a JSON body.
2. In the Apps Script editor, click **⚙️ Project Settings** in the left sidebar.
3. Scroll to **Script Properties → Add script property**.
   - **Property:** `AUTH_TOKEN`
   - **Value:** *(your token)*
4. Click **Save script properties**.
5. Save the token in your password manager. Never commit it, paste it into a chat, or put it in a file.

To rotate the token later, edit the property value. No redeploy is needed. Then update MacroDroid with the new value.

## 3. Test the parser (optional)

In the editor, choose `testParser` from the function dropdown and click **▶ Run**. Approve the permission prompt the first time. The log should show:
- the sample SMS accepted and parsed: `SNACKPETTI`, `48`, `2026-12-11`, `671187992601`, `Food & Snacks`
- the credit, OTP and personal texts rejected

## 4. Deploy as a Web App

1. Click **Deploy → New deployment**.
2. Click the gear icon next to *Select type* and choose **Web app**.
3. Fill in the fields:
   - **Description:** `v1`
   - **Execute as:** **Me** (the script writes to *your* sheet)
   - **Who has access:** **Anyone** (required so MacroDroid can reach it; the token protects it)
4. Click **Deploy**, then **Authorize access**.
   - Choose your account. You'll see *"Google hasn't verified this app"*, which is expected for your own script. Click **Advanced → Go to (project) (unsafe)** and then **Allow**.
   - The only permission requested should be to see and edit your spreadsheets. If anything else appears (Gmail, Drive, external services), stop and check the code.
5. Copy the **Web app URL**. It looks like `https://script.google.com/macros/s/AKfy.../exec`. This URL is not secret, but don't advertise it.

**Updating code later:** use **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy**. This keeps the same URL. *New deployment* creates a new URL.

## 5. Open the dashboard

- Open the Web app URL. You'll see the login screen. Enter your token and click **Unlock**.
- Alternatively, open `…/exec?token=YOUR_SECRET`. This works, but **the token then stays in your browser history**, so the password screen is the better choice. Use the URL form only on your own device.
- The token is kept in memory only. Click **Lock**, close the tab, or stay idle for 10 minutes, and you'll need to enter it again.

---

## 6. Android: MacroDroid macro

### 6.1 Install and set permissions
1. Install **MacroDroid** from the Play Store.
2. Allow the **SMS** permission when prompted. MacroDroid needs it to see incoming texts. The macro below makes sure only IOB debit alerts are ever **sent** anywhere.
3. Optional but recommended: in Android **Settings → Apps → MacroDroid → Battery**, choose **Unrestricted** so the macro isn't killed in the background.

### 6.2 Create the macro and trigger
1. **Macros → + (Add Macro)**. Name it `IOB Expense Logger`.
2. **Triggers → +** → **Phone/SMS** (called *Calls/SMS* on some versions) → **SMS Received**.
3. **From:** choose **Any Number** → **OK**.
4. The next screen shows the content options: **Any Content**, **Matches**, **Contains**, **Excludes**. Choose **Contains**.
5. In the text box, paste exactly:
   ```
   ^(?![\s\S]*[Oo][Tt][Pp])[\s\S]*debited[\s\S]*-IOB[\s\S]*$
   ```
6. Tick **Enable Regex**. (**Ignore Case** is not available with regex; that's fine, the pattern already catches `OTP`, `otp` and `Otp`.)
7. Tap **OK**. The Triggers section now shows the SMS Received trigger.

What this does: the macro starts **only** when the SMS contains `debited`, then `-IOB`, and does **not** contain `OTP`
(any capitalisation). Every other SMS, including every OTP, never starts the macro, so it is never sent anywhere.
You still **receive** all your SMS and OTPs normally. This only controls what MacroDroid sends.

*If your version has no regex option:* use `*debited*-IOB*` without regex. The server then still rejects and never
stores any OTP that slips through, but the OTP text would have left the phone, so prefer the regex.

### 6.3 Do NOT add an If clause
The trigger above already does all the filtering. The macro should be:
- **Trigger:** SMS Received (regex above)
- **Action:** HTTP Request (section 6.5)
- **Constraints:** none

If you added an empty **If / End If** while exploring, long-press each and **Delete** it.

### 6.4 Local variable for the token
1. In the macro editor, tap **⋮ → Local Variables** (or the *Local Variables* section at the bottom) → **+**.
2. Name: `iob_token`. Type: **String**. Value: *paste your token*.

### 6.5 HTTP Request action
1. **Actions → +** → **Web Interactions** → **HTTP Request**.
2. Settings:
   - **Request method:** `POST`
   - **URL:** your Web app URL (`https://script.google.com/macros/s/…/exec`)
   - **Content body / Body:** enable it and set the **Content type** to `application/json`
   - **Body:**
     ```json
     {"token":"{lv=iob_token}","sms":"{sms_message}"}
     ```
     `{lv=iob_token}` inserts the local variable and `{sms_message}` inserts the SMS text (MacroDroid Magic Text uses curly braces). You can type them exactly as shown, or insert them with the Magic Text button next to the box.
   - **Follow redirects:** **on**, if your version shows the option. Apps Script answers a POST with a 302 redirect to its response. The row is written before the redirect, so logging works either way.
   - **Allow any certificate / Trust all certificates:** **leave OFF.**
   - **Timeout:** 30 seconds.
   - **Block next action until complete:** **on**.
   - **Response:** choose **Save the response into a string variable** and create a local String variable `http_reply`.
3. **Actions → +** → **Notifications** → **Display Notification**. Title: `Expense logger`. Text: `{lv=http_reply}`.
   This shows the server's answer on your phone. You can delete it once everything works.
4. **OK → Save the macro (✔)** and make sure it's **enabled**.

### 6.6 Test end-to-end
**Test 1: connection check (writes nothing).** In the macro editor tap **⋮ → Test actions**. No SMS arrived, so
`{sms_message}` is empty and the script deliberately writes no row. The notification tells you if the connection works:

| Notification text | Meaning |
|---|---|
| `{"ok":false,"code":422,"message":"Ignored: invalid SMS"}` | ✅ URL and token are correct. Go to Test 2. |
| `{"ok":false,"code":401,"message":"Unauthorized"}` | Token mismatch: check `iob_token` against `AUTH_TOKEN` (no spaces), and that `AUTH_TOKEN` is 32+ characters. |
| A long HTML page / mentions Google sign-in | Deployment access isn't **Anyone**, or you used a `/dev` URL. Use the `/exec` URL. |
| `Script function not found: doPost` | Code not saved, or not deployed as a **new version**. |
| Empty | No internet, or the URL is wrong. Check MacroDroid's **System Log**. |

**Test 2: real logging.** From another phone, send yourself exactly:
```
Your a/c XXXXX67 debited for payee TESTSHOP for Rs. 1.00 on 2026-12-11, ref 999999999901.If not you, report to your bank immediately-IOB.
```
The notification should say `"message":"Logged"` and a `TESTSHOP` row should appear in the sheet. Delete that row afterwards.

**Test 3: OTP block.** From another phone send `debited OTP test -IOB`. Nothing should happen: no notification, no row.

You can also open the Apps Script editor → **Executions** (left sidebar) to see every `doPost` run.

### 6.7 Keep the token safe on the phone
- **Don't** export or share this macro to the MacroDroid template store, because that would publish your token.
- If you back up MacroDroid macros to cloud storage, remember the backup contains the token.
- Lost the phone? Change `AUTH_TOKEN` in Script Properties immediately. The old token stops working instantly.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Response is `401 Unauthorized` | Token mismatch (check for stray spaces), or `AUTH_TOKEN` is missing or shorter than 32 characters. |
| `Ignored: format not recognised` | IOB changed its SMS wording. Update `IOB_DEBIT_REGEX` in `Code.gs` and redeploy a **new version**. |
| No row and no response | The macro didn't fire: check the trigger text pattern and battery restrictions. Use MacroDroid's **System Log**. |
| Dashboard says *Invalid token* | You're using an old deployment URL, or the token changed. |
| Category is "Other" | Add a keyword to `CATEGORY_RULES` in `Code.gs`. Keywords match the start of words in the payee name. |
| Code changes not live | **Manage deployments → Edit → New version**. Saving the file alone doesn't update the `/exec` URL. |
