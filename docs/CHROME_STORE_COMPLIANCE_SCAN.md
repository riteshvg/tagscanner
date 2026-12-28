# Chrome Web Store Compliance Scan Report

**Date:** 2026-12-27
**Extension:** TagScanner  
**Release:** 2.5.9
**Manifest version:** 3  

## Summary

The local release fixes identified runtime, permissions and disclosure problems. **A ZIP alone does not make the current public listing compliant.** Publish the corrected privacy policy, update the Store description and Privacy practices declarations, and deploy the matching Lambda analytics-consent changes before submitting. Store approval remains Google's decision.

## Required actions before submission

1. Publish the bundled `privacy.html` at the listing's existing policy URL: `https://www.thelearningproject.in/tools/tagscanner/privacy.html`. The old public policy incorrectly says there are no analytics, stored profiles or server-side activity history.
2. Replace claims that all core features are unrestricted and Google is only needed for AI. Inspection remains anonymous, but downloads and hosted AI require email-code or Google sign-in.
3. Update the Store's **Privacy practices** declarations to match actual collection and use, including **Personally identifiable information**, **Authentication information**, **User activity** and **Website content**. Review the current form definitions and declare any additional applicable category, including website history if Google's definition covers consented inspected-site hostnames. Declare Limited Use compliance; do not claim that account/AI records stay exclusively on-device.
4. Deploy `lambda/index.js` and `lambda/email-auth.js` together with the existing icon and dependencies. The older deployed backend can send Adobe Analytics events independently of the extension's choice. No production deployment is implied by building the extension ZIP.
5. Provide Store reviewers with sign-in and AI-access instructions, a working permitted test account/inbox when requested, and an explanation of optional analytics and custom endpoint permissions. Do not include test credentials in the ZIP or repository.

### Suggested accurate listing text

> TagScanner lets Adobe Tags implementers inspect deployed rules, data elements, extensions and custom code without an Adobe login. Inspection works without a TagScanner account. Excel/PDF downloads and hosted AI features require Google sign-in or an emailed verification code. Excel exports preserve full code and settings, using an Overflow sheet when a value exceeds Excel's cell limit. Optional usage analytics is off until you allow it. AI features show a separate data-sharing notice before sending selected property data to AWS. You can decline optional analytics and still inspect, sign in, download and use AI. See the privacy policy for account, email and AI-history storage details.

### Permission justification

| Permission | Purpose |
|---|---|
| `activeTab`, `scripting` | Read the Adobe Tags snapshot only when the user activates TagScanner on a tab. |
| `storage` | Persist local settings, consent, the selected tab and optional environment overrides. |
| `identity` | User-initiated Google authentication; email-code sign-in is also available. |
| `declarativeNetRequestWithHostAccess` | User-enabled Adobe library environment redirects, limited to granted hosts. |
| `https://*.adobedtm.com/*` | Adobe library redirects and opt-in hosted-source retrieval as text. |
| Exact Lambda origin | Account authentication and requested AI/history services. |
| Exact Adobe Analytics origin | Usage events only after affirmative analytics consent. |
| Optional HTTPS and loopback HTTP origins | Request an individual configured AI/override host on a user gesture, not all sites at installation. |

## Packaging and verification

Run all regression suites and the runtime-only packager from the worktree:

```sh
node --test scripts/verify-email-signin.js scripts/verify-export-code.js scripts/verify-dashboard.js scripts/verify-tab-detection.js
node scripts/verify-rule-name-no-link.js
python3 -B scripts/verify-extension-package.py
python3 scripts/package-extension.py --output /absolute/path/TagScanner-v2.5.9.zip
```

The packager refuses an existing output, validates MV3/version metadata and the stable Store identity, checks reachable HTML/CSS references and CSP constraints, syntax-checks bundled JavaScript (including ES modules), checks for common credential markers, and verifies ZIP CRCs and every packaged byte against its source. It preserves actual filename casing when macOS resolves a differently cased reference to the same file, and rejects case-insensitive or exact duplicate ZIP paths.

The ZIP has `manifest.json` at its root and includes runtime assets and bundled licenses. It excludes the Lambda backend, standalone admin HTML, repository/configuration files, documentation, tests, demos, media/archives and unreachable legacy HTML. Existing historical release files must not be overwritten.

## Local fixes

- Version increased from the publicly listed 2.5.7 to 2.5.9; the manifest key retains Store ID `mhejdbndckkddicchjjbaehfbmjjlmjn`.
- Permanent `<all_urls>` access and automatic all-site content injection removed; inspection still uses user activation and `activeTab`.
- The bundled page bridge is injected using `chrome.scripting` in MAIN world, not a DOM script tag. Detection waits for its actual response; refreshing waits for the website to finish reloading before rescanning.
- Optional analytics requires a new explicit Allow choice; withdrawal stops future client events and visit pings. The matching backend requires strict `analyticsConsent === true`.
- Sign-in and renewed AI consent disclose AWS account/history storage, SES emails and separate optional analytics. The bundled privacy policy documents retention, identity association, providers and deletion requests.
- Custom AI endpoints require explicit data-sharing approval and a host permission requested from a user gesture.
- Raw AI questions removed from client/server Adobe Analytics events.
- Rules/Data Element modal closing no longer depends on CSP-blocked inline attributes.
- The AA Variables script syntax and obsolete captured-script injection were corrected. Extension executable code stays bundled; Adobe-hosted export scripts are fetched only as text, never executed.
- Dead stylesheet references removed or replaced with the existing bundled font stylesheet. Unreachable broken legacy HTML is not packaged.

