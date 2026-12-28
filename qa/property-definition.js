'use strict';

// Every item in the "TagScanner QA" Adobe Tags property. `checks` says which TagScanner behaviour it covers.
// Adobe minifies published code, so markers are string values: comments would not survive the build.

const PROPERTY_NAME = 'TagScanner QA (automated)';
const MARKER_DATA_ELEMENT = 'QA Managed by create-qa-property';
const DUMMY_REPORT_SUITE = 'tagscanner-qa-dummy';

function numberedLines(prefix, minimumLength, line) {
  const lines = [];
  for (let i = 1, length = 0; length < minimumLength; i++) {
    const text = line(`${prefix}-${String(i).padStart(4, '0')}`);
    lines.push(text);
    length += text.length + 1;
  }
  return lines.join('\n');
}

const setupCode = (prefix, length) => [
  numberedLines(prefix, length, id => `s.contextData["qa.${id}"] = "value for ${id}";`),
  `s.contextData["qa.end"] = "${prefix}-END";`
].join('\n');

const core = (type, name, settings) => ({ extension: 'core', type, name, settings });
const analytics = (name, settings) => ({ extension: 'adobe-analytics', type: 'actions', name, settings });
const directCall = identifier => core('events', 'direct-call', { identifier });
const webSdk = (type, name, settings) => ({ extension: 'adobe-alloy', type, name, settings });
const inlineCheck = source => core('conditions', 'custom-code', { source });
const setVariables = trackerProperties => analytics('set-variables', { trackerProperties });
const value = (name, setting) => ({ type: 'value', name, value: setting });
const customCode = source => core('actions', 'custom-code', { language: 'javascript', source });

// TagScanner shows 15 rows per page; these fillers give both tables at least three pages.
const PAGE_RULES = 24;
const PAGE_VALUES = 20;

// The branch with side effects needs window.qaRunRiskyCode, which nothing sets.
const riskyCode = `var page = digitalData.page.info.name;
var layer = adobeDataLayer.page.title;
var google = dataLayer.page.type;
var campaign = new URLSearchParams(location.search).get("campaign");
var stored = localStorage.getItem("qaLocal") + sessionStorage.getItem("qaSession") + document.cookie;
if (window.qaRunRiskyCode === "yes") {
  eval("1 + 1");
  document.write("never written");
  setTimeout(function () { console.log("never logged"); }, 1000);
  fetch("/never-requested");
  _satellite.track("qa-never-tracked");
}
if (!page) return "no page";
if (!campaign) return page + _satellite.getVar("QA Page Name");
return [page, layer, google, campaign, stored, document.title].join("|");`;

