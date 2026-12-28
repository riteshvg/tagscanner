var tab_title = '';

var propertyName;
var propertyId;
var satellite = {};

async function readTabSnapshot(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId: tabId }, files: ['content_scripts.js']
  });
  await chrome.tabs.sendMessage(tabId, { type: 'TAGSCANNER_PREPARE_SCAN' });
  await chrome.scripting.executeScript({
    target: { tabId: tabId }, world: 'MAIN', files: ['pass_satellite.js']
  });
  var response = await chrome.tabs.sendMessage(tabId, { greeting: 'hello' });
  if (!response || response.error || !response.satellite || !response.satellite.property) {
    var error = new Error((response && response.error) || 'Could not read the Adobe Tags configuration on this tab.');
    error.pixelInfo = response && response.pixelInfo;
    throw error;
  }
  return response;
}

function reloadScanTab(tabId) {
  return new Promise(function (resolve, reject) {
    var settled = false;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      if (error) reject(error); else resolve();
    }
    function onUpdated(id, change) {
      if (id === tabId && change.status === 'complete') finish();
    }
    var timeout = setTimeout(function () {
      finish(new Error('The website did not finish reloading within 30 seconds. Try again after it has loaded.'));
    }, 30000);
    chrome.tabs.onUpdated.addListener(onUpdated);
    try {
      chrome.tabs.reload(tabId, function () {
        if (chrome.runtime.lastError) finish(new Error(chrome.runtime.lastError.message));
      });
    } catch (error) { finish(error); }
  });
}

// Allow the Env Override iframe to trigger a full popup reload via postMessage
window.addEventListener('message', function (event) {
  if (event.origin !== 'chrome-extension://' + chrome.runtime.id) return;
  if (event.data && event.data.type === 'TAGSCANNER_RELOAD') {
    window.location.reload();
  }
});

// Bring this window to the front when the user clicks the extension icon
// while it's already open — self-focus from within the page works where
// external chrome.windows.update calls are blocked by OS focus restrictions.
chrome.runtime.onMessage.addListener(function (message) {
  if (message.type === 'BRING_TO_FRONT') {
    window.focus();
  }
});

// Show release notes once per version
(function () {
  var RELEASE_NOTES_KEY = 'ts_release_notes_shown_v2_5_9';
  chrome.storage.local.get(RELEASE_NOTES_KEY, function (data) {
    if (data[RELEASE_NOTES_KEY]) return;
    var modal = document.getElementById('release-notes-modal');
    if (!modal) return;
    modal.style.display = 'flex';
    function dismiss() {
      modal.style.display = 'none';
      chrome.storage.local.set({ [RELEASE_NOTES_KEY]: true });
    }
    document.getElementById('release-notes-close').addEventListener('click', dismiss);
    var footerBtn = document.getElementById('release-notes-close-footer');
    if (footerBtn) footerBtn.addEventListener('click', dismiss);
    modal.addEventListener('click', function (e) { if (e.target === modal) dismiss(); });
  });
}());

