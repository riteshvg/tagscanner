(function () {
  'use strict';

  var RSID            = 'ageo1xxsintagscanner';
  var TRACKING_SERVER = 'adobeintriteshgupta.sc.omtrdc.net';
  // /0 = GET path for the Data Insertion API
  var ENDPOINT        = 'https://' + TRACKING_SERVER + '/b/ss/' + RSID + '/0';
  var APP_VERSION     = '2.5.9';
  var ECID_KEY        = 'ts_ecid'; // replaces ts_analytics_vid

  var _ecid = null;
  var CONSENT_KEY = 'tagscanner_analytics_consent_v1';

  function hasConsent() {
    return !!(window.TagScannerAuth && window.TagScannerAuth.hasAnalyticsConsent());
  }

  function showPrivacyChoices() {
    if (document.getElementById('ts-privacy-choices')) return;
    var notice = document.createElement('div');
    notice.id = 'ts-privacy-choices';
    notice.setAttribute('role', 'region');
    notice.setAttribute('aria-label', 'Optional usage analytics');
    notice.style.cssText = 'position:fixed;left:20px;bottom:20px;z-index:11000;max-width:420px;width:calc(100% - 40px);padding:20px;background:#fff;color:#374151;border:1px solid #d1d5db;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,0.18);font-size:13px;line-height:1.6;';
    notice.innerHTML = '<strong>Optional usage analytics</strong><p>Analytics is off until you allow it. With permission, TagScanner sends application activity, the inspected site hostname, property name and environment, and a device identifier to our AWS service and Adobe Analytics. Signing in also links earlier visits on this device to your account and sends your user ID and hashed email to Adobe Analytics. This is not browsing-history tracking or advertising.</p><p>You can decline and still inspect, sign in, download and use AI. <a href="privacy.html" target="_blank" rel="noopener noreferrer">Privacy and data use</a></p><button type="button" id="ts-analytics-allow" class="btn btn-primary btn-sm">Allow usage analytics</button> <button type="button" id="ts-analytics-decline" class="btn btn-outline-secondary btn-sm">Decline</button><p id="ts-privacy-error" role="alert" style="color:#b91c1c;margin:8px 0 0;"></p>';
    document.body.appendChild(notice);
    function choose(value) {
      try { localStorage.setItem(CONSENT_KEY, value); }
      catch (err) {
        console.error('Could not save analytics consent:', err.message);
        notice.querySelector('#ts-privacy-error').textContent = 'Could not save your choice. Your current setting is unchanged; please try again.';
        return;
      }
      if (value === 'denied') {
        if (_heartbeatTimer) clearInterval(_heartbeatTimer);
        _heartbeatTimer = null;
        try { sessionStorage.removeItem(SESSION_START_KEY); }
        catch (err) { console.error('Could not clear the local analytics timer:', err.message); }
      }
      notice.remove();
      window.dispatchEvent(new CustomEvent('tagscanner-analytics-consent-changed'));
      if (value === 'granted' && getPropCtx().name && getPropCtx().name !== 'No Launch Code') {
        startSessionTimer();
        startHeartbeat();
      }
    }
    notice.querySelector('#ts-analytics-allow').addEventListener('click', function () { choose('granted'); });
    notice.querySelector('#ts-analytics-decline').addEventListener('click', function () { choose('denied'); });
  }

  // Generates a valid 38-digit decimal ECID-format number using crypto randomness.
  // AA uses mid (ECID) for unique visitor counting via the identity graph.
  function generateECID() {
    var arr = new Uint32Array(4); // 4 × up to 10 digits → 40 chars
    crypto.getRandomValues(arr);
    var n = Array.from(arr).map(function (v) {
      return v.toString().padStart(10, '0');
    }).join('').slice(0, 38);
    // Guarantee no leading zero
    if (n[0] === '0') n = '1' + n.slice(1);
    return n;
  }

  function getECID(cb) {
    if (_ecid) { cb(_ecid); return; }
    try {
      chrome.storage.local.get(ECID_KEY, function (data) {
        _ecid = data[ECID_KEY] || generateECID();
        if (!data[ECID_KEY]) {
          var o = {}; o[ECID_KEY] = _ecid;
          chrome.storage.local.set(o);
        }
        cb(_ecid);
      });
    } catch (e) {
      _ecid = _ecid || generateECID();
      cb(_ecid);
    }
  }

  function getSession() {
    if (window.TagScannerAuth) return window.TagScannerAuth.getSession();
    try {
      var session = JSON.parse(localStorage.getItem('tagscanner_session') || 'null');
      return session && session.expiresAt > Date.now() ? session : null;
    } catch (e) { return null; }
  }

  function hashEmail(email) {
    if (!email || !crypto.subtle) return Promise.resolve('');
    try {
      var data = new TextEncoder().encode(email.toLowerCase().trim());
      return crypto.subtle.digest('SHA-256', data).then(function (buf) {
        return Array.from(new Uint8Array(buf))
          .map(function (b) { return b.toString(16).padStart(2, '0'); })
          .join('');
      });
    } catch (e) { return Promise.resolve(''); }
  }

  function getPropCtx() {
    var hostname = '';
    try { hostname = sessionStorage.getItem('scan_hostname') || ''; } catch (e) {}
    return {
      name:     sessionStorage.getItem('launch_property_name') || '',
      env:      sessionStorage.getItem('launch_property_environment') || '',
      hostname: hostname
    };
  }

  function send(params) {
    if (!hasConsent()) return;
    try {
      getECID(function (ecid) {
        var s = getSession();
        var p = getPropCtx();
        var base = {
          // ── Required ──────────────────────────────────────────────────────
          mid: ecid,                       // 38-digit ECID — used by AA for unique visitor counting
          ce:  'UTF-8',                    // character encoding
          // chrome-extension:// URLs are filtered by AA; map pageName to a stable https URL
          g:   'https://tagscanner.extension/' + ((params && params.pageName) || 'home').replace('TagScanner:', '').toLowerCase().replace(/\s+/g, '-'),
          ts:  Math.floor(Date.now() / 1000).toString(), // Unix epoch seconds; suite is timestamp-optional
          // ── Recommended ───────────────────────────────────────────────────
          ch:  'TagScanner',              // site section / channel
          r:   document.referrer || '',   // referrer URL
          // ── Custom dimensions ──────────────────────────────────────────────
          v1:  p.name,                    // eVar1: Tags property name
          v2:  p.env,                     // eVar2: environment
          v3:  s ? (s.isAdmin ? 'admin' : 'user') : 'anonymous', // eVar3: user role
          v4:  APP_VERSION,               // eVar4: TagScanner version
          v12: p.hostname,               // eVar12: scanned website hostname
          c1:  p.name,                    // prop1: property name (pathing)
          c2:  (params && params.pageName) || ''  // prop2: current section
        };
        // vid = verified userId included only when signed in, so server-side Lambda
        // hits (which use vid = userId) can be stitched with client-side hits
        if (s && s.userId) base.vid = s.userId;

        function fire(hash) {
          if (!hasConsent()) return;
          if (hash) base.v7 = hash;
          var merged = Object.assign({}, base, params);
          delete merged.v8;
          if (merged.pageName && !merged.v11) merged.v11 = merged.pageName;
          var qs = Object.keys(merged).map(function (k) {
            return encodeURIComponent(k) + '=' + encodeURIComponent(merged[k] != null ? merged[k] : '');
          }).join('&');
          fetch(ENDPOINT + '?' + qs, { method: 'GET', keepalive: true }).catch(function () {});
        }

        if (s && s.email) {
          hashEmail(s.email).then(fire).catch(function () { fire(''); });
        } else {
          fire('');
        }
      });
    } catch (e) {}
  }

  var _suppressNextPageView = null;

  // ── Time-spent heartbeat (event15) ───────────────────────────────────────
  // Fires once per minute while a property is active.
  // AA: sum(event15) by eVar1 = total engagement minutes per property.

  var _heartbeatTimer = null;

  function fireHeartbeat() {
    var p = getPropCtx();
    if (!p.name || p.name === 'No Launch Code') return;
    send({
      pageName: 'TagScanner:Session',
      pe:       'lnk_o',
      pev2:     'Session:Heartbeat',
      v9:       'Session:Heartbeat',
      events:   'event15'
    });
  }

  function startHeartbeat() {
    if (!hasConsent()) return;
    if (_heartbeatTimer) return; // already running
    _heartbeatTimer = setInterval(fireHeartbeat, 60000);
  }

  // ── Session open / close timer (event16 / event17) ────────────────────────
  // event16 fires when property is confirmed open (Session Start).
  // event17 fires on pagehide (Session End); v15 carries duration in minutes.
  // AA: avg(v15) when event17 fires = avg session length per property.
  // keepalive:true on the underlying fetch ensures the close hit goes out
  // even as the popup is being torn down.

  var SESSION_START_KEY = 'ts_session_start_ms';

  function startSessionTimer() {
    if (!hasConsent()) return;
    if (sessionStorage.getItem(SESSION_START_KEY)) return; // guard against double-init
    try { sessionStorage.setItem(SESSION_START_KEY, String(Date.now())); } catch (e) {}
    send({
      pageName: 'TagScanner:Session',
      pe:       'lnk_o',
      pev2:     'Session:Open',
      v9:       'Session:Open',
      events:   'event16'
    });
  }

  window.addEventListener('pagehide', function () {
    var p = getPropCtx();
    if (!p.name || p.name === 'No Launch Code') return;
    var startMs = parseInt(sessionStorage.getItem(SESSION_START_KEY) || '0', 10);
    if (!startMs) return;
    var durationMins = Math.max(1, Math.round((Date.now() - startMs) / 60000));
    try { sessionStorage.removeItem(SESSION_START_KEY); } catch (e) {}
    send({
      pageName: 'TagScanner:Session',
      pe:       'lnk_o',
      pev2:     'Session:Close',
      v9:       'Session:Close',
      events:   'event17',
      v15:      String(durationMins)   // eVar15: session duration in minutes
    });
  });

  window.TagScannerAnalytics = {
    page: function (pageName, extra) {
      if (!hasConsent()) return;
      if (_suppressNextPageView === pageName) {
        _suppressNextPageView = null;
        return;
      }
      var prev = '';
      try { prev = sessionStorage.getItem('ts_prev_page') || ''; } catch (e) {}
      try { sessionStorage.setItem('ts_prev_page', pageName); } catch (e) {}
      send(Object.assign({ pageName: pageName, v10: prev }, extra || {}));
    },
    suppressNextPageView: function (pageName) {
      _suppressNextPageView = pageName;
    },
    track: function (linkName, extra) {
      send(Object.assign({
        pe:      'lnk_o',
        pev2:    linkName,
        v9:      linkName,  // eVar9: link name dimension (mirrors pev2 for reporting)
        pageName: 'TagScanner'
      }, extra || {}));
    },
    startHeartbeat:    startHeartbeat,
    startSessionTimer: startSessionTimer,
    showPrivacyChoices: showPrivacyChoices
  };

  document.addEventListener('DOMContentLoaded', function () {
    var button = document.getElementById('privacy-choices-button');
    if (button) button.addEventListener('click', showPrivacyChoices);
    try {
      if (!localStorage.getItem(CONSENT_KEY)) showPrivacyChoices();
    } catch (err) {
      console.error('Could not read analytics choice:', err.message);
      showPrivacyChoices();
    }
  });
})();
