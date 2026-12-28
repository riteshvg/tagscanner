(function () {
  function sortValue(row, column) {
    var cell = row.cells[column];
    if (!cell) return '';
    var value = cell.getAttribute('data-sort-value');
    return (value != null ? value : cell.textContent).trim();
  }

  function compare(a, b) {
    if (a !== '' && b !== '' && !isNaN(a) && !isNaN(b)) return a - b;
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  }

  function sortRows(table) {
    var state = table._sortState;
    if (!state) return;
    var tbody = table.tBodies[0];
    var groups = [];
    Array.from(tbody.rows).forEach(function (row) {
      // An expanded details row always travels with the row above it.
      if (row.classList.contains('expandable-row') && groups.length) groups[groups.length - 1].rows.push(row);
      else groups.push({ value: sortValue(row, state.column), rows: [row] });
    });
    groups.sort(function (a, b) {
      var order = compare(a.value, b.value);
      return state.ascending ? order : -order;
    });
    groups.forEach(function (group) {
      group.rows.forEach(function (row) { tbody.appendChild(row); });
    });
  }

  function makeSortable(table, th, column, onSort) {
    function sort() {
      var last = table._sortState;
      table._sortState = { column: column, ascending: !(last && last.column === column && last.ascending) };
      Array.from(th.parentNode.cells).forEach(function (cell) { cell.removeAttribute('aria-sort'); });
      th.setAttribute('aria-sort', table._sortState.ascending ? 'ascending' : 'descending');
      sortRows(table);
      onSort();
    }
    th.tabIndex = 0;
    th.style.cursor = 'pointer';
    th.addEventListener('click', sort);
    th.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') sort();
    });
  }

  window.TagScannerTableSort = { makeSortable: makeSortable, sortRows: sortRows };
})();