(async () => {
  // Read the tab ID stored by the service worker at click time — guaranteed to be
  // the tab the user clicked the extension icon on, regardless of open windows.
  const stored = await new Promise(r => chrome.storage.local.get(['launch_tab_id', 'launch_tab_url', 'ts_device_id'], r));
  const tab = stored.launch_tab_id ? { id: stored.launch_tab_id } : null;
  var scanHostname = '';
  if (stored.launch_tab_url) {
    try { scanHostname = new URL(stored.launch_tab_url).hostname; } catch (e) {}
  }
  try { sessionStorage.setItem('scan_hostname', scanHostname); } catch (e) {}

  // Persistent anonymous device ID — generated once, survives sign-out/sign-in cycles
  var deviceId = stored.ts_device_id;
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    chrome.storage.local.set({ ts_device_id: deviceId });
  }
  try { sessionStorage.setItem('ts_device_id', deviceId); } catch (e) {}

  // const [tab] = await chrome.windows.create({
  //   url: 'popup.html', // URL of the page you want to open
  //   type: 'popup', // Opens the window as a popup
  //   width: 800, // Specify the width of the new window
  //   height: 600 // Specify the height of the new window
  // });
  //console.log('in line 19 pop up ' + tab.id);
  if (tab && tab.id) {
    var response;
    try {
      response = await readTabSnapshot(tab.id);
      // do something with response here, not outside the function
      console.log('in line 19 in popup  ' + JSON.stringify(response, null, 2));

      satellite = response.satellite;
      scriptURL = response.scriptURL;
      if (response.pixelInfo) window._tsPixelInfo = response.pixelInfo;
      console.log('in line 37 ' + scriptURL);
      if (scriptURL) {
        chrome.storage.local.set({ launch_script_url: scriptURL });
      }
      // Store the tab ID so the Env Override panel can reload it after switching envs
      chrome.storage.local.set({ launch_tab_id: tab.id });
      // const script_URL = urlParams.get("scriptURL");


      //Naming headers for the table
      var dataElements = satellite.dataElements;
      var rules = satellite.rules;
      var extensions = satellite.extensions;
      var property = satellite.property;
      propertyName = property.name;
      propertyId = property.id;

      //Button to download XLSX.
      document
        .getElementById('csv_link')
        .addEventListener('click', downloadXLSX);

      var exportInProgress = false;
      async function downloadXLSX() {
        if (exportInProgress) return;
        TagScannerExport.clearNotice();
        if (typeof XLSX === 'undefined') {
          TagScannerExport.showNotice('Excel library not loaded. Please reload and try again.', true);
          return;
        }

        try {
          exportInProgress = true;
          if (!await window.TagScannerAuth.requireSignIn()) return;
          var wb = TagScannerExport.buildWorkbook({
            rules: rules, dataElements: dataElements, extensions: extensions, propertyName: propertyName
          });

          if (window.TagScannerAnalytics) {
            TagScannerAnalytics.track('Export:XLSX', {
              pageName: 'TagScanner:Home',
              events:   'event4',
              v5:       'XLSX',
              c2:       'Export'
            });
          }
          var hostedOption = document.getElementById('include-hosted-code');
          var hosted = await TagScannerExport.includeHostedCode(wb, !!(hostedOption && hostedOption.checked));
          var overflowCount = TagScannerExport.prepareWorkbook(wb);
          var wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
          var blob = new Blob([wbout], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          });
          var url = URL.createObjectURL(blob);
          var a = document.createElement('a');
          a.href = url;
          a.download = propertyName + '_tagScanner' + (hosted.fetched > 0 ? '_include_custom_hosted_code' : '') + '.xlsx';
          document.body.appendChild(a);
          a.click();
          TagScannerExport.showCompletion(overflowCount, hosted);
          setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
        } catch (err) {
          console.error('Excel export failed:', err);
          TagScannerExport.showNotice('Excel export failed: ' + err.message, true);
        } finally {
          exportInProgress = false;
        }
      }

      //Assigning Values in popup
      sessionStorage.setItem('launch_property_name', propertyName);

      // Env name from _satellite.environment.stage — reflects whichever script actually loaded
      var stageRaw = satellite && satellite.environment && satellite.environment.stage;
      var envName = stageRaw
        ? stageRaw.charAt(0).toUpperCase() + stageRaw.slice(1)
        : 'Production';
      sessionStorage.setItem('launch_property_environment', envName);

      // Start engagement tracking now that property context is confirmed
      if (window.TagScannerAnalytics) {
        window.TagScannerAnalytics.startSessionTimer(); // event16 open + event17 on close
        window.TagScannerAnalytics.startHeartbeat();    // event15 per-minute pulse
      }

      // Session ping — records website + property; includes sessionToken if signed in
      function sendSessionPing(hostname, propName, env) {
        if (!window.TagScannerAuth.hasAnalyticsConsent()) return;
        var _devId = sessionStorage.getItem('ts_device_id');
        if (!_devId) return;
        var _sessionToken = '';
        try {
          var _sess = JSON.parse(localStorage.getItem('tagscanner_session') || 'null');
          if (_sess && _sess.sessionToken && _sess.expiresAt && new Date(_sess.expiresAt) > new Date()) {
            _sessionToken = _sess.sessionToken;
          }
        } catch (_e) {}
        try {
          fetch('https://ihn2pz2dbcktbxvn36g6pfptda0jfnri.lambda-url.us-east-1.on.aws/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'session_ping', analyticsConsent: true, clientId: _devId, sessionToken: _sessionToken || null, siteHostname: hostname, propertyName: propName, environment: env })
          }).catch(function () {});
        } catch (_) {}
      }
      sendSessionPing(scanHostname, propertyName, envName);

      // Re-ping when user signs in from any iframe — stitches the anonymous visit
      // to the now-authenticated user without requiring a rescan
      window.addEventListener('storage', function (e) {
        if (e.key === 'tagscanner_session' && e.newValue) {
          sendSessionPing(scanHostname, propertyName, envName);
        }
      });
      window.addEventListener('tagscanner-auth-changed', function () {
        sendSessionPing(scanHostname, propertyName, envName);
      });
      window.addEventListener('tagscanner-analytics-consent-changed', function () {
        sendSessionPing(scanHostname, propertyName, envName);
      });

      document.getElementById('property_name').textContent =
        'PROPERTY NAME: ' + propertyName;
      document.getElementById('environment_name').textContent = 'Environment: ' + envName;

      var topbarWebsite = document.getElementById('topbar-website');
      if (topbarWebsite && scanHostname) {
        topbarWebsite.textContent = '';
        var siteIcon = document.createElement('i');
        siteIcon.className = 'fas fa-globe mr-1';
        topbarWebsite.appendChild(siteIcon);
        topbarWebsite.appendChild(document.createTextNode(scanHostname));
      }

      var topbarEnv = document.getElementById('topbar-env');
      if (topbarEnv) {
        topbarEnv.textContent = '';
        var envIcon = document.createElement('i');
        envIcon.className = (envName === 'Production') ? 'fas fa-cloud mr-1' : 'fas fa-flask mr-1';
        topbarEnv.appendChild(envIcon);
        topbarEnv.appendChild(document.createTextNode('Env: ' + envName));
      }

      //Extension details
      var extensionStr = JSON.stringify(extensions);
      sessionStorage.setItem('_satellite._container.extension', extensionStr);
      var extCount = typeof extensions === 'object' ? Object.keys(extensions).length : 0;
      document.getElementById('extensions').textContent = extCount;
      sessionStorage.setItem('extensions-length', extCount);
      var topbarExt = document.getElementById('topbar-ext');
      if (topbarExt) {
        topbarExt.textContent = '';
        var extIcon = document.createElement('i');
        extIcon.className = 'fas fa-puzzle-piece mr-1';
        topbarExt.appendChild(extIcon);
        topbarExt.appendChild(document.createTextNode('Extensions: ' + extCount));
      }

      //Rule details
      document.getElementById('rule_details').textContent = rules.length;
      var topbarRules = document.getElementById('topbar-rules');
      if (topbarRules) {
        topbarRules.textContent = '';
        var rulesIcon = document.createElement('i');
        rulesIcon.className = 'fas fa-wrench mr-1';
        topbarRules.appendChild(rulesIcon);
        topbarRules.appendChild(document.createTextNode('Rules: ' + rules.length));
      }
      sessionStorage.setItem('rule-length', rules.length);
      sessionStorage.setItem(
        '_satellite._container.rules',
        JSON.stringify(rules)
      );

      // Save Components Overview format for display.html iframe (content script cannot read _satellite)
      var rulesRaw = rules || (satellite._container && satellite._container.rules);
      var rulesArray = Array.isArray(rulesRaw) ? rulesRaw : (rulesRaw && typeof rulesRaw === 'object' ? Object.values(rulesRaw) : []);
      var tagscannerRules = rulesArray.map(function (rule) {
        return {
          ruleName: rule.name || '',
          adobeAnalytics: rule.extension === 'Adobe Analytics' ? 'Yes' : 'No',
          webSdk: rule.extension === 'Web SDK' ? 'Yes' : 'No',
          sizeKb: rule.size ? (rule.size / 1000).toFixed(2) : '',
          extension: rule.extension || '',
          ruleEvents: rule.events ? rule.events.map(function (e) { return e.type; }).join(', ') : '',
          conditions: rule.conditions ? rule.conditions.map(function (c) { return c.type; }).join(', ') : '',
          ruleActions: rule.actions ? rule.actions.map(function (a) { return a.type; }).join(', ') : '',
          customCodeCondYN: rule.customCodeCondition ? 'Yes' : 'No',
          customCodeActionYN: rule.customCodeAction ? 'Yes' : 'No',
          customCodeCond: rule.customCodeCondition || '',
          customCodeAction: rule.customCodeAction || ''
        };
      });
      if (tagscannerRules.length > 0) {
        if (chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ tagscanner_rules: tagscannerRules });
        }
      }
      // Library snapshot for Components Overview (slightly more than the header bar)
      var customCodeRules = tagscannerRules.filter(function (r) {
        return r.customCodeCondYN === 'Yes' || r.customCodeActionYN === 'Yes';
      }).length;
      var snapshot = {
        propertyName: propertyName || 'Unknown',
        environment: 'Production',
        rulesCount: rulesArray.length,
        dataElementsCount: (satellite._rawDECount != null) ? satellite._rawDECount : (typeof dataElements === 'object' ? Object.keys(dataElements).length : 0),
        extensionsCount: typeof extensions === 'object' ? Object.keys(extensions).length : 0,
        customCodeRulesCount: customCodeRules
      };
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ tagscanner_snapshot: snapshot });
      }
      if (window.TagScannerAnalytics) {
        chrome.storage.local.get('ts_first_scan_done', function (data) {
          if (!data.ts_first_scan_done) {
            chrome.storage.local.set({ ts_first_scan_done: true });
            TagScannerAnalytics.page('TagScanner:Home', {
              events: 'event1,event12',
              v5:     propertyName,
              c2:     'Home'
            });
            TagScannerAnalytics.suppressNextPageView('TagScanner:Home');
          }
        });
      }
      var iframe = document.getElementById('component-iframe');
      if (iframe && iframe.contentWindow) {
        try {
          var extOrigin = 'chrome-extension://' + chrome.runtime.id;
          iframe.contentWindow.postMessage({ type: 'TAGSCANNER_SNAPSHOT', data: snapshot }, extOrigin);
          if (tagscannerRules.length > 0) {
            iframe.contentWindow.postMessage({ type: 'TAGSCANNER_RULES', data: tagscannerRules }, extOrigin);
          }
        } catch (e) {
          console.warn('TagScanner: could not postMessage to component iframe', e);
        }
      }

      //Data Element details
      var deStr = JSON.stringify(dataElements);
      sessionStorage.setItem('_satellite._container.dataElements', deStr);
      // Use the raw count captured before serialization (preserves elements that may be
      // uncloneable) — falls back to Object.keys if not available
      var deCount = (satellite._rawDECount != null)
        ? satellite._rawDECount
        : (typeof dataElements === 'object' ? Object.keys(dataElements).length : 0);
      document.getElementById('dataelement').innerHTML = deCount;
      sessionStorage.setItem('dataelement-length', deCount);
      // Scan token: updated last so chat.js knows all data is fresh
      sessionStorage.setItem('ts_scan_token', Date.now().toString());
      if (document.getElementById('topbar-de')) {
        document.getElementById('topbar-de').innerHTML = '<i class="fas fa-database mr-1"></i>Data Elements: ' + deCount;
      }

      // Load flow view in Components Overview once data is ready (so flow has data to display)
      var componentIframe = document.getElementById('component-iframe');
      if (componentIframe && !componentIframe.src) {
        chrome.storage.local.get('envOverride', function (data) {
          if (data.envOverride && data.envOverride.enabled) {
            componentIframe.src = 'vendor/env-override.html';
          } else {
            componentIframe.src = 'display.html';
          }
        });
      }

      //Setting Display Properly if everything is proper
      var set_display = document.getElementById('set_display');
      set_display.style = 'display: none;';

      //To new tab
      //chrome.tabs.create({url: 'popup.html'})
    } catch (error) {
      console.error(error);
      sessionStorage.setItem('launch_property_name', 'No Launch Code');
      document.getElementById('set_display').style.display = 'none';
      if (window.TagScannerAnalytics) {
        TagScannerAnalytics.track('Property:Scan:Error', {
          pageName: 'TagScanner:Home',
          events:   'event8',
          v5:       'Scan Error',
          c2:       'Home'
        });
      }
      showRefreshModal(error.pixelInfo || window._tsPixelInfo || null, error.message);
    }
  }
})();

