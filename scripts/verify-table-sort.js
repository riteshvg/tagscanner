#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const read = file => fs.readFileSync(path.join(__dirname, '../vendor', file), 'utf8');

function fixture(values) {
  const context = { window: {} };
  vm.runInNewContext(read('initTableSorter.js'), context);
  const row = (text, className = '') => ({
    text, classList: { contains: name => name === className },
    cells: [{ textContent: text, getAttribute: () => null }]
  });
  const rows = values.map(value => row(value));
  const tbody = { rows, appendChild(item) { rows.splice(rows.indexOf(item), 1); rows.push(item); } };
  const listeners = {};
  const attributes = {};
  const th = {
    style: {}, addEventListener(type, fn) { listeners[type] = fn; },
    setAttribute(name, value) { attributes[name] = value; }, removeAttribute(name) { delete attributes[name]; }
  };
  th.parentNode = { cells: [th] };
  const seen = [];
  const order = () => rows.map(item => item.text);
  context.window.TagScannerTableSort.makeSortable({ tBodies: [tbody] }, th, 0, () => seen.push(order()));
  return { rows, row, listeners, attributes, seen, order };
}

test('each click sorts first and then refreshes the visible page', () => {
  const table = fixture(['Rule 10', 'rule 2', 'Rule 1']);
  table.listeners.click();
  assert.deepEqual(table.seen, [['Rule 1', 'rule 2', 'Rule 10']]);
  assert.equal(table.attributes['aria-sort'], 'ascending');
  table.listeners.click();
  assert.deepEqual(table.seen[1], ['Rule 10', 'rule 2', 'Rule 1']);
  assert.equal(table.attributes['aria-sort'], 'descending');
});

test('counts sort as numbers and expanded details stay with their row', () => {
  const table = fixture([' 10 ', ' 9 ']);
  table.rows.splice(1, 0, table.row('details of 10', 'expandable-row'));
  table.listeners.click();
  assert.deepEqual(table.order(), [' 9 ', ' 10 ', 'details of 10']);
});

test('Rules and Data Elements use only the shared sorter, wired to pagination', () => {
  for (const page of ['rule', 'dataelement']) {
    const html = read(page + '.html');
    assert.doesNotMatch(html, /src="tablesorter\.js"/);
    assert.ok(html.indexOf('initTableSorter.js') < html.indexOf('src="' + page + '.js"'));
    assert.match(read(page + '.js'), /makeSortable\([^{]*\{\s*currentPage = 1;\s*showPage\(currentPage\);/);
  }
});
