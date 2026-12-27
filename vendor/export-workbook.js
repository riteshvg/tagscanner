(function (global) {
  'use strict';

  var noticeTimer = null;

  async function includeHostedCode(workbook, enabled) {
    var result = { requested: 0, fetched: 0, failed: 0 };
    if (!enabled) return result;
    var entries = [];
    workbook.SheetNames.forEach(function (name) {
      var sheet = workbook.Sheets[name];
      if (!sheet['!ref']) return;
      var range = XLSX.utils.decode_range(sheet['!ref']);
      var codeColumn = -1;
      for (var column = 0; column <= range.e.c; column++) {
        var header = sheet[XLSX.utils.encode_cell({ r: 0, c: column })];
        if (header && header.v === 'Code Snippet') codeColumn = column;
      }
      if (codeColumn < 0) return;
      var matches = [];
      for (var row = 1; row <= range.e.r; row++) {
        var address = XLSX.utils.encode_cell({ r: row, c: codeColumn });
        var cell = sheet[address];
        if (cell && typeof cell.v === 'string' && /^@?https?:\/\/\S+$/i.test(cell.v.trim())) {
          matches.push({ sheet: sheet, cell: cell, row: row, original: cell.v,
            url: cell.v.trim().replace(/^@/, ''), metadataColumn: range.e.c + 1 });
        }
      }
      if (!matches.length) return;
      ['Source URL', 'Hosted Code Status', 'Retrieved At (UTC)'].forEach(function (title, index) {
        sheet[XLSX.utils.encode_cell({ r: 0, c: range.e.c + 1 + index })] = { t: 's', v: title };
      });
      range.e.c += 3;
      sheet['!ref'] = XLSX.utils.encode_range(range);
      if (sheet['!cols']) sheet['!cols'].push({ wch: 60 }, { wch: 60 }, { wch: 26 });
      entries = entries.concat(matches);
    });
    result.requested = entries.length;
    if (!entries.length) return result;
    showNotice('Fetching hosted custom code for ' + entries.length + ' component rows. Please wait.', false, false);
    var requests = new Map();
    function retrieve(url) {
      if (requests.has(url)) return requests.get(url);
      var request = (async function () {
        try {
          var response = await chrome.runtime.sendMessage({ type: 'FETCH_HOSTED_CODE', url: url });
          if (!response || !response.success) throw new Error(response && response.error || 'Hosted code retrieval failed.');
          if (typeof response.code !== 'string' || !response.code.trim() || typeof response.retrievedAt !== 'string') {
            throw new Error('Hosted code response is missing script text or retrieval time.');
          }
          return response;
        } catch (err) {
          console.error('TagScanner hosted code export error:', err);
          return { error: err.message || String(err) };
        }
      })();
      requests.set(url, request);
      return request;
    }
    var next = 0;
    async function worker() {
      while (next < entries.length) {
        var entry = entries[next++];
        var response = await retrieve(entry.url);
        var status;
        if (response.error) {
          result.failed++;
          status = 'Failed: ' + response.error;
        } else {
          result.fetched++;
          entry.cell.v = response.code;
          delete entry.cell.w;
          delete entry.cell.h;
          delete entry.cell.r;
          status = 'Retrieved';
        }
        [entry.original, status, response.retrievedAt || ''].forEach(function (value, index) {
          entry.sheet[XLSX.utils.encode_cell({ r: entry.row, c: entry.metadataColumn + index })] = { t: 's', v: value };
        });
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    return result;
  }

  function showCompletion(overflowCount, hosted) {
    var message = 'Export created.';
    if (hosted.requested) message += ' Hosted code retrieved for ' + hosted.fetched + ' component rows.';
    if (hosted.failed) message += ' ' + hosted.failed + ' rows could not be retrieved; original URLs are retained. See Hosted Code Status.';
    if (overflowCount) message += ' ' + overflowCount +
      ' oversized values are preserved as numbered parts in the Overflow sheet. See Instructions for reconstruction.';
    showNotice(message, hosted.failed > 0);
  }

  function prepareWorkbook(workbook) {
    if (workbook.Sheets.Instructions) throw new Error('Cannot add export instructions: sheet already exists.');
    var limit = 32767;
    var rows = [['Reference', 'Source Sheet', 'Source Cell', 'Source Column',
      'Part', 'Total Parts', 'Original Length', 'Content']];
    var count = 0;
    workbook.SheetNames.forEach(function (name) {
      var sheet = workbook.Sheets[name];
      Object.keys(sheet).forEach(function (address) {
        if (address.charAt(0) === '!') return;
        var cell = sheet[address];
        if (!cell || typeof cell.v !== 'string' || cell.v.length <= limit) return;
        var source = cell.v;
        var parts = [];
        for (var start = 0; start < source.length;) {
          var end = Math.min(start + limit, source.length);
          // Keep UTF-16 surrogate pairs together so each part is valid text.
          if (end < source.length && /[\uD800-\uDBFF]/.test(source.charAt(end - 1)) &&
              /[\uDC00-\uDFFF]/.test(source.charAt(end))) end--;
          parts.push(source.slice(start, end));
          start = end;
        }
        var reference = 'overflow-' + (++count);
        var column = address.replace(/\d+$/, '');
        var header = sheet[column + '1'];
        parts.forEach(function (part, index) {
          rows.push([reference, name, address, header ? String(header.v) : column,
            index + 1, parts.length, source.length, part]);
        });
        cell.v = '[Overflow ' + reference + ': ' + parts.length +
          ' numbered parts; ' + source.length + ' characters. See Overflow sheet.]';
        delete cell.w;
        delete cell.h;
        delete cell.r;
      });
    });
    if (count) {
      if (workbook.Sheets.Overflow) throw new Error('Cannot add export overflow: sheet already exists.');
      var overflow = XLSX.utils.aoa_to_sheet(rows);
      overflow['!cols'] = [18, 22, 14, 24, 10, 12, 18, 80].map(function (width) { return { wch: width }; });
      XLSX.utils.book_append_sheet(workbook, overflow, 'Overflow');
    }
    var instructions = XLSX.utils.aoa_to_sheet([
      ['Topic', 'Instructions'],
      ['Start here', 'This workbook contains the Adobe Tags property snapshot captured by TagScanner. It is not a Reactor API export or a guarantee of all original authoring source.'],
      ['Rules Summary', 'One row per rule. Has Custom Code is a Yes/No indicator, not the source itself. Open Rule Components to inspect code and settings.'],
      ['Component Excel exports', 'Rules, Data Elements and Extensions pages offer Export Excel. Excel uses the same columns as the toolbar full report, with only the selected component sheets, About, Instructions and Overflow when required. All loaded component data is included, not just the current filtered page.'],
      ['Rule Components / Rules', 'One row per event, condition or action. Code Snippet contains the captured source/code value. Other Settings contains JSON settings, including nested customSetup.source when present.'],
      ['Merged rule names', 'In Rule Components, a rule name may be merged across several component rows. Those rows all belong to the same rule.'],
      ['Data Elements / Extensions', 'Data Elements includes captured custom code and settings. Extensions includes captured extension settings. A blank code cell means no inline source/code value was captured, not necessarily that no code runs.'],
      ['External source URLs', 'A Code Snippet value such as https://assets.adobedtm.com/... is an externally hosted script reference exposed by Adobe Tags, not the actual JavaScript source. Scripts are fetched only when Include hosted custom code is selected. Downloaded code is never executed.'],
      ['Hosted code retrieval', 'When selected, trusted HTTPS .js URLs on assets.adobedtm.com are fetched as UTF-8 text through the extension. Redirects and credentials are not allowed. Every distinct URL is attempted, with up to three concurrent requests. Each request has a 10-second timeout and a 2 MiB limit. Duplicate URLs are fetched once per export.'],
      ['Hosted code provenance', 'For external source rows, Source URL preserves the captured reference, Hosted Code Status states Retrieved or the failure reason, and Retrieved At (UTC) records successful retrieval time. Retrieved text replaces Code Snippet and may be stored in Overflow.'],
      ['Hosted code failures', 'Failed rows retain the original URL in Code Snippet, not partial or fabricated script text. A URL-only row is not a completed source-code audit. The UI reports partial retrieval failures even when the workbook is created.'],
      ['Hosted script limitations', 'Fetched scripts may contain minification or Adobe loader wrappers, not original authoring source. Retrieval captures the URL response at export time, which may differ from the script loaded earlier on the page. If retrieval is disabled or fails, use approved tooling separately if authorized.'],
      ['Captured source format', 'Code may be minified or contain a function wrapper because the snapshot comes from the deployed property. The export preserves the captured value, not necessarily the original editor formatting.'],
      ['Excel cell limit', 'Each cell can contain at most 32,767 UTF-16 code units. Larger values are split without truncation into numbered Content parts in the Overflow sheet. Original cells contain references such as overflow-1.'],
      ['Overflow in this workbook', count ? count + ' oversized values were moved to Overflow. All parts must be retained.' : 'No oversized values were found. An Overflow sheet is added only when required.'],
      ['Find an oversized value', 'Read the reference in the original cell. In Overflow, filter Reference to that value. Source Sheet and Source Cell identify the original location; Source Column identifies the field.'],
      ['Reconstruct full text', 'Sort the matching Overflow rows by numeric Part, then concatenate Content in that order with NO added separators or line breaks. Use a text editor or script; the full result may still be too large for one Excel cell.'],
      ['Verify reconstruction', 'For each reference, retain every Part from 1 through Total Parts. The joined text must match Original Length measured as JavaScript string.length (UTF-16 code units). Preserve whitespace already present inside each Content part.'],
      ['JSON settings', 'Reconstruct the full text before parsing Other Settings or Settings as JSON. An individual Overflow Content part may not be valid JSON by itself.'],
      ['Export messages', 'TagScanner shows in-app notices that disappear automatically: success after 8 seconds, warnings/errors after 12 seconds. Progress remains until retrieval completes. Manual dismissal is also available. Overflow is not an export failure. If an export fails, resolve the reported error and retry.'],
      ['Handling audit data', 'Code and settings may contain sensitive implementation details. Store and share the workbook only with authorized reviewers.']
    ]);
    instructions['!cols'] = [{ wch: 28 }, { wch: 110 }];
    XLSX.utils.book_append_sheet(workbook, instructions, 'Instructions');
    return count;
  }

  function clearNotice() {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    var previous = document.getElementById('tagscanner-export-notice');
    if (previous) previous.remove();
  }

  function showNotice(message, isError, autoDismiss) {
    clearNotice();
    var notice = document.createElement('div');
    notice.id = 'tagscanner-export-notice';
    notice.setAttribute('role', isError ? 'alert' : 'status');
    notice.style.cssText = 'position:fixed;top:20px;right:20px;z-index:10001;max-width:480px;' +
      'padding:16px;border-radius:8px;box-shadow:0 4px 20px rgba(0,0,0,.25);' +
      'font:14px/1.5 sans-serif;display:flex;gap:16px;' +
      (isError ? 'background:#fef2f2;color:#991b1b;border:1px solid #fca5a5;' :
        'background:#ecfdf5;color:#065f46;border:1px solid #6ee7b7;');
    var text = document.createElement('span');
    text.textContent = message;
    var dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = '\u00d7';
    dismiss.setAttribute('aria-label', 'Close notification');
    dismiss.title = 'Close notification';
    dismiss.style.cssText = 'background:transparent;border:0;color:inherit;cursor:pointer;align-self:flex-start;' +
      'font-size:22px;line-height:1;width:28px;height:28px;padding:0;flex-shrink:0;';
    dismiss.addEventListener('click', clearNotice);
    notice.appendChild(text);
    notice.appendChild(dismiss);
    document.body.appendChild(notice);
    if (autoDismiss !== false) {
      noticeTimer = setTimeout(clearNotice, isError ? 12000 : 8000);
    }
  }

  global.TagScannerExport = {
    includeHostedCode: includeHostedCode,
    showCompletion: showCompletion,
    prepareWorkbook: prepareWorkbook,
    clearNotice: clearNotice,
    showNotice: showNotice
  };
})(globalThis);