References: [Program policies](https://developer.chrome.com/docs/webstore/program-policies/policies), [MV3 requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements), [Disclosure requirements](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements), [Prepare an extension](https://developer.chrome.com/docs/webstore/prepare), [DNR host access](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest).

---

## Historical scan (2025; superseded by the release review above)

The following older observations are retained as history, not a claim that the current public listing or policy is compliant.

### 1. Script and stylesheet references

### 1.1 HTML files – script/link tags

- **Result:** All active `<script src="...">` and `<link href="...">` use **relative paths** or extension-relative paths (e.g. `vendor/...`, `css/...`, `jquery.js`). No `http://` or `https://` URLs are used for scripts or styles.
- **Content script:** `content_scripts.js` injects only `chrome.runtime.getURL('pass_satellite.js')` (extension bundle). No remote script injection.

### 1.2 Removed or fixed

| Item | Location | Action |
|------|----------|--------|
| External CSS (Google Fonts) | `popup.html` | Already commented out; comment removed for clarity. |
| External CSS (Google Fonts) | `vendor/feedback.html`, `property.html`, `search.html` | Commented-out links removed. |
| External CSS (cdnjs Font Awesome) | `vendor/appmeasvariables.html` | Commented-out link removed. |
| External images (Unsplash) | `css/sb-admin-2.css`, `css/sb-admin-2.min.css` | Replaced with local `linear-gradient(...)` so no external requests. |
| Remote script injection | `vendor/generalPage.js` | **Fixed:** No longer sets `script.src` to any `http://` or `https://` URL. `_satellite` is populated from `sessionStorage` (data already captured by the extension). |

---

## 2. External links (allowed)

- **Feedback link:** `popup.html` contains `<a href="https://forms.gle/..." target="_blank">`. This is **user-initiated navigation** to an external form. Allowed by policy. `rel="noopener noreferrer"` added for security.

---

## 3. Third-party / vendor code

- **Bootstrap, jQuery, D3, Font Awesome, jsPDF, intro.js, etc.:** All are **bundled** under `vendor/` or project paths. No CDN or remote script/style references.
- **Comments in vendor files:** Some vendor files (e.g. Bootstrap, jsPDF, Font Awesome) contain comments with `https://` URLs (licenses, docs). These are **non-executable** and do not load remote code. No change required.
- **d3.js / jspdf:** Use of `xmlns="http://www.w3.org/..."` in SVG/XML is **namespace strings**, not script loading. No change required.

---

## 4. Manifest and CSP

- **manifest.json**
  - `content_security_policy.extension_pages`: `script-src 'self'; object-src 'self'` — no remote scripts.
  - `sandbox`: Only `satellite_sandbox.html`; sandbox CSP uses `script-src 'self'`.
- **web_accessible_resources:** Only `pass_satellite.js` (bundled). No remote URLs.

---

## 5. Dynamic script / import

- **generalPage.js:** Previously set `launch_script.src = sessionStorage.getItem('unique_launch_code')`, which could be a remote DTM URL. **Now:** Script injection is skipped when the value starts with `http://` or `https://`. `_satellite` is built from `sessionStorage` so the page works without loading remote code.
- **jspdf (vendor):** Contains `import('html2canvas')` / `import('canvg')` in optional code paths. The extension bundles `html2canvas.min.js` and loads it via `<script src="...">` where needed. Any dynamic import in jspdf runs in extension context and resolves to same origin; no remote URLs are introduced by the extension.

---

## 6. Checklist (Chrome Web Store–oriented)

| Requirement | Status |
|-------------|--------|
| No `<script src="http(s)://...">` in any HTML | Met |
| No remote stylesheet loading (active) | Met |
| No external images loaded from CSS (after unsplash fix) | Met |
| No remote script injection (generalPage.js fixed) | Met |
| Content script only injects extension bundle URL | Met |
| CSP does not allow remote script | Met |
| External links (e.g. feedback) are user-initiated only | Met |
| Commented-out external refs removed where appropriate | Met |

---

## 7. Recommendations

1. **Ongoing:** Before each release, run a quick grep for `https?://` and `src=.*http` in `.html`, `.js`, and `.json` to catch any new external script or style references.
2. **Feedback link:** Keep `rel="noopener noreferrer"` on all `target="_blank"` links to external sites.
3. **Vendor updates:** When upgrading Bootstrap, jQuery, etc., ensure no new CDN or remote script/style tags are introduced; keep everything bundled.

---

*Historical record only; use the 2.5.9 review above for submission.*