function showRefreshModal(pixelInfo, errorMessage) {
  var modal = document.getElementById('refresh-modal');
  if (!modal) return;
  modal.style.display = 'flex';
  var status = document.getElementById('refresh-status');
  if (status) status.textContent = errorMessage || '';

  document.getElementById('refresh-tab-btn').addEventListener('click', async function () {
    var btn = this;
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin" style="margin-right:6px;"></i>Refreshing website…';
    if (status) status.textContent = '';
    try {
      var data = await chrome.storage.local.get('launch_tab_id');
      if (!data.launch_tab_id) throw new Error('Open the website and click the TagScanner extension icon again.');
      await reloadScanTab(data.launch_tab_id);
      window.location.reload();
    } catch (error) {
      console.error('Could not refresh the scan tab:', error);
      if (status) status.textContent = 'Refresh failed: ' + error.message;
      btn.disabled = false;
      btn.innerHTML = '<i class="fas fa-sync-alt" style="margin-right:6px;"></i>Refresh Tab Now';
    }
  });

  document.getElementById('refresh-modal-close').addEventListener('click', function () {
    modal.style.display = 'none';
  });
}

//TODO: Add button to open popup in new tab/window. currently doesn't work because messaging.
//TODO: Possible to do this maybe if the new tab has a sends a message to content script instead of popup.js?
//TODO: Thinking await tab creation and then add listener for message from content script??

