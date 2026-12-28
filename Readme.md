# TagScanner 2.5.9

TagScanner is a Chrome extension that gives Adobe Tags (Launch / Data Collection) implementers a deep, instant view into their deployed property — without leaving the browser.

## What it does

TagScanner reads your active Adobe Tags container directly from the page and surfaces the information in a structured, searchable interface. No external logins, no API keys, no property access required beyond what is already deployed on the page.

Inspection is local and anonymous. Downloads and hosted AI require email or Google sign-in. Optional usage analytics is off by default and can be changed through **Analytics choices** in the sidebar. See the bundled [privacy policy](privacy.html) for account storage, transactional emails, AI history and data-sharing details.

Detection works on tabs that were open before installation: the popup injects the bundled bridge in Chrome's MAIN world and waits up to 12 seconds for the actual Adobe Tags snapshot, including dynamically loaded libraries. **Refresh Tab Now** waits for the website reload to complete (up to 30 seconds), then rescans automatically. This uses `activeTab`, not permanent access to every website; denied tab access and reload failures are reported explicitly.

Version 2.5.9 narrows permanent host access to Adobe-hosted scripts and the exact AWS/analytics service origins. Custom Azure/Ollama/backend endpoints request site access on demand, with separate confirmation before property data or code is shared. Code used by the extension is bundled; downloaded Adobe code is treated only as export text. See [Chrome Store submission requirements](docs/CHROME_STORE_COMPLIANCE_SCAN.md) before publishing.

---

## Features

### Property Overview
- **Component Summary** — quick count of rules, data elements, and extensions at a glance
- **Usage Analysis** — identifies unused data elements and rules that are adding payload without contributing to any active logic
- **Size Analysis** — breaks down the size contribution of each component to help reduce library weight

### Detailed Views
- **Data Elements** — complete list with type, extension, custom code preview, filtering, and sorting. Rule-usage details show configured settings inline and retrieve hosted Adobe custom code as text, with highlighted references, source URLs, and explicit retrieval errors. Data element references are not evaluated.
- **Rules** — full overview of every rule with its events, conditions, and actions
- **Extensions** — installed extensions with version info and usage details
- **Flow View** — visual map of how rules, data elements, and extensions interconnect

### AI Features *(requires sign-in)*
- **AI Health Scan** — analyses your entire property and returns a health score, grade, critical issues, warnings, and prioritised recommendations
- **Code Explain** — paste or open any custom code block and get a plain-English explanation of what it does, what data it reads, what it returns, and any risks
- **Ask AI** — conversational interface to ask questions about your specific property (e.g. "which rules fire on every page?", "are there any unused data elements?")
- **AI Query History** — review past AI responses and re-open them at any time

The Monitor beta has been removed. AI Health Scan remains available on demand; automatic deployment monitoring and simulated deployments are no longer offered.

### Export & Documentation
- **Sign-in Required for Downloads** — browse and inspect anonymously; Excel, PDF, and remaining legacy downloads require email or Google sign-in. The requested download resumes after successful sign-in; cancelling leaves browsing available without downloading or fetching hosted code.
- **PDF Export** — download a complete implementation summary as a PDF
- **Excel Export** — export component details for use in spreadsheets or reports
- **Full Excel Report** — preserves complete custom code and settings for rules, data elements, and extensions, without preview truncation. Values exceeding Excel's 32,767-character cell limit are stored as numbered parts in an Overflow sheet; the original cell contains a reference. Excel exports show in-app notices, not browser alerts: success notices disappear after 8 seconds and warnings/errors after 12 seconds. Retrieval-progress notices remain until completion; notices can also be dismissed manually.
- **Toolbar Excel Export** — the Rules Summary sheet shows a Yes/No custom-code indicator. Actual source is in the Rule Components sheet's Code Snippet column, with complete nested settings in Other Settings.
- **Component Excel Exports** — Rules, Data Elements, and Extensions offer only Excel export icons; their CSV buttons have been removed. The toolbar and component export icons have descriptive tooltips and accessible labels, and align beside the hosted-code option where available. These workbooks use the same columns as the toolbar full report, with only the relevant component sheets plus About, Instructions, and Overflow when needed. Rules and Data Elements also offer Include hosted custom code, with the same provenance, failure reporting, and filename suffix as the full export. Exports include all loaded component data, not only the current filtered or paginated view.
- **Export Instructions** — both Excel exporters include an Instructions sheet explaining the code/settings columns, external source URLs, retrieval status, and lossless Overflow reconstruction.
- **Include Hosted Custom Code** — opt in using the checkbox beside either Excel export. The extension fetches external Code Snippet references as UTF-8 text and never executes them. Only HTTPS `.js` URLs on `assets.adobedtm.com` are allowed; credentials and redirects are disabled. Every distinct URL is attempted, with up to three concurrent requests. Retrieval is limited to 10 seconds and 2 MiB per script. Duplicate URLs are fetched once per export.
- **Clipboard Copy** — copy any table directly for use in presentations or documentation

