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
const customCode = source => core('actions', 'custom-code', { language: 'javascript', source });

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
    ...core('dataElements', 'constant', { value: 'unused-value' }) }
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
    expect: { absent: true } }
];

const extensions = [
  { name: 'core' },
  { name: 'adobe-analytics', settings: {
    libraryCode: {
      type: 'managed',
      accounts: {
        development: [DUMMY_REPORT_SUITE], staging: [DUMMY_REPORT_SUITE], production: [DUMMY_REPORT_SUITE]
      }
    }
  } }
];

module.exports = { PROPERTY_NAME, MARKER_DATA_ELEMENT, extensions, dataElements, rules };