//Parsing the data elements
function parseDataElements(dataElements) {
  let parsedDataElements = [];
  for (let dataElement in dataElements) {
    let component = dataElements[dataElement];
    let componentName = dataElement;
    let componentType = 'Data Element';
    let customCode;
    let hasCustomCode;
    let de_module = component.modulePath;
    let de_settings;
    if (component.settings.source) {
      customCode = component.settings.source;
      hasCustomCode = true;
    } else {
      hasCustomCode = false;
      customCode = null;
      de_settings = JSON.stringify(component.settings);
    }

    parsedDataElements.push([
      componentType,
      componentName,
      hasCustomCode,
      customCode,
      de_module,
      de_settings,
    ]);
  }
  return parsedDataElements;
}

//Parsing extensions. TODO: parse into modules, hosted files urls, etc.
function parseExtensions(extensions) {
  let parsedextensions = [];
  for (let extension in extensions) {
    let component = extensions[extension];
    let componentName = extension;
    let componentType = 'Extension';
    //Set undefined if there is no custom code.
    let customCode = null;
    parsedextensions.push([componentType, componentName, customCode]);
  }
  return parsedextensions;
}

//Parsing rules
function parseRules(rules) {
  let parsedRules = [];
  
  for (let rule in rules) {
    let component = rules[rule];
    let componentName = component.name;
    let ruleID = component.id;

    //Nest For loops here for actions, conditions, events
    //Looping actions

    for (let action in component.actions) {
      let ruleModule = component.actions[action].modulePath;
      let componentType = 'Rule Action';
      let ruleSettings;
      let hasCustomCode;
      let customCode = undefined;
      if (component.actions[action].settings.isExternal == true) {
        ruleSettings = component.actions[action].settings.source;
        customCode = component.actions[action].settings.source;
        hasCustomCode = true;
      } else if (component.actions[action].settings.customSetup) {
        //TODO: cover edge cases like this
        customCode = component.actions[action].settings.customSetup.source;
        hasCustomCode = true;
      } else {
        ruleSettings = JSON.stringify(component.actions[action].settings);
        hasCustomCode = false;
      }

      let eventOrder = undefined;
      let de_module = undefined,
        de_settings = undefined;
      
      parsedRules.push([
        componentType,
        componentName,
        hasCustomCode,
        customCode,
        de_module,
        de_settings,
        ruleID,
        ruleModule,
        ruleSettings,
        eventOrder,
      ]);
    }

    //Looping conditions
    for (let condition in component.conditions) {
      let ruleModule = component.conditions[condition].modulePath;
      let ruleSettings;
      let componentType = 'Rule Condition';
      let hasCustomCode;
      let customCode = undefined;
      if (ruleModule.includes('customCode')) {
        hasCustomCode = true;
        customCode = component.conditions[condition].settings.source;
      } else {
        hasCustomCode = false;
        ruleSettings = JSON.stringify(component.conditions[condition].settings);
      }
      let eventOrder = undefined;
      let de_module = undefined,
        de_settings = undefined;
      
      parsedRules.push([
        componentType,
        componentName,
        hasCustomCode,
        customCode,
        de_module,
        de_settings,
        ruleID,
        ruleModule,
        ruleSettings,
        eventOrder,
      ]);
    }

    //Looping events
    for (let event in component.events) {
      let componentType = 'Rule Event';
      let ruleModule = component.events[event].modulePath;
      let eventOrder = component.events[event].ruleOrder;
      let ruleSettings = JSON.stringify(component.events[event].settings);
      let hasCustomCode;
      let customCode = undefined;
      if (ruleModule.includes('customCode')) {
        hasCustomCode = true;
      } else {
        hasCustomCode = false;
      }
      let de_module = undefined,
        de_settings = undefined;
      // For events, customCode is undefined, so always 'No' for third-party tracking
      let hasThirdPartyTracking = 'No';
      parsedRules.push([
        componentType,
        componentName,
        hasCustomCode,
        customCode,
        de_module,
        de_settings,
        ruleID,
        ruleModule,
        ruleSettings,
        eventOrder,
        hasThirdPartyTracking,
      ]);
    }
  }
  return parsedRules;
}