To reconstruct an oversized value, select Overflow rows with the same Reference and concatenate their Content in numeric Part order **without adding separators or line breaks** in a text editor or script. Source Sheet and Source Cell identify the original location; Original Length records the original JavaScript string length (UTF-16 code units). Parts preserve whitespace and keep Unicode surrogate pairs together.

Hosted-code exports retain the captured URL in Source URL, report success/failure in Hosted Code Status, and record successful retrieval time in Retrieved At (UTC). Successful retrieval puts the complete downloaded text in Code Snippet (or Overflow). Failures retain the URL without substituting partial code and produce an in-app warning even when the workbook downloads. With the checkbox off, no hosted scripts are fetched. Retrieved scripts may contain minification or Adobe loader wrappers, and reflect the URL's response at export time, not necessarily the script loaded earlier on the page. No Lambda update or additional extension permissions are needed.

Excel filenames include `_include_custom_hosted_code` when at least one hosted script is successfully included. The suffix is omitted if no hosted code was retrieved; use Hosted Code Status to check for partial failures.

### Developer Tools
- **Search** — global search across all rules, data elements, and extensions
- **Custom Code Viewer** — view and copy the raw custom code for any component with syntax highlighting
- **Data Element References** — see exactly which rules reference each data element

### User Experience
- **Dismissible Notifications** — delayed sign-in reminders, sign-in success, and export notifications all have an accessible close button. The sign-in reminder auto-dismisses after 12 seconds and remembers dismissal. Export auto-dismiss timers remain unchanged; closing retrieval progress hides the notification without cancelling the export.
- **Interactive Tours** — built-in guided tour for first-time users
- **Table Sorting** — click any column header to sort

### Administrator Dashboard
Both `tagscanner-dashboard.html` and the extension's Activity Dashboard show application-wide DynamoDB activity, following all query pages rather than just the administrator's latest 50 records. The standalone page must be served with `vendor/dashboard-data.js`. Deploy `lambda/index.js` together with the dashboard updates; the new `adminActivity` endpoint uses the existing administrator authorization and DynamoDB Scan permission.

The standalone dashboard's Users table includes **Welcome email sent**: `true` when the stored `welcomeEmailStatus` is `accepted`, and `false` for pending, sending, failed, or absent status (including pre-existing and anonymous accounts). This indicates SES acceptance, not confirmed inbox delivery. The deployed Users API already returns this status, so adding the column requires no further Lambda change.

Totals reconcile visits, scans, explains, chats, and other recorded types. All retained records and administrator activity are included by default; period and signed-in-administrator filters apply to Overview, cost, activity and feedback, plus Questions on the standalone dashboard. Users show all-retained activity and distinguish anonymous devices from registered accounts; identity counts are not unique-person counts. The administrator filter matches the stored email and cannot identify unattributed anonymous testing.