const dataElements = [
  { label: MARKER_DATA_ELEMENT, checks: 'Marks this property as safe for the script to update',
    ...core('dataElements', 'constant', { value: 'Do not delete: scripts/create-qa-property.js needs this' }) },
  { label: 'QA Page Name', checks: 'Usage through %name% in settings',
    ...core('dataElements', 'javascript-variable', { path: 'qaData.page.name' }) },
  { label: 'QA Status', checks: 'Usage as a plain name in a Data Element Changed event',
    ...core('dataElements', 'javascript-variable', { path: 'qaData.status' }) },
  { label: 'QA Hosted Only', checks: 'Usage only inside code hosted on assets.adobedtm.com',
    ...core('dataElements', 'constant', { value: 'hosted-only-value' }) },
  { label: 'QA Nested', checks: 'A data element that reads another data element; quotes, emoji and markup in code',
    ...core('dataElements', 'custom-code', {
      source: 'return _satellite.getVar("QA Page Name") + " | caf\u00e9 \ud83d\ude00 <script>not markup</script> \\"quoted\\"";'
    }) },
  { label: 'QA Unused', checks: 'Reported as unused',
    ...core('dataElements', 'constant', { value: 'unused-value' }) },

  // One of each common type, to check type names, details, copy buttons and exports.
  { label: 'QA Cookie', checks: 'Cookie type', ...core('dataElements', 'cookie', { name: 'qaCookie' }) },
  { label: 'QA Local Storage', checks: 'Local storage type', ...core('dataElements', 'local-storage', { name: 'qaLocal' }) },
  { label: 'QA Session Storage', checks: 'Session storage type', ...core('dataElements', 'session-storage', { name: 'qaSession' }) },
  { label: 'QA Heading', checks: 'DOM attribute type',
    ...core('dataElements', 'dom-attribute', { elementSelector: 'h1', elementProperty: 'text' }) },
  { label: 'QA Page Path', checks: 'Page info type', ...core('dataElements', 'page-info', { attribute: 'pathname' }) },
  { label: 'QA Random', checks: 'Random number type', ...core('dataElements', 'random-number', { min: 1, max: 100 }) },
  { label: 'QA Environment', checks: 'Runtime environment type',
    ...core('dataElements', 'runtime-environment', { attribute: 'environmentStage' }) },
  { label: 'QA Conditional', checks: 'Conditional type that uses another data element in its settings',
    ...core('dataElements', 'conditional-value', {
      leftOperand: '%QA Page Name%', comparison: { operator: 'equals' }, rightOperand: 'QA home',
      conditionalValue: 'home', fallbackValue: 'other'
    }) },
  { label: 'QA Merged', checks: 'Merged objects type that uses another data element',
    ...core('dataElements', 'merged-objects', { objects: ['%QA Data Layer Page%'] }) },
  { label: 'QA Data Layer Page', checks: 'Used only by another data element, so it is not unused',
    ...core('dataElements', 'javascript-variable', { path: 'digitalData.page' }) },
  { label: 'QA Options', checks: 'Default value, storage duration, clean text and force lowercase show in details and exports',
    attributes: { default_value: 'QA Default', storage_duration: 'session', clean_text: true, force_lower_case: true },
    ...core('dataElements', 'javascript-variable', { path: 'qaData.notSet' }) },
  { label: 'QA Code Analysis', checks: 'Explain/analysis lists every data source and risk; Format and Copy work on this code',
    ...core('dataElements', 'custom-code', { source: riskyCode }) },
  { label: 'QA Datastream', checks: 'Used only in an extension\'s configuration (Web SDK)',
    ...core('dataElements', 'constant', { value: '00000000-0000-0000-0000-000000000000' }) },

  // References written in different ways; QA 18 uses each of these exactly once.
  ...['Double Quotes', 'Single Quotes', 'Bracket', 'Template', 'Spaced'].map(form => ({
    label: `QA Ref ${form}`, checks: `Usage found when code reads it with the "${form}" form`,
    ...core('dataElements', 'constant', { value: `ref ${form}` })
  })),

  { label: 'QA URL Parameter Storage', checks: 'Lists the parameter names behind dynamic qsp_ lookups',
    ...core('dataElements', 'constant', { value: "[{'name':'campaign'}]" }) },
  { label: 'qsp_campaign', checks: 'Used through getVar("qsp_" + name), so it is not unused',
    ...core('dataElements', 'query-string-parameter', { name: 'campaign', caseInsensitive: true }) },

  { label: 'QA XDM Object', checks: 'XDM type; its variables appear in the Flow and Variable Search',
    ...webSdk('dataElements', 'xdm-object', {
      schema: { id: 'https://ns.adobe.com/tagscannerqa/schemas/dummy', version: '1.0' },
      data: {
        web: { webPageDetails: { name: '%QA Page Name%' } },
        _experience: { analytics: { customDimensions: { eVars: { eVar5: '%QA Heading%' }, props: { prop5: '%QA Page Path%' } } } }
      }
    }) },
  { label: 'QA Web SDK Variable', checks: 'Web SDK Variable type, filled by QA 23',
    ...webSdk('dataElements', 'variable', { solutions: ['analytics'] }) },

  // QA Page Value N is used by every Nth filler rule, so usage counts range from 24 to 1.
  ...Array.from({ length: PAGE_VALUES }, (_, i) => ({
    label: `QA Page Value ${i + 1}`, checks: `Paging and sorting: used by ${Math.floor(PAGE_RULES / (i + 1))} rule(s)`,
    ...core('dataElements', 'constant', { value: `page value ${i + 1}` })
  }))
];

