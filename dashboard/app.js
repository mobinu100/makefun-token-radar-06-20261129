(function () {
  var D = window.RADAR_DATA;
  if (!D) {
    document.body.innerHTML = '<p style="padding:40px;font:16px sans-serif">No data yet — run main.ts first, it writes z-data.js beside this page.</p>';
    return;
  }
  var rows = D.rows;
  var live = D.live;
  var meta = D.meta;
  var model = D.model;
  var val = D.validation;

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function money(v) {
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    if (v < 0) return '-$' + Math.abs(v).toFixed(0);
    return '$' + v.toFixed(0);
  }
  function money2(v) {
    var sign = v < 0 ? '-' : '';
    var a = Math.abs(v);
    if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return sign + '$' + (a / 1e3).toFixed(0) + 'K';
    return sign + '$' + a.toFixed(0);
  }
  function ageFmt(a) {
    if (a === null || a === undefined) return '—';
    if (a < 1) return Math.round(a * 12) + ' mo';
    return a.toFixed(1) + ' y';
  }
  // One farmer's net: the community share of the expected value, split among
  // the estimated farmer count — never the whole expected value.
  function netFor(r, capital, share) {
    return (share * r.expected_value_usd) / r.farmers - capital - r.gas_usd * 6;
  }
  function verdictFor(net) {
    return net > 100 ? 'FARM' : net > 0 ? 'THIN' : 'SKIP';
  }
  // Work hours behind a farm plan: 50 minutes of setup plus 35 minutes per
  // week of the hold — the same clock main.ts uses for net per hour.
  function hoursFor(r) {
    return (50 + 35 * (r.hold_days / 7)) / 60;
  }
  function $(id) { return document.getElementById(id); }

  var state = { q: '', cat: '', chain: '', watch: false, sort: 'implied', capital: 500, share: 0.1, tab: 'board', detail: null };

  function renderHero() {
    $('stats').innerHTML =
      '<div class="stat"><b>' + meta.protocols + '</b><span>protocols in snapshot</span></div>' +
      '<div class="stat"><b>' + meta.pre_token + '</b><span>pre-token protocols</span></div>' +
      '<div class="stat"><b>' + meta.watchlist + '</b><span>on the watchlist</span></div>' +
      '<div class="stat"><b>' + meta.board_rows + '</b><span>ranked on this board</span></div>' +
      '<div class="stat"><b>' + meta.set_aside + '</b><span>set aside, not ranked</span></div>' +
      '<div class="stat"><b>' + meta.verdicts.FARM + ' FARM</b><span>' + meta.verdicts.THIN + ' THIN &middot; ' + meta.verdicts.SKIP + ' SKIP</span></div>' +
      '<div class="stat"><b>$' + meta.watch_best_net_per_hour.toFixed(2) + '/h</b><span>best net/hour on watchlist</span></div>';
    $('formula').innerHTML = 'Model: <code>log10(market cap) = ' + model.intercept + ' + ' + model.slope + ' &times; log10(TVL)</code> fitted on ' + model.comps_n + ' cleaned live-token comps (R&sup2; ' + model.r2 + '). Implied = curve &times; growth &times; seasoning; expected = implied &times; cohort launch odds.';
    $('valid').textContent = 'Blind check: leave-one-out median miss x' + val.loo.median_miss.toFixed(2) + ' (' + (val.loo.within_3x * 100).toFixed(0) + '% within 3x), 5-fold x' + val.folds5.median_miss.toFixed(2) + ', time-split x' + val.time_split.median_miss.toFixed(2) + '. Blind band P10–P90: x' + val.loo.p10_factor.toFixed(2) + ' to x' + val.loo.p90_factor.toFixed(2) + '.';
    $('source').textContent = 'Snapshot: ' + meta.source + ' — as of ' + meta.as_of + ', floor $' + meta.floor_usd.toLocaleString('en-US') + ' TVL. Model and board recomputed from that snapshot alone on every run.';
  }

  function fillSelects() {
    var cats = {};
    var chains = {};
    rows.forEach(function (r) {
      if (r.category) cats[r.category] = 1;
      (r.chains || []).forEach(function (c) { chains[c] = 1; });
    });
    Object.keys(cats).sort().forEach(function (c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      $('cat').appendChild(o);
    });
    Object.keys(chains).sort().forEach(function (c) {
      var o = document.createElement('option');
      o.value = c; o.textContent = c;
      $('chain').appendChild(o);
    });
  }

  function filtered() {
    var q = state.q.trim().toLowerCase();
    var list = rows.filter(function (r) {
      if (state.watch && !r.watchlist) return false;
      if (state.cat && r.category !== state.cat) return false;
      if (state.chain && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (q && (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var s = state.sort;
    list.sort(function (a, b) {
      if (s === 'tvl') return b.tvl_usd - a.tvl_usd;
      if (s === 'age') return (b.age_years || 0) - (a.age_years || 0);
      if (s === 'net') return netFor(b, state.capital, state.share) - netFor(a, state.capital, state.share);
      if (s === 'name') return a.name < b.name ? -1 : 1;
      return a.rank - b.rank;
    });
    return list;
  }

  function renderBoard() {
    var list = filtered();
    $('count').textContent = list.length + ' of ' + rows.length + ' rows shown' + (state.watch ? ' (watchlist only)' : '') + '. Net at $' + state.capital + ' capital and ' + Math.round(state.share * 100) + '% community share.';
    $('rows').innerHTML = list.map(function (r) {
      var net = netFor(r, state.capital, state.share);
      return '<tr data-slug="' + esc(r.slug) + '">' +
        '<td>' + r.rank + '</td>' +
        '<td><b>' + esc(r.name) + '</b><span class="sub">' + esc(r.slug) + ' &middot; ' + esc(r.category || 'Uncategorized') + (r.watchlist ? ' &middot; watchlist' : '') + '</span></td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td>' + ageFmt(r.age_years) + '</td>' +
        '<td class="num big">' + money(r.implied_value_usd) + '</td>' +
        '<td class="num">' + money(r.expected_value_usd) + '</td>' +
        '<td class="num">' + Math.round(r.launch_odds * 100) + '%</td>' +
        '<td><span class="pill ' + verdictFor(net) + '">' + verdictFor(net) + '</span></td>' +
        '<td class="num">' + money2(net) + '</td></tr>';
    }).join('');
    Array.prototype.forEach.call(document.querySelectorAll('#rows tr'), function (tr) {
      tr.addEventListener('click', function () { openDetail(tr.getAttribute('data-slug')); });
    });
  }

  function renderLive() {
    var sorted = live.slice().sort(function (a, b) { return b.mcap_usd - a.mcap_usd; });
    $('liveRows').innerHTML = sorted.slice(0, 40).map(function (c) {
      return '<tr><td><b>' + esc(c.name) + '</b><span class="sub">' + esc(c.slug) + '</span></td>' +
        '<td class="num">' + money(c.tvl_usd) + '</td>' +
        '<td class="num">' + money(c.mcap_usd) + '</td>' +
        '<td class="num">' + money(c.curve_usd) + '</td>' +
        '<td class="num">' + c.multiple.toFixed(2) + 'x</td></tr>';
    }).join('');
  }

  function renderMethod() {
    var v = val;
    $('methodBody').innerHTML =
      '<p><b>Comps.</b> ' + model.comps_n + ' live-token protocols after cleaning: bridges, versioned listings, and market-cap/TVL ratios outside 1/500–50x removed. Fit by least squares on log10 values, R&sup2; ' + model.r2 + '. The value measure is <b>market cap</b>, because the snapshot carries no FDV or token supply — a protocol whose circulating supply is a small share of total would look dearer than the curve says.</p>' +
      '<p><b>Implied.</b> Curve value from TVL, times growth (TVL projected two weeks from the 7-day rate, clamped &plusmn;30%, read through the curve slope), times seasoning (0.80 at launch to 1.00 at three years of age).</p>' +
      '<p><b>Launch odds.</b> The empirical token rate of the protocol&rsquo;s (category &times; age-bucket) cohort, smoothed toward its category rate and then the global rate. It is a cohort rate — never a launch date; the snapshot holds no launch dates and this board claims none.</p>' +
      '<p><b>Validation.</b> 5-fold median miss &times;' + v.folds5.median_miss.toFixed(2) + ' (' + (v.folds5.within_3x * 100).toFixed(0) + '% within 3x). Leave-one-out blind median miss &times;' + v.loo.median_miss.toFixed(2) + ' (' + (v.loo.within_3x * 100).toFixed(0) + '% within 3x); blind band P10–P90 &times;' + v.loo.p10_factor.toFixed(2) + ' to &times;' + v.loo.p90_factor.toFixed(2) + '. Time-split: fitted on protocols listed before ' + v.time_split.cutoff + ' (' + v.time_split.train_n + '), tested on later ones (' + v.time_split.test_n + '): median miss &times;' + v.time_split.median_miss.toFixed(2) + ' (' + (v.time_split.within_3x * 100).toFixed(0) + '% within 3x).</p>' +
      '<p><b>Farm economics.</b> A farmer gets a 10% community share of the expected value, split among an estimated farmer count (one per $25,000 of TVL, 1,000–20,000). Net = personal value &minus; capital &minus; gas for six transactions. FARM when net &gt; $100, THIN when positive, else SKIP. Capital is sized by TVL ($100 / $250 / $500); gas is priced from the main chain; the hold is 30 days for protocols under a year old, 45 for one to two years, 60 for older.</p>' +
      '<p><b>Set aside, not ranked.</b> ' + meta.set_aside + ' pre-token protocols are left off the board: exchanges and versioned listings, wrapped or staked products, protocols whose names start with a big exchange, and the Bridge, Canonical Bridge, CEX, Liquid Staking, Liquid Restaking and Restaked BTC categories. They are not worse — they are simply not this board&rsquo;s question.</p>' +
      '<p><b>Limits.</b> One day of TVL prices every row. TVL can be gamed and can leave overnight. Cohort odds are backward-looking: a category that launched often yesterday can stop tomorrow. The farmer count is an estimate, not snapshot data, and every net is an upper bound — nobody&rsquo;s slice is guaranteed and nobody&rsquo;s capital is risk-free. The protocol still has to launch, and if it launches into a crowded pool your share is smaller than the estimate.</p>';
  }

  function openDetail(slug) {
    var r = null;
    for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) r = rows[i];
    if (!r) return;
    state.detail = slug;
    var d = $('detail');
    var net = netFor(r, state.capital, state.share);
    var personal = (state.share * r.expected_value_usd) / r.farmers;
    var hours = hoursFor(r);
    var verdict = verdictFor(net);
    var pays = 'The 10% community share of the expected value is $' + Math.round(r.expected_value_usd * 0.1).toLocaleString('en-US') + ', split among an estimated ' + r.farmers.toLocaleString('en-US') + ' farmers — your slice is $' + Math.round(personal).toLocaleString('en-US') + '.';
    var note = verdict === 'FARM'
      ? pays + ' After $' + state.capital + ' capital and $' + (r.gas_usd * 6) + ' gas, you keep $' + Math.round(net).toLocaleString('en-US') + ' over about ' + hours.toFixed(1) + ' hours of work — about $' + (net / hours).toFixed(2) + '/hour — so this one clears the bar.'
      : verdict === 'THIN'
      ? pays + ' After $' + state.capital + ' capital and $' + (r.gas_usd * 6) + ' gas, you keep $' + Math.round(net).toLocaleString('en-US') + ' over about ' + hours.toFixed(1) + ' hours — about $' + (net / hours).toFixed(2) + '/hour. That does not beat a T-bill, and it leaves no room for a missed airdrop.'
      : pays + ' After $' + state.capital + ' capital and $' + (r.gas_usd * 6) + ' gas, you would lose $' + Math.round(-net).toLocaleString('en-US') + ' over about ' + hours.toFixed(1) + ' hours. The protocol is worth watching; farming it at this size is not.';
    var shares = [0.05, 0.1, 0.2];
    var caps = [100, 250, 500, 1000, 10000];
    var sensHead = '<tr><th>Capital &darr; / share &rarr;</th>' + shares.map(function (s) { return '<th class="num">' + Math.round(s * 100) + '%</th>'; }).join('') + '</tr>';
    var sensBody = caps.map(function (c) {
      return '<tr><td>$' + c.toLocaleString('en-US') + '</td>' + shares.map(function (s) {
        var n = (s * r.expected_value_usd) / r.farmers - c - r.gas_usd * 6;
        var cls = n > 100 ? 'color:var(--green)' : n > 0 ? 'color:var(--amber)' : 'color:var(--red)';
        return '<td class="num" style="' + cls + '">' + (n >= 0 ? '+' : '&minus;') + '$' + Math.round(Math.abs(n)).toLocaleString('en-US') + '</td>';
      }).join('') + '</tr>';
    }).join('');
    d.innerHTML =
      '<button class="close" id="closeDetail">Close</button>' +
      '<h2>#' + r.rank + ' ' + esc(r.name) + '</h2>' +
      '<p>' + esc(r.category || 'Uncategorized') + ' &middot; ' + esc(r.chains.join(', ')) + ' &middot; TVL ' + money(r.tvl_usd) + ' &middot; age ' + ageFmt(r.age_years) + (r.watchlist ? ' &middot; watchlist' : '') + '</p>' +
      '<h3>How the value is built</h3><div class="breakdown">' +
      '<div class="cell"><b>' + money(r.curve_usd) + '</b><span>curve value from TVL</span></div>' +
      '<div class="cell"><b>&times;' + r.growth_factor.toFixed(2) + '</b><span>growth, 2-week TVL projection</span></div>' +
      '<div class="cell"><b>&times;' + r.seasoning.toFixed(2) + '</b><span>seasoning, age ' + ageFmt(r.age_years) + '</span></div>' +
      '<div class="cell"><b>' + money(r.implied_value_usd) + '</b><span>implied value</span></div>' +
      '<div class="cell"><b>' + Math.round(r.launch_odds * 100) + '%</b><span>cohort launch odds</span></div>' +
      '<div class="cell eq"><b>' + money(r.expected_value_usd) + '</b><span>expected value (implied &times; odds)</span></div>' +
      '<div class="cell"><b>' + money(r.band_low_usd) + ' – ' + money(r.band_high_usd) + '</b><span>blind band P10–P90 on implied</span></div>' +
      '</div>' +
      '<h3>Farm economics — <span class="pill ' + verdict + '">' + verdict + '</span> at $' + state.capital + ' capital, ' + Math.round(state.share * 100) + '% share</h3>' +
      '<div class="breakdown">' +
      '<div class="cell"><b>$' + Math.round(personal).toLocaleString('en-US') + '</b><span>your slice of the share</span></div>' +
      '<div class="cell"><b>&minus;$' + state.capital + '</b><span>capital, TVL-sized</span></div>' +
      '<div class="cell"><b>&minus;$' + (r.gas_usd * 6) + '</b><span>gas, 6 tx on ' + esc(r.chains[0] || '') + '</span></div>' +
      '<div class="cell eq"><b>' + (net >= 0 ? '+' : '&minus;') + '$' + Math.round(Math.abs(net)).toLocaleString('en-US') + '</b><span>net, ' + hours.toFixed(1) + ' h work &asymp; $' + (net / hours).toFixed(2) + '/h</span></div>' +
      '</div>' +
      '<p class="note">' + esc(note) + '</p>' +
      '<h3>Sensitivity — net at each capital and share</h3>' +
      '<div class="tablewrap"><table class="sens"><thead>' + sensHead + '</thead><tbody>' + sensBody + '</tbody></table></div>' +
      '<h3>Farm plan — ' + r.hold_days + ' days, about ' + hours.toFixed(1) + ' hours of work</h3>' +
      '<ol class="steps">' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>';
    d.hidden = false;
    $('closeDetail').addEventListener('click', function () {
      d.hidden = true;
      state.detail = null;
      history.replaceState(null, '', location.pathname + location.search + '#/');
    });
    d.scrollIntoView({ block: 'start' });
  }

  function showTab(tab) {
    state.tab = tab;
    Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-tab') === tab);
    });
    $('tab-board').hidden = tab !== 'board';
    $('tab-live').hidden = tab !== 'live';
    $('tab-method').hidden = tab !== 'method';
    if (tab === 'live') renderLive();
    if (tab === 'method') renderMethod();
  }

  function applyHash() {
    var h = location.hash || '';
    var m = h.match(/^#\/detail\/(.+)$/);
    if (m) {
      // Detail-shot mode: the page leads with the detail panel, so a
      // screenshot taken from the top shows the breakdown, economics and
      // farm plan without a scroll (headless screenshots capture from the top).
      document.body.classList.add('shot-detail');
      showTab('board');
      openDetail(decodeURIComponent(m[1]));
      return;
    }
    var f = h.match(/^#\/filter\/(.+)$/);
    if (f) {
      showTab('board');
      state.cat = decodeURIComponent(f[1]);
      $('cat').value = state.cat;
      renderBoard();
      return;
    }
    var t = h.match(/^#\/tab\/(board|live|method)$/);
    if (t) {
      showTab(t[1]);
      return;
    }
    showTab('board');
  }

  $('q').addEventListener('input', function () { state.q = $('q').value; renderBoard(); });
  $('cat').addEventListener('change', function () { state.cat = $('cat').value; renderBoard(); });
  $('chain').addEventListener('change', function () { state.chain = $('chain').value; renderBoard(); });
  $('watch').addEventListener('change', function () { state.watch = $('watch').checked; renderBoard(); });
  $('sort').addEventListener('change', function () { state.sort = $('sort').value; renderBoard(); });
  $('capital').addEventListener('change', function () { state.capital = parseInt($('capital').value, 10); renderBoard(); if (state.detail) openDetail(state.detail); });
  $('share').addEventListener('change', function () { state.share = parseFloat($('share').value); renderBoard(); if (state.detail) openDetail(state.detail); });
  Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (b) {
    b.addEventListener('click', function () {
      showTab(b.getAttribute('data-tab'));
      history.replaceState(null, '', location.pathname + location.search + '#/tab/' + b.getAttribute('data-tab'));
    });
  });
  window.addEventListener('hashchange', applyHash);

  renderHero();
  fillSelects();
  applyHash();
  renderBoard();
})();
