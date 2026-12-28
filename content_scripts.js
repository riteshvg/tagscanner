// Guard against duplicate injection when executeScript re-injects into an already-loaded page
if (window.__tagScannerContentScriptLoaded) {
  // Script already running — skip re-initialisation to avoid duplicate listeners
} else {
  window.__tagScannerContentScriptLoaded = true;
  initTagScanner();
}

function initTagScanner() {

let scriptURL;

function myMain(evt) {
  let a = [...document.querySelectorAll('script')];
  a = a.filter((scpt) => scpt.src && scpt.src.includes('assets.adobedtm.com'));
  if (a.length > 0) {
    scriptURL = a[0].src;
  }
}

// Run myMain immediately if page is already loaded (re-injection case), otherwise wait for load event
if (document.readyState === 'complete') {
  myMain();
} else {
  window.addEventListener('load', myMain, false);
}

//Listening for message from pass_satellite.js
let satellite = {};
let snapshotError = '';
// let satellite = null;

window.addEventListener(
  'message',
  function (event) {
    if (event.source !== window) return;

    if (event.data && event.data.type === 'TAGSCANNER_FROM_PAGE') {
      satellite = event.data.essential?.satellite;
      snapshotError = event.data.error || '';
      if (event.data.essential?.dataElementsRawCount != null) {
        satellite._rawDECount = event.data.essential.dataElementsRawCount;
      }
    }
  },
  false
);

// Keep the original message channel open until the page bridge has a snapshot.
chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {

  try {
    if (request.type === 'TAGSCANNER_PREPARE_SCAN') {
      satellite = {};
      snapshotError = '';
      scriptURL = '';
      sendResponse({ ok: true });
      return false;
    }
    if (
      request.greeting === 'hello' ||
      (request.data && request.data.greeting === 'hello')
    ) {
      const deadline = Date.now() + 12000;
      function respondWhenReady() {
        try {
          // SPA pages can inject the Adobe script after the window load event.
          if (!scriptURL) myMain();
          if (snapshotError) {
            sendResponse({ error: snapshotError, pixelInfo: detectPixelImpl() });
          } else if (satellite && satellite.property) {
            sendResponse({ satellite: satellite, scriptURL: scriptURL || '' });
          } else if (Date.now() < deadline) {
            setTimeout(respondWhenReady, 250);
          } else {
            sendResponse({ error: 'Could not find Adobe Tags data on this page after waiting 12 seconds.', pixelInfo: detectPixelImpl() });
          }
        } catch (error) {
          console.error('Could not read the Adobe Tags snapshot:', error);
          sendResponse({ error: error.message });
        }
      }
      respondWhenReady();
    }
  } catch (error) {
    console.error('Error in content script message handler:', error);
    sendResponse({ error: error.message });
  }

  // Return true to indicate we'll respond asynchronously
  return true;
});

function extractComponentData() {
  if (window._satellite && window._satellite._container && window._satellite._container.rules) {
    const rules = window._satellite._container.rules.map(rule => ({
      ruleName: rule.name || "",
      adobeAnalytics: rule.extension === "Adobe Analytics" ? "Yes" : "No",
      webSdk: rule.extension === "Web SDK" ? "Yes" : "No",
      sizeKb: rule.size ? (rule.size / 1000).toFixed(2) : "",
      extension: rule.extension || "",
      ruleEvents: rule.events ? rule.events.map(e => e.type).join(", ") : "",
      conditions: rule.conditions ? rule.conditions.map(c => c.type).join(", ") : "",
      ruleActions: rule.actions ? rule.actions.map(a => a.type).join(", ") : "",
      customCodeCondYN: rule.customCodeCondition ? "Yes" : "No",
      customCodeActionYN: rule.customCodeAction ? "Yes" : "No",
      customCodeCond: rule.customCodeCondition || "",
      customCodeAction: rule.customCodeAction || ""
    }));
    // Save to chrome.storage.local for cross-tab access
    chrome.storage.local.set({ tagscanner_rules: rules });
    return rules;
  }
  return [];
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "GET_COMPONENT_DATA") {
    sendResponse({ data: extractComponentData() });
  }
});

// On load, extract and store rules if available
extractComponentData();

// Returns pixel/container detection result at call time — used inline in message handler
function detectPixelImpl() {
  try {
    // ── Shopify Web Pixels Manager ──────────────────────────────────────────
    var wpmScript = document.getElementById('web-pixels-manager-setup');
    if (wpmScript) {
      var wpmText = wpmScript.textContent || '';
      var adobeMatch = wpmText.match(/"name"\s*:\s*"([^"]*(?:[Aa]dobe|AEP)[^"]*)"/i);
      var pixelName = adobeMatch ? adobeMatch[1] : 'Adobe Experience Platform';
      return { detected: true, platform: 'Shopify Web Pixels', pixelName: pixelName };
    }

    // ── Google Tag Manager ──────────────────────────────────────────────────
    var gtmEl = document.querySelector('script[src*="googletagmanager.com/gtm.js"]') ||
                document.querySelector('iframe[src*="googletagmanager.com/ns.html"]');
    if (gtmEl) {
      return { detected: true, platform: 'Google Tag Manager', pixelName: null };
    }

    // ── Tealium iQ ──────────────────────────────────────────────────────────
    var tealiumEl = document.querySelector('script[src*="tags.tiqcdn.com"]') ||
                    document.querySelector('script[src*="tealiumiq.com"]');
    if (tealiumEl) {
      return { detected: true, platform: 'Tealium iQ', pixelName: null };
    }

    // ── OneTrust (consent-gated) ────────────────────────────────────────────
    var otEl = document.querySelector('script[src*="cookielaw.org"]') ||
               document.querySelector('script[src*="onetrust.com"]') ||
               document.getElementById('onetrust-consent-sdk');
    if (otEl) {
      return { detected: true, platform: 'OneTrust (consent-gated)', pixelName: null };
    }

    // ── Inline reference to adobedtm (dynamic injection) ───────────────────
    var hasInlineRef = Array.from(document.querySelectorAll('script:not([src])')).some(function(s) {
      return s.textContent && s.textContent.includes('adobedtm.com');
    });
    if (hasInlineRef) {
      return { detected: true, platform: 'dynamic injection', pixelName: null };
    }
  } catch (e) {}
  return null;
}

} // end initTagScanner