const rules = [
  { name: 'QA 01 Long customSetup', checks: 'Export keeps Analytics custom code beyond 1,000 characters',
    components: [
      directCall('qa-long-setup'),
      analytics('set-variables', {
        trackerProperties: {
          eVars: [{ type: 'value', name: 'eVar1', value: '%QA Page Name%' }],
          props: [{ type: 'value', name: 'prop6', value: '%QA Page Name%' }],
          pageURL: 'D=g'
        },
        customSetup: { source: setupCode('SETUP', 5000) }
      })
    ],
    expect: { contains: ['eVar1', 'prop6', 'D=g', 'SETUP-0001', 'SETUP-END'] } },
  { name: 'QA 02 Overflow customSetup', checks: 'Values over 32,767 characters go to the Excel Overflow sheet',
    components: [
      directCall('qa-overflow'),
      analytics('set-variables', { trackerProperties: {}, customSetup: { source: setupCode('OVERFLOW', 45000) } })
    ],
    expect: { overflow: true, contains: ['OVERFLOW-0001', 'OVERFLOW-END'] } },
  { name: 'QA 03 Hosted custom code', checks: 'Data Elements popup shows hosted code, not only its URL',
    components: [
      directCall('qa-hosted'),
      customCode([
        'window.qaHosted = { value: _satellite.getVar("QA Hosted Only") };',
        numberedLines('HOSTED', 5000, id => `window.qaHosted["${id}"] = "value for ${id}";`),
        'window.qaHosted.end = "HOSTED-END";'
      ].join('\n'))
    ],
    expect: { hosted: true, dataElement: 'QA Hosted Only', contains: ['HOSTED-0001', 'HOSTED-END'] } },
  { name: 'QA 04 Send Beacon value', checks: 'Data Elements popup shows the configured values inline',
    components: [
      directCall('qa-beacon'),
      analytics('send-beacon', { type: 'link', linkType: 'o', linkName: '%QA Page Name%' })
    ],
    expect: { dataElement: 'QA Page Name', contains: ['%QA Page Name%'] } },
  { name: 'QA 05 Condition and inline code', checks: 'Usage in conditions and inline getVar calls',
    components: [
      directCall('qa-condition'),
      core('conditions', 'value-comparison', {
        leftOperand: '%QA Page Name%', comparison: { operator: 'equals' }, rightOperand: 'QA home'
      }),
      core('conditions', 'custom-code', { source: 'return _satellite.getVar("QA Nested").length > 0;' }),
      customCode('window.qaCondition = "ran";')
    ],
    expect: { dataElement: 'QA Nested', contains: ['QA home', 'QA Nested'] } },
  { name: 'QA 06 Data element change', checks: 'Usage by a Data Element Changed event',
    components: [
      core('events', 'data-element-change', { name: 'QA Status' }),
      customCode('window.qaStatusChanged = true;')
    ],
    expect: { dataElement: 'QA Status', contains: ['QA Status'] } },
  { name: 'QA 07 Long name & <b>markup</b> "quotes" ' + 'long-name-'.repeat(10) + 'END',
    checks: 'Rule names display as text and export in full',
    components: [directCall('qa-long-name'), customCode('window.qaLongName = "ran";')],
    expect: { contains: ['qa-long-name'] } },
  { name: 'QA 08 Disabled rule', checks: 'Disabled rules are absent from the published library', enabled: false,
    components: [directCall('qa-disabled'), customCode('window.qaDisabled = "must not run";')],
    expect: { absent: true } },

  { name: 'QA 09 Library loaded', checks: 'Core event names in rule details, filters and export',
    components: [core('events', 'library-loaded', {}), customCode('window.qaLibraryLoaded = true;')] },
  { name: 'QA 10 DOM ready', checks: 'Core event names in rule details, filters and export',
    components: [core('events', 'dom-ready', {}), customCode('window.qaDomReady = true;')] },
  { name: 'QA 11 Click', checks: 'A click rule with its CSS selector shown',
    components: [
      core('events', 'click', { elementSelector: '#qa-click', bubbleFireIfParent: true, bubbleFireIfChildFired: true }),
      setVariables({ eVars: [value('eVar10', '%QA Heading%')], events: [{ name: 'event10' }] })
    ] },
  { name: 'QA 12 Form submit', checks: 'A form rule with its CSS selector shown',
    components: [
      core('events', 'submit', { elementSelector: '#qa-form', bubbleFireIfParent: true, bubbleFireIfChildFired: true }),
      customCode('window.qaSubmitted = true;')
    ] },
  { name: 'QA 13 Many events', checks: 'All events of one rule are listed, not only the first',
    components: [
      core('events', 'window-loaded', {}),
      core('events', 'page-bottom', {}),
      core('events', 'history-change', {}),
      core('events', 'custom-event', { type: 'qa-custom-event' }),
      core('events', 'time-on-page', { timeOnPage: 30 }),
      core('events', 'custom-code', { source: 'window.addEventListener("qa-code-event", function () { trigger(); });' }),
      customCode('window.qaManyEvents = (window.qaManyEvents || 0) + 1;')
    ] },
  { name: 'QA 14 Many conditions', checks: 'All conditions are listed, including one exception',
    components: [
      directCall('qa-many-conditions'),
      core('conditions', 'path-and-querystring', { paths: [{ value: 'index', valueIsRegex: true }] }),
      core('conditions', 'query-string-parameter', { name: 'campaign', value: 'qa', valueIsRegex: false }),
      core('conditions', 'variable', { name: 'qaData.status', value: 'ready', valueIsRegex: false }),
      core('conditions', 'browser', { browsers: ['Chrome', 'Edge'] }),
      { ...core('conditions', 'value-comparison', {
        leftOperand: '%QA Environment%', comparison: { operator: 'equals' }, rightOperand: 'production'
      }), attributes: { negate: true } },
      customCode('window.qaManyConditions = "ran";')
    ] },
  { name: 'QA 15 Several actions', checks: 'Actions stay in order; HTML code and direct calls display correctly',
    components: [
      directCall('qa-several-actions'),
      customCode('window.qaActionOne = true;'),
      core('actions', 'custom-code', { language: 'html', source: '<div class="qa-html" data-name="%QA Page Name%">QA & HTML</div>' }),
      core('actions', 'direct-call', { identifier: 'qa-called-by-rule' })
    ] },
  { name: 'QA 16 Called by another rule', checks: 'Target of the direct call in QA 15',
    components: [directCall('qa-called-by-rule'), customCode('window.qaCalledByRule = true;')] },
  { name: 'QA 17 Analytics variables', checks: 'Flow and Variable Search list eVars, props, events and page name; eVar1 is also set by QA 01',
    components: [
      directCall('qa-analytics'),
      setVariables({
        eVars: [value('eVar1', '%QA Page Name%'), value('eVar2', '%QA Cookie%'), value('eVar3', '%QA Conditional%')],
        props: [value('prop1', '%QA Local Storage%'), value('prop2', '%QA Session Storage%'), value('prop3', '%QA Random%')],
        events: [{ name: 'event1' }, { name: 'event2' }],
        pageName: '%QA Page Name%'
      })
    ] },
  { name: 'QA 18 Reference styles', checks: 'Finds data elements however the code reads them',
    components: [
      directCall('qa-references'),
      inlineCheck('return !!_satellite.getVar("QA Ref Double Quotes");'),
      inlineCheck("return !!_satellite.getVar('QA Ref Single Quotes');"),
      inlineCheck('return !!_satellite["getVar"]("QA Ref Bracket");'),
      inlineCheck('return !!_satellite.getVar(`QA Ref Template`);'),
      inlineCheck('return !!_satellite.getVar( "QA Ref Spaced" );'),
      customCode('window.qaReferences = "ran";')
    ] },
  { name: 'QA 19 Dynamic lookup', checks: 'qsp_campaign counts as used although its full name is never written',
    components: [
      directCall('qa-dynamic'),
      inlineCheck('var name = _satellite.getVar("QA URL Parameter Storage").split("\'")[3]; return _satellite.getVar("qsp_" + name) !== null;'),
      customCode('window.qaDynamic = "ran";')
    ] },
  { name: 'QA 20 Code analysis', checks: 'Explain lists the risks of hosted rule code (nothing risky runs)',
    components: [directCall('qa-analysis'), customCode(`window.qaAnalysis = (function () {\n${riskyCode}\n})();`)] },
  { name: 'QA 21 Other data elements', checks: 'Marks the remaining sample data elements as used',
    components: [
      directCall('qa-other-elements'),
      setVariables({ eVars: [value('eVar7', '%QA Options%'), value('eVar8', '%QA Merged%'), value('eVar9', '%QA Code Analysis%')] })
    ] },

  { name: 'QA 22 Web SDK send event', checks: 'Web SDK action and XDM variables in details, Flow and export',
    components: [
      directCall('qa-web-sdk'),
      webSdk('actions', 'send-event', {
        instanceName: 'alloy', type: 'web.webpagedetails.pageViews', xdm: '%QA XDM Object%', data: '%QA Web SDK Variable%'
      })
    ] },
  { name: 'QA 23 Web SDK update variable', checks: 'eVars, props, events, campaign and products set through the Web SDK',
    components: [
      directCall('qa-web-sdk-variable'),
      { ...webSdk('actions', 'update-variable', {
        data: { __adobe: { analytics: {
          eVar1: '%QA Page Name%', eVar6: 'fixed', prop6: '%QA Page Path%', events: 'event1,event6',
          campaign: 'qa-campaign', products: ';qa-product;1;10'
        } } }
      }), dataElementLabel: 'QA Web SDK Variable' }
    ] },
  { name: 'QA 24 Web SDK consent', checks: 'Web SDK consent action in details and export',
    components: [
      directCall('qa-consent'),
      webSdk('actions', 'set-consent', {
        instanceName: 'alloy', consent: [{ standard: 'Adobe', version: '1.0', value: { general: 'in' } }]
      })
    ] },

  ...Array.from({ length: PAGE_RULES }, (_, i) => ({
    name: `QA Page ${i + 1}`, checks: 'Paging and sorting (QA Page 2 sorts before QA Page 10)',
    components: [
      directCall(`qa-page-${i + 1}`),
      setVariables({ eVars: Array.from({ length: PAGE_VALUES }, (_, n) => n + 1).filter(n => (i + 1) % n === 0)
        .map(n => value(`eVar${20 + n}`, `%QA Page Value ${n}%`)) })
    ]
  }))
];