//Transforming to dictionary/key:value format
function toTable(headers, data) {
  return data.reduce((acc, e, idx) => {
    acc.push(
      headers.reduce((r, h, i) => {
        r[h] = e[i];
        return r;
      }, {})
    );
    return acc;
  }, []);
}

//const myTimeout = setTimeout(myGreeting, 3000);

//Links
if (window.location.href.indexOf('page_url=') > -1) {
  sessionStorage.setItem('launch_page_url', window.location.href);
}
sessionStorage.setItem('tagScanner_version', chrome.runtime.getManifest().version);
// document.getElementById('feed_back_form').addEventListener('click', newwindow);
// function newwindow() {
//   window.open(
//     'https://forms.office.com/pages/responsepage.aspx?id=Wht7-jR7h0OUrtLBeN7O4XEws-rPjjFIo66cJYv98MhUNkNWREtONjYyNDdKOUJCSlRYNVc5Q05FNiQlQCN0PWcu',
//     '',
//     'width=600, height=600'
//   );
//   tagScanner('sendEvent', {
//     xdm: {
//       web: {
//         webPageDetails: {
//           name: document.title,
//         },
//         webInteraction: {
//           linkClicks: {
//             value: 1,
//           },
//           name: 'Feed Back Form', // Name that shows up in the custom links report
//           URL: 'https://myurl.com', // The URL of the link
//           type: 'other', // values: other, download, exit
//         },
//       },
//       _ags046: {
//         link_name: 'Feedback Form',
//         link_click: 'Yes',
//         propertyName: property_name,
//         version: 'version- 1.1.0',
//         page_url: page_url,
//         launch_page_url: launch_page_url_1,
//       },
//     },
//   });
// }
// document
//   .getElementById('request_new_feature')
//   .addEventListener('click', newRequest);
// function newRequest() {
//   window.open(
//     'https://forms.office.com/Pages/ResponsePage.aspx?id=Wht7-jR7h0OUrtLBeN7O4XEws-rPjjFIo66cJYv98MhURjNMUFZMQkY1MFU5VTVRUk1COU5UWThYViQlQCN0PWcu',
//     '',
//     'width=600, height=600'
//   );
//   tagScanner('sendEvent', {
//     xdm: {
//       web: {
//         webPageDetails: {
//           name: document.title,
//         },
//         webInteraction: {
//           linkClicks: {
//             value: 1,
//           },
//           name: 'Feature Request Form', // Name that shows up in the custom links report
//           URL: 'https://myurl.com', // The URL of the link
//           type: 'other', // values: other, download, exit
//         },
//       },
//       _ags046: {
//         link_name: 'Feature Request Form',
//         link_click: 'Yes',
//         propertyName: property_name,
//         version: 'version- 1.1.0',
//         page_url: page_url,
//         launch_page_url: launch_page_url_1,
//       },
//     },
//   });
// }
// document
//   .getElementById('git_share_link')
//   .addEventListener('click', gitLinkShare);
// function gitLinkShare() {
//   var copyText = document.getElementById('git_share_link').dataset.link;
//   navigator.clipboard.writeText(copyText);
//   alert('Copied the text: ' + copyText);
// }