Costs use per-record model/token cost metadata for new AI records; older records are explicitly estimated using current server rates, not historical billing rates. Today's cost is an application-wide UTC counter, independent of display filters. Cached scan/explain requests reaching Lambda are now logged with zero invocation tokens, but historical cache hits and client-only results cannot be reconstructed. Feature navigation and export events remain in Adobe Analytics, not the DynamoDB activity table. A complete scan is not a transactional snapshot; ongoing writes can cause small differences when comparing independently loaded views.

Maintenance purges **all records** in each explicitly selected table, not only test records. Unprocessed DynamoDB deletes are retried, and incomplete operations are reported without claiming that no data changed.

---

## Installation

Install directly from the [Chrome Web Store](https://chrome.google.com/webstore/detail/tagscanner/mhejdbndckkddicchjjbaehfbmjjlmjn).

Once installed:
1. Navigate to any page where an Adobe Tags property is active
2. Click the TagScanner icon in your Chrome toolbar
3. The extension will load your property data automatically

---

## Optional Sign-In

Installation, reinstallation and opening TagScanner do not immediately show a sign-in invitation. Instead, signed-out users may see a small, non-blocking reminder after 60 seconds of foreground browsing with a detected property. Time while hidden, without a detected property, or with the refresh/release-notes dialogs open does not count. Starting sign-in (including the download gate in an iframe) cancels the reminder for that app session. The reminder has Sign in and a close button, auto-dismisses after 12 seconds, and remembers dismissal on this browser profile so it is not repeatedly shown.

Users can sign in from the sidebar or when requesting a download. The sign-in dialog offers **Cancel**, which closes it without completing the requested download or AI action. Inspecting properties does not require an account. Downloads, AI features and account history require sign-in; existing AI consent and usage limits remain unchanged.

Sign-in retains the browser's existing anonymous device ID and Analytics ECID. An authenticated session ping lets the administrator dashboard associate earlier anonymous visits with a known account on the same device, including when sign-in starts from the toolbar download. Devices associated with multiple accounts are not automatically merged. Export events include the signed-in identity; they remain in Adobe Analytics, not the DynamoDB activity table. This does not identify other devices or rewrite historical Analytics events.

Sign in with Google or any email address using a six-digit code. Email codes expire after ten minutes, are single-use, and allow at most five verification attempts. Sending is limited to one request per minute and five requests per address per UTC day, twenty per IP per day, and five hundred globally per day. Verification is limited to fifty attempts per IP per day. Unverified addresses never create authenticated sessions. Google and email sign-ins use separate user IDs; existing Google history is not automatically merged with an email account.

Sessions persist in this browser profile for up to 30 days from sign-in, including after closing and reopening TagScanner. Reopening does not extend the expiry. Signing out or clearing extension storage removes the local session; the next account feature or download requires sign-in again. Signing out does not delete the account or history, and currently does not revoke the server-side token.

New Google and verified-email accounts receive a branded welcome email after a session is successfully created, thanking them for downloading TagScanner and covering property inspection, Excel exports, AI Health Scans, code explanations, Ask AI, history, Variable Search and Flow. It invites users to share the Chrome Web Store listing or leave an honest rating or comment, and is signed by Ritesh Gupta, Developer, The Learning Project, with a link to www.thelearningproject.in. The HTML uses a consistent 16px font and 1.6 line height, aligned content padding, and the TagScanner icon as an inline PNG attachment rather than a remotely loaded image. It has a matching plain-text version and no tracking. The existing SES sender and permissions are reused. An atomic pending-to-sending claim prevents repeat welcomes on subsequent or concurrent sign-ins; pre-existing accounts do not receive a new-account email. Existing account creation dates are preserved. Welcome sending is bounded to five seconds; failures are logged and recorded without blocking sign-in. Failed or uncertain sends are not automatically retried, to avoid duplicate emails.

### Email Sign-In Backend Setup

Email sign-in needs both the updated extension and Lambda. It remains unavailable until AWS email sending is configured; skipping and Google sign-in remain available.

1. Verify the sender address or domain in **AWS SES in the Lambda region**. For Cloudflare DNS, add each SES DKIM record under **DNS > Records** as a CNAME: SES Name goes in Name, SES Value goes in Target, Proxy status is **DNS only**, and TTL is Auto. Add custom MAIL FROM MX/TXT records only at the SES-specified subdomain, without replacing existing mail records. Request SES production access to send codes to arbitrary addresses; sandbox accounts can only send to verified recipients.
2. Set Lambda `EMAIL_AUTH_FROM` to that verified sender and `EMAIL_AUTH_SECRET` to a cryptographically random secret of at least 32 characters. Keep the secret in server configuration, never in the extension or committed files.
3. Allow the Lambda role `ses:SendEmail` for the verified identity, restricted to the chosen sender. If the identity has a default SES configuration set, also include its configuration-set ARN in the policy's Resource list; otherwise sending can fail with `AccessDeniedException` even when the identity is allowed. Keep its existing DynamoDB permissions for `RATE_TABLE`, `USERS_TABLE`, and `SESSIONS_TABLE`; email challenges and rate counters use the existing `RATE_TABLE` with TTL cleanup. Expiry is also checked explicitly, so authentication does not depend on timely DynamoDB cleanup.
4. Deploy `lambda/index.js`, `lambda/email-auth.js`, `lambda/tagscanner-icon.png`, and the updated dependencies together. Existing `ALLOWED_EMAILS` and `ADMIN_EMAIL` settings also apply to verified email accounts.

The new endpoints are `emailAuthRequest` and `emailAuthVerify`. Codes are delivered directly by SES, not an AI model; sending incurs SES and DynamoDB charges. Emails include a branded HTML layout with a selectable code, expiry/security instructions, and a matching plain-text fallback. They contain no remote images or tracking resources. Delivery/configuration failures are shown explicitly rather than reporting successful sign-in.

---

## QA Property (development only)

`scripts/create-qa-property.js` creates an Adobe Tags property, "TagScanner QA (automated)", as a testing ground for TagScanner's features, old and new. It covers rule and data element details, search, sorting and paging, usage and unused items, Flow, Variable Search, Web SDK, custom code analysis, long code, Excel Overflow and hosted code. The items, and a checklist of what each should show, are defined in `qa/property-definition.js`. Add an item there whenever a feature changes.

Sign-in, AI answers, history and Store behaviour do not depend on a property, so they are not covered. Environment Override needs a second library URL.

1. See the plan without contacting Adobe: `node scripts/create-qa-property.js`
2. In Adobe Developer Console, create an OAuth Server-to-Server credential with the Experience Platform Launch API. Its product profile needs rights to manage properties, extensions and environments, and to develop. Use a sandbox company if you have one.
3. Set `ADOBE_CLIENT_ID`, `ADOBE_CLIENT_SECRET` and `ADOBE_ORG_ID` in your terminal. Set `ADOBE_COMPANY_ID` if the credential can see more than one company, and `ADOBE_SCOPES` if Developer Console lists different scopes. Never commit these values.
4. Create or update the property: `node scripts/create-qa-property.js --apply`
5. Open the test pages: `python3 -m http.server 8123 --bind 127.0.0.1 --directory qa/generated`, then visit `http://127.0.0.1:8123/`. They show the checklist and have buttons that trigger the rules. `late.html` loads Tags late and `no-tags.html` has none.

The script builds to Development only and never publishes. Running it again restores the defined items. Adobe Analytics uses a dummy report suite, and the test pages block its requests. The Web SDK and Google Data Layer extensions are optional: if your company cannot install one, the script warns and skips the items that need it.

Tests: `node --test scripts/verify-qa-property.js`

## Libraries Used

- jQuery 3.2.1
- TableSorter
- Intro.js
- HTML2Canvas
- D3.js
- Font Awesome
- Prettier (code formatting)

---

## Feedback

Found a bug or have a suggestion? Use the feedback form inside the extension or open an issue on [GitHub](https://github.com/riteshvg/tagscanner).