// Optional extensions are skipped, with everything that needs them, if the company cannot install them.
const extensions = [
  { name: 'core' },
  { name: 'adobe-analytics', settings: {
    libraryCode: {
      type: 'managed',
      accounts: {
        development: [DUMMY_REPORT_SUITE], staging: [DUMMY_REPORT_SUITE], production: [DUMMY_REPORT_SUITE]
      }
    }
  } },
  { name: 'adobe-alloy', optional: true, checks: 'Web SDK with a dummy datastream',
    settings: { instances: [{ name: 'alloy', edgeConfigId: '%QA Datastream%' }] } },
  { name: 'adobegoogledatalayer', optional: true, checks: 'Installed but used by nothing, so it is reported as unused',
    settings: { dataLayer: 'qaDataLayer' } }
];

// Shown by the script and on the test pages.
const checklist = [
  ['Status', 'index.html shows Tags found; late.html finds Tags after about 3 seconds; no-tags.html reports none.'],
  ['Rules', 'Four pages. Sort by name, change page, return to page 1: the order holds. QA Page 2 comes before QA Page 10.'],
  ['Rules: search and details', 'Search QA 13 and QA 14: every event and condition is listed. QA 07 shows its markup as text. QA 08 is missing.'],
  ['Data Elements', 'Sort by usage: the counts vary and stay sorted across pages. Back returns to the table.'],
  ['Data Elements: usage', 'QA Page Name lists rules and data elements; QA Ref items each list QA 18; QA Hosted Only lists nothing, because hosted code is not searched.'],
  ['Data Elements: details', 'QA Code Analysis lists its risks. Expanding QA Options shows default "QA Default", session storage, clean text and lowercase.'],
  ['Unused items', 'QA Unused, the "QA Managed by" marker and the Google Data Layer extension are unused. QA Hosted Only also looks unused, although hosted code uses it. QA Data Layer Page, QA Datastream and qsp_campaign are used.'],
  ['Flow and Variable Search', 'eVar1 comes from QA 01, QA 17 and QA 23. eVar5 and prop5 come from the XDM object.'],
  ['Export', 'QA Options has its default value and session storage. QA 01 contains SETUP-END, QA 02 continues on the Overflow sheet to OVERFLOW-END, QA 03 hosted code contains HOSTED-END.'],
  ['Not covered', 'Sign-in, AI answers, history and Store behaviour do not depend on the property. Environment Override needs a second library URL.']
];

module.exports = { PROPERTY_NAME, MARKER_DATA_ELEMENT, extensions, dataElements, rules, checklist };
