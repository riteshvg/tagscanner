(function (global) {
  'use strict';

  var configurations = {
    rules: { label: 'Rules', filename: 'rules_export', key: '_satellite._container.rules' },
    dataElements: { label: 'Data Elements', filename: 'dataelements_export', key: '_satellite._container.dataElements' },
    extensions: { label: 'Extensions', filename: 'extensions_export', key: '_satellite._container.extension' }
  };
  var running = false;

  function readSnapshot(key) {
    var raw = sessionStorage.getItem(key);
    return raw ? JSON.parse(raw) : {};
  }

  async function exportComponent(component, includeHosted) {
    if (running) return;
    TagScannerExport.clearNotice();
    try {
      running = true;
      var config = configurations[component];
      if (!config) throw new Error('Unknown export component.');
      if (!await window.TagScannerAuth.requireSignIn()) return;
      var snapshot = readSnapshot(config.key);
      var values = component === 'rules' && snapshot && Array.isArray(snapshot.rules) ? snapshot.rules : snapshot;
      if (!values || typeof values !== 'object' || !Object.keys(values).length) {
        throw new Error('No ' + config.label.toLowerCase() + ' data to export. Load a property first.');
      }
      var data = {
        rules: readSnapshot('_satellite._container.rules'),
        dataElements: readSnapshot('_satellite._container.dataElements'),
        extensions: readSnapshot('_satellite._container.extension'),
        propertyName: sessionStorage.getItem('launch_property_name') || ''
      };
      var workbook = TagScannerExport.buildWorkbook(data, component);
      var hosted = await TagScannerExport.includeHostedCode(workbook, includeHosted);
      var overflowCount = TagScannerExport.prepareWorkbook(workbook);
      var bytes = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
      var blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = config.filename + (hosted.fetched ? '_include_custom_hosted_code' : '') + '.xlsx';
      document.body.appendChild(link);
      link.click();
      setTimeout(function () { link.remove(); URL.revokeObjectURL(url); }, 100);
      TagScannerExport.showCompletion(overflowCount, hosted);
      var analytics = (window.parent && window.parent.TagScannerAnalytics) || window.TagScannerAnalytics;
      if (analytics) analytics.track('Export:XLSX:' + config.label, {
        pageName: 'TagScanner:' + config.label, events: 'event4', v5: 'XLSX', c2: 'Export'
      });
    } catch (err) {
      console.error('TagScanner component export error:', err);
      TagScannerExport.showNotice('Excel export failed: ' + err.message, true);
    } finally {
      running = false;
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var pages = { 'rule.html': 'rules', 'dataelement.html': 'dataElements', 'extension.html': 'extensions' };
    var component = pages[location.pathname.split('/').pop()];
    var area = document.querySelector('.download-button');
    if (!component || !area) return;
    var group = document.createElement('span');
    group.style.cssText = 'display:inline-flex;align-items:center;gap:8px;';
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-success btn-sm';
    button.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;flex-shrink:0;padding:0;font-size:16px;';
    button.title = 'Export all loaded ' + configurations[component].label.toLowerCase() + ' as Excel (.xlsx). Sign-in required.';
    button.setAttribute('aria-label', button.title);
    var icon = document.createElement('i');
    icon.className = 'fas fa-file-excel';
    icon.setAttribute('aria-hidden', 'true');
    button.appendChild(icon);
    group.appendChild(button);
    var checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    if (component !== 'extensions') {
      var label = document.createElement('label');
      label.style.cssText = 'display:inline-flex;align-items:center;gap:5px;margin:0;font-size:12px;white-space:nowrap;';
      label.title = 'Fetch Adobe-hosted scripts as text for this export; never execute them.';
      label.appendChild(checkbox);
      var text = document.createElement('span');
      text.textContent = 'Include hosted custom code';
      label.appendChild(text);
      group.appendChild(label);
    }
    button.addEventListener('click', async function () {
      button.disabled = true;
      checkbox.disabled = true;
      try { await exportComponent(component, checkbox.checked); }
      finally { button.disabled = false; checkbox.disabled = false; }
    });
    area.appendChild(group);
  });

  global.TagScannerExport.exportComponent = exportComponent;
})(globalThis);
