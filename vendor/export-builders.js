(function (global) {
  'use strict';

  function buildWorkbook(data, component) {
    var rawRules = data.rules || [];
    var rules = Array.isArray(rawRules) ? rawRules : (Array.isArray(rawRules.rules) ?
      rawRules.rules : Object.values(rawRules).filter(function (rule) { return rule && typeof rule === 'object'; }));
    var elements = data.dataElements || {};
    var extensions = data.extensions || {};
    var workbook = XLSX.utils.book_new();
    var usage = {};

    function extension(path) { return path ? path.split('/')[0] : ''; }
    function type(path) {
      if (!path) return '';
      var parts = path.split('/');
      var name = parts[parts.length - 1].replace(/\.js$/, '');
      if ((!name || name === 'index') && parts.length > 2) name = parts[parts.length - 2];
      return name.replace(/([A-Z])/g, ' $1').trim();
    }
    function source(item) {
      var settings = item.settings;
      var value = settings && (settings.source || settings.code || (settings.customSetup && settings.customSetup.source));
      return typeof value === 'string' ? value : '';
    }
    function settings(item) {
      var value = Object.assign({}, item.settings);
      if (typeof value.source === 'string') delete value.source;
      if (typeof value.code === 'string') delete value.code;
      var json = JSON.stringify(value);
      return json === '{}' ? '' : json;
    }
    function size(item) { return item.size ? parseFloat((item.size / 1024).toFixed(2)) : ''; }
    function increment(item, field) {
      var key = extension(item.modulePath);
      if (!key) return;
      if (!usage[key]) usage[key] = { events: 0, conditions: 0, actions: 0, dataElements: 0 };
      usage[key][field]++;
    }
    rules.forEach(function (rule) {
      ['events', 'conditions', 'actions'].forEach(function (field) {
        (rule[field] || []).forEach(function (item) { increment(item, field); });
      });
    });
    Object.keys(elements).forEach(function (name) { increment(elements[name] || {}, 'dataElements'); });

    function append(name, rows, merges) {
      var sheet = XLSX.utils.aoa_to_sheet(rows);
      sheet['!cols'] = rows[0].map(function (_, column) {
        var width = 10;
        rows.forEach(function (row) { width = Math.max(width, row[column] == null ? 0 : String(row[column]).length); });
        return { wch: Math.min(width + 2, 60) };
      });
      if (merges && merges.length) sheet['!merges'] = merges;
      XLSX.utils.book_append_sheet(workbook, sheet, name);
    }

    if (!component || component === 'rules') {
      var summary = [['#', 'Rule Name', '# Events', '# Conditions', '# Actions', 'Total Components', 'Extensions Used', 'Has Custom Code']];
      var components = [['Rule Name', 'Component Type', 'Component Name', 'Extension', 'Order', 'Has Custom Code', 'Code Snippet', 'Other Settings']];
      var merges = [];
      rules.forEach(function (rule, index) {
        var name = rule.name || rule.id || 'Unknown';
        var start = components.length;
        var order = 0;
        var hasCode = false;
        var used = {};
        ['events', 'conditions', 'actions'].forEach(function (field, fieldIndex) {
          (rule[field] || []).forEach(function (item) {
            var code = source(item);
            var key = extension(item.modulePath);
            if (code) hasCode = true;
            if (key) used[key] = true;
            components.push([components.length === start ? name : '', ['Event', 'Condition', 'Action'][fieldIndex],
              item.name || type(item.modulePath), key, ++order, code ? 'Yes' : 'No', code, settings(item)]);
          });
        });
        var events = (rule.events || []).length;
        var conditions = (rule.conditions || []).length;
        var actions = (rule.actions || []).length;
        summary.push([index + 1, name, events, conditions, actions, events + conditions + actions, Object.keys(used).join(', '), hasCode ? 'Yes' : 'No']);
        if (components.length === start) components.push([name, '(no components)', '', '', '', '', '', '']);
        if (components.length - 1 > start) merges.push({ s: { r: start, c: 0 }, e: { r: components.length - 1, c: 0 } });
      });
      append('Rules Summary', summary);
      append('Rule Components', components, merges);
    }
    if (!component || component === 'dataElements') {
      var elementRows = [['#', 'Name', 'Type', 'Extension', 'Storage Duration', 'Default Value', 'Clean Text', 'Force Lowercase', 'Has Custom Code', 'Code Snippet', 'Size (KB)', 'Other Settings']];
      Object.keys(elements).forEach(function (name, index) {
        var item = elements[name] || {};
        var code = source(item);
        elementRows.push([index + 1, name, type(item.modulePath), extension(item.modulePath), item.storageDuration || '',
          item.defaultValue || (item.settings && item.settings.defaultValue) || '', item.cleanText ? 'Yes' : 'No', item.forceLowerCase ? 'Yes' : 'No',
          code ? 'Yes' : 'No', code, size(item), settings(item)]);
      });
      append('Data Elements', elementRows);
    }
    if (!component || component === 'extensions') {
      var extensionRows = [['#', 'Extension Key', 'Display Name', '# Events Used', '# Conditions Used', '# Actions Used', '# Data Elements', 'Total Usage', 'Has Settings', 'Settings', 'Size (KB)']];
      Object.keys(extensions).sort().forEach(function (key, index) {
        var item = extensions[key] || {};
        var counts = usage[key] || { events: 0, conditions: 0, actions: 0, dataElements: 0 };
        extensionRows.push([index + 1, key, item.displayName || key, counts.events, counts.conditions, counts.actions, counts.dataElements,
          counts.events + counts.conditions + counts.actions + counts.dataElements,
          item.settings && Object.keys(item.settings).length ? 'Yes' : 'No', item.settings ? JSON.stringify(item.settings) : '', size(item)]);
      });
      append('Extensions', extensionRows);
    }
    append('About', [
      ['TagScanner', 'Adobe Tags (Launch) Inspector'], ['Version', '2.5.9'], ['', ''],
      ['Property', data.propertyName || ''], ['Generated', new Date().toLocaleString()], ['', ''],
      ['Disclaimer', 'Provided as-is. No affiliation or endorsement from Adobe.'], ['Feedback', 'tagscannerfeedback@gmail.com']
    ]);
    return workbook;
  }

  global.TagScannerExport.buildWorkbook = buildWorkbook;
})(globalThis);
