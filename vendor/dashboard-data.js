(function (global) {
  'use strict';

  async function loadPages(callLambda, request) {
    var items = [], lastKey = null, metadata = {};
    do {
      var page = await callLambda(Object.assign({}, request, { lastKey: lastKey, limit: 100 }));
      if (!Array.isArray(page.items)) throw new Error('Dashboard response is missing items.');
      items = items.concat(page.items);
      metadata = page;
      lastKey = page.lastKey || null;
    } while (lastKey);
    items.sort(function (a, b) {
      return (b.createdAt || b.submittedAt || '').localeCompare(a.createdAt || a.submittedAt || '');
    });
    return Object.assign({}, metadata, { items: items });
  }

  function isAI(item) {
    return ['scan', 'explain', 'chat'].indexOf(item.type) !== -1;
  }

  function computeStats(items, pricing) {
    var stats = {
      total: items.length, totalScans: 0, totalExplains: 0, totalChats: 0,
      totalVisits: 0, totalOther: 0, totalAI: 0, cached: 0,
      feedbackPct: 0, totalInput: 0, totalOutput: 0, totalTokens: 0,
      scanInput: 0, scanOutput: 0, explainInput: 0, explainOutput: 0,
      costTotal: 0, costScan: 0, costExplain: 0, costChat: 0,
      estimatedCosts: 0, unknownCosts: 0,
      activeIdentities: 0, properties: 0, sites: 0
    };
    var feedback = 0, identities = new Set(), properties = new Set(), sites = new Set();
    items.forEach(function (item) {
      if (item.userId) identities.add(item.userId);
      if (item.propertyKey) properties.add(item.propertyKey);
      if (item.siteHostname) sites.add(item.siteHostname);
      if (item.type === 'visit') stats.totalVisits++;
      else if (!isAI(item)) stats.totalOther++;
      else {
        stats.totalAI++;
        var input = Number(item.tokens && item.tokens.input) || 0;
        var output = Number(item.tokens && item.tokens.output) || 0;
        stats.totalInput += input;
        stats.totalOutput += output;
        if (item.feedback === 'positive' || item.feedback === 'negative') feedback++;
        if (item.fromCache === true) stats.cached++;
        var cost = item.costUsd;
        if (typeof cost !== 'number') {
          if (pricing && Number.isFinite(pricing.input) && Number.isFinite(pricing.output) &&
              Number.isFinite(pricing.scanInput) && Number.isFinite(pricing.scanOutput)) {
            cost = input * (item.type === 'scan' ? pricing.scanInput : pricing.input) +
              output * (item.type === 'scan' ? pricing.scanOutput : pricing.output);
            stats.estimatedCosts++;
          } else {
            cost = 0;
            stats.unknownCosts++;
          }
        }
        stats.costTotal += cost;
        if (item.type === 'scan') {
          stats.totalScans++; stats.scanInput += input; stats.scanOutput += output; stats.costScan += cost;
        } else if (item.type === 'explain') {
          stats.totalExplains++; stats.explainInput += input; stats.explainOutput += output; stats.costExplain += cost;
        } else {
          stats.totalChats++; stats.costChat += cost;
        }
      }
    });
    stats.totalTokens = stats.totalInput + stats.totalOutput;
    stats.feedbackPct = stats.totalAI ? Math.round(feedback / stats.totalAI * 100) : 0;
    stats.activeIdentities = identities.size;
    stats.properties = properties.size;
    stats.sites = sites.size;
    return stats;
  }

  function filterItems(items, excludeAdmin, adminEmail, days) {
    var cutoff = days ? Date.now() - days * 86400000 : null;
    return items.filter(function (item) {
      return (!excludeAdmin || (item.email || '').toLowerCase() !== adminEmail) &&
        (!cutoff || new Date(item.createdAt || item.submittedAt).getTime() >= cutoff);
    });
  }

  function typeLabel(type) {
    return { scan: 'Scan', explain: 'Explain', chat: 'Chat', visit: 'Visit' }[type] || (type || 'Unknown');
  }

  function breakdown(stats) {
    return {
      labels: ['Scans', 'Explains', 'Chats', 'Visits', 'Other'],
      counts: [stats.totalScans, stats.totalExplains, stats.totalChats, stats.totalVisits, stats.totalOther],
      colors: ['#4e73df', '#1cc88a', '#36b9cc', '#858796', '#f6c23e']
    };
  }

  function renderSummary(stats) {
    document.getElementById('usageReconciliation').textContent =
      stats.total + ' records = ' + stats.totalVisits + ' visits + ' + stats.totalScans +
      ' scans + ' + stats.totalExplains + ' explains + ' + stats.totalChats + ' chats + ' +
      stats.totalOther + ' other. ' + stats.activeIdentities + ' active identities (not unique people), ' +
      stats.properties + ' property/environment pairs, ' + stats.sites + ' sites. ' +
      stats.cached + ' explicitly recorded cache hits; historical cache usage is incomplete.';
    document.getElementById('costCoverage').textContent =
      stats.estimatedCosts + ' historical AI records estimated using current server rates; ' +
      stats.unknownCosts + ' records have unavailable cost. Recorded costs are token-based, not billing totals. ' +
      'Visits are excluded from AI averages. Chat cost: $' + stats.costChat.toFixed(6) + '.';
  }

  function showUnavailable() {
    ['statTotal', 'statScans', 'statExplains', 'statFeedback', 'statTokens',
      'costTotal', 'costAvg', 'costScan', 'costExplain'].forEach(function (id) {
      document.getElementById(id).textContent = 'Unavailable';
    });
    document.getElementById('usageReconciliation').textContent = 'Activity unavailable; no complete count could be loaded.';
    document.getElementById('costCoverage').textContent = 'Cost unavailable because activity could not be fully loaded.';
    document.getElementById('activityList').textContent = 'Activity unavailable.';
    ['barChart', 'doughnutChart'].forEach(function (id) { document.getElementById(id).style.display = 'none'; });
  }

  global.TagScannerDashboardData = {
    loadPages: loadPages, computeStats: computeStats, filterItems: filterItems,
    typeLabel: typeLabel, breakdown: breakdown, renderSummary: renderSummary, showUnavailable: showUnavailable
  };
}(typeof window === 'undefined' ? globalThis : window));
