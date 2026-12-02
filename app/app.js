/* Soundbar - control app for the LG SN11RG, running on an LG webOS TV. */
(function () {
  'use strict';

  var SERVICE = 'luna://com.sam.sn11rg.service/';
  var HOST_KEY = 'sn11rg.host';

  var KEY = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 461, ESC: 27, BACKSPACE: 8 };

  // Index -> name, as the soundbar numbers them (same order as python-temescal).
  var EQ_NAMES = ['Standard', 'Bass', 'Flat', 'Boost', 'Treble and Bass', 'User EQ', 'Music', 'Cinema',
    'Night', 'News', 'Voice', 'IA Sound', 'Adaptive Sound Control', 'Movie', 'Bass Blast', 'Dolby Atmos',
    'DTS Virtual:X', 'Bass Boost Plus', 'DTS:X', 'AI Sound Pro', 'Clear Voice', 'Sports', 'Game'];
  var FUNC_NAMES = ['Wi-Fi', 'Bluetooth', 'Portable', 'Aux', 'Optical', 'CP', 'HDMI', 'ARC', 'Spotify',
    'Optical 2', 'HDMI 2', 'HDMI 3', 'LG TV', 'Mic', 'Chromecast', 'Optical / HDMI ARC', 'LG Optical',
    'FM', 'USB', 'USB 2', 'eARC (TV)'];
  var DEFAULT_INPUTS = [20, 6, 4, 1, 0, 18];

  // Speaker level settings, in the order LG's app shows them. Others the
  // soundbar reports (any i_<name>_level) are added automatically.
  var KNOWN_LEVELS = [
    { key: 'i_woofer_level', label: 'Subwoofer', min: -15, max: 6, always: true },
    { key: 'i_center_level', label: 'Centre', hint: 'Dialogue', min: -6, max: 6, always: true },
    { key: 'i_top_level', label: 'Overhead', hint: 'Up-firing speakers on the bar', min: -6, max: 6, always: true },
    { key: 'i_side_level', label: 'Side', min: -6, max: 6 },
    { key: 'i_rear_level', label: 'Rear', min: -6, max: 6, always: true },
    { key: 'i_rear_top_level', label: 'Rear overhead', min: -6, max: 6 }
  ];
  var LEVEL_GUESS = { side: 'Side', wide: 'Side', rear_top: 'Rear overhead', top_rear: 'Rear overhead', rear_height: 'Rear overhead', rtop: 'Rear overhead' };

  var CLIPS = [
    { id: 'front-left', name: 'Front left', hint: 'Reference' },
    { id: 'centre', name: 'Centre', hint: 'Match with the Centre level' },
    { id: 'front-right', name: 'Front right', hint: 'Should match front left' },
    { id: 'subwoofer', name: 'Subwoofer', hint: 'Match with the Subwoofer level' },
    { id: 'surround-left', name: 'Surround left', hint: 'Side or Rear level' },
    { id: 'surround-right', name: 'Surround right', hint: 'Side or Rear level' }
  ];

  // ---------------------------------------------------------------- state

  var S = { status: 'idle', host: '', error: null, d: {}, serviceDown: false };
  var locks = {};       // "MSG.key" -> time until which incoming values are ignored
  var pending = {};     // "MSG.key" -> timer for a queued send
  var scan = { running: false, done: false, found: [], ranges: [], error: null };
  var tune = { url: null, error: null, playing: null, playError: null };
  var ui = { tab: 0, zone: 'rows', row: 0, editing: false, overlay: false, hold: 0, jumpOnConnect: false };
  var bridges = [];     // keep luna bridges alive until they answer

  function get(msg, key) {
    var m = S.d[msg];
    return m ? m[key] : undefined;
  }

  function getAny(pairs) {
    for (var i = 0; i < pairs.length; i++) {
      var v = get(pairs[i][0], pairs[i][1]);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  function num(v, fallback) {
    return typeof v === 'number' && isFinite(v) ? v : fallback;
  }

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  // ---------------------------------------------------------------- luna

  function luna(method, params, cb, keep) {
    if (!window.PalmServiceBridge) {
      if (cb) cb({ returnValue: false, errorText: 'This app only works on the TV' });
      return null;
    }
    var bridge = new window.PalmServiceBridge();
    bridges.push(bridge);
    bridge.onservicecallback = function (raw) {
      var res;
      try { res = JSON.parse(raw); } catch (e) { res = { returnValue: false, errorText: String(raw) }; }
      if (!keep) {
        var i = bridges.indexOf(bridge);
        if (i >= 0) bridges.splice(i, 1);
      }
      if (cb) cb(res);
    };
    bridge.call(SERVICE + method, JSON.stringify(params || {}));
    return bridge;
  }

  var sub = null;
  var resubTimer = null;

  function subscribe() {
    if (sub) { try { sub.cancel(); } catch (e) { /* ignore */ } }
    sub = luna('events', { subscribe: true, host: S.host || undefined }, onEvent, true);
  }

  function onEvent(res) {
    if (res.returnValue === false || res.errorCode) {
      S.serviceDown = true;
      S.error = res.errorText || 'Background service stopped';
      render();
      clearTimeout(resubTimer);
      resubTimer = setTimeout(subscribe, 3000);
      return;
    }
    S.serviceDown = false;
    if (res.type === 'snapshot') {
      var st = res.state || {};
      Object.keys(st).forEach(function (msg) { applyUpdate(msg, st[msg]); });
      setStatus(res);
      loadTuneInfo();
    } else if (res.type === 'status') {
      setStatus(res);
    } else if (res.type === 'update') {
      applyUpdate(res.msg, res.data || {}, res.final);
    } else if (res.type === 'play') {
      playClip(res.clip);
    } else if (res.type === 'stop') {
      stopClip();
    }
    render();
  }

  function setStatus(res) {
    var was = S.status;
    S.status = res.status || 'idle';
    if (res.host) S.host = res.host;
    S.error = res.error || null;
    if (S.status === 'connected' && was !== 'connected' && ui.jumpOnConnect) {
      ui.jumpOnConnect = false;
      ui.tab = 0; ui.zone = 'rows'; ui.row = 0;
      toast('Connected');
    }
  }

  // While a change is on its way, keep showing the value asked for until the
  // soundbar reports it, the service says it has finished, or 10 seconds pass.
  function applyUpdate(msg, data, final) {
    var cur = S.d[msg] || (S.d[msg] = {});
    var now = Date.now();
    Object.keys(data).forEach(function (k) {
      var id = msg + '.' + k;
      var lock = locks[id];
      if (lock) {
        if (pending[id]) return;
        if (!final && now < lock.until && data[k] !== lock.target) return;
        delete locks[id];
      }
      cur[k] = data[k];
    });
  }

  // Change a value on screen straight away, then send it after a short pause
  // (so holding a button doesn't flood the soundbar).
  function setValue(msg, key, value, delay) {
    if (S.status !== 'connected') {
      toast('The soundbar isn\'t connected yet');
      return;
    }
    var id = msg + '.' + key;
    (S.d[msg] || (S.d[msg] = {}))[key] = value;
    locks[id] = { until: Infinity, target: value };
    clearTimeout(pending[id]);
    pending[id] = setTimeout(function () {
      delete pending[id];
      var data = {};
      data[key] = S.d[msg][key];
      locks[id] = { until: Date.now() + 10000, target: data[key] };
      luna('set', { msg: msg, data: data }, function (res) {
        if (!res.returnValue) toast(res.errorText || 'Could not change that');
      });
    }, delay || 0);
    render();
  }

  // ---------------------------------------------------------------- test clips

  var player = document.getElementById('player');

  function playClip(clip) {
    tune.playing = clip;
    tune.playError = null;
    player.loop = true;
    player.src = 'clips/' + clip + '.mp4';
    var p = player.play();
    if (p && p.catch) {
      p.catch(function (e) { reportPlayError(clip, e && e.message ? e.message : 'playback refused'); });
    }
  }

  function stopClip() {
    tune.playing = null;
    try { player.pause(); } catch (e) { /* ignore */ }
    player.removeAttribute('src');
    try { player.load(); } catch (e) { /* ignore */ }
  }

  function reportPlayError(clip, why) {
    if (tune.playing !== clip) return;
    var text = 'The TV couldn\'t play the test sound (' + why + ')';
    tune.playing = null;
    tune.playError = text;
    luna('playerState', { error: text });
    toast(text);
    render();
  }

  player.addEventListener('playing', function () {
    if (tune.playing) luna('playerState', { clip: tune.playing });
  });

  player.addEventListener('error', function () {
    if (!tune.playing) return;
    var code = player.error ? player.error.code : '?';
    reportPlayError(tune.playing, 'error ' + code);
  });

  function loadTuneInfo() {
    luna('tuneInfo', {}, function (res) {
      if (res.returnValue) {
        tune.url = res.url || null;
        tune.error = res.error || null;
      } else {
        tune.error = res.errorText || 'Couldn\'t start the phone page';
      }
      render();
    });
  }

  // ---------------------------------------------------------------- formatting

  function fmtDb(v) {
    if (v === undefined) return '—';
    if (v > 0) return '+' + v + ' dB';
    if (v < 0) return '−' + Math.abs(v) + ' dB';
    return '0 dB';
  }

  function fmtPlain(v) { return v === undefined ? '—' : String(v); }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  // ---------------------------------------------------------------- row builders

  function range(o) {
    o.type = 'range';
    o.lo = function () { return num(o.minKey ? get(o.msg, o.minKey) : undefined, o.min); };
    o.hi = function () { return num(o.maxKey ? get(o.msg, o.maxKey) : undefined, o.max); };
    o.value = function () { return get(o.msg, o.key); };
    return o;
  }

  function toggle(o) {
    o.type = 'toggle';
    o.value = function () { return get(o.msg, o.key); };
    return o;
  }

  function button(o) { o.type = 'button'; return o; }
  function note(text, cls) { return { type: 'note', text: text, cls: cls || '' }; }
  function section(text) { return { type: 'section', text: text }; }

  function eqOptions() {
    var list = getAny([['EQ_VIEW_INFO', 'ai_eq_list'], ['SETTING_VIEW_INFO', 'ai_eq_list']]);
    if (!Array.isArray(list) || !list.length) list = [0, 19, 7, 20, 21, 22, 6, 14, 2, 5];
    return list.map(function (i) { return { value: i, label: EQ_NAMES[i] || ('Mode ' + i) }; });
  }

  function currentEq() { return getAny([['EQ_VIEW_INFO', 'i_curr_eq'], ['SETTING_VIEW_INFO', 'i_curr_eq']]); }
  function currentInput() { return getAny([['FUNC_VIEW_INFO', 'i_curr_func'], ['SPK_LIST_VIEW_INFO', 'i_curr_func']]); }

  function levelRows() {
    var st = S.d.SETTING_VIEW_INFO || {};
    var list = [];
    var seen = {};
    KNOWN_LEVELS.forEach(function (k) {
      seen[k.key] = true;
      if (k.always || st[k.key] !== undefined) list.push(k);
    });
    Object.keys(st).forEach(function (key) {
      var m = /^i_(.+)_level$/.exec(key);
      if (!m || seen[key]) return;
      var name = m[1];
      list.push({
        key: key, min: -6, max: 6,
        label: LEVEL_GUESS[name] || name.replace(/_/g, ' ').replace(/^./, function (c) { return c.toUpperCase(); })
      });
    });
    return list.map(function (k) {
      var base = k.key.replace(/^i_/, '').replace(/_level$/, '');
      return range({
        label: k.label, hint: k.hint, msg: 'SETTING_VIEW_INFO', key: k.key,
        minKey: 'i_' + base + '_min', maxKey: 'i_' + base + '_max', min: k.min, max: k.max, fmt: fmtDb
      });
    });
  }

  function soundRows() {
    return [
      range({ label: 'Volume', msg: 'SPK_LIST_VIEW_INFO', key: 'i_vol', minKey: 'i_vol_min', maxKey: 'i_vol_max', min: 0, max: 40, fmt: fmtPlain }),
      toggle({ label: 'Mute', msg: 'SPK_LIST_VIEW_INFO', key: 'b_mute' }),
      {
        type: 'choice', label: 'Sound mode', hint: 'Changes as you scroll',
        msg: 'EQ_VIEW_INFO', key: 'i_curr_eq', delay: 500,
        options: eqOptions, value: currentEq
      },
      range({ label: 'Bass', hint: 'Custom EQ', msg: 'EQ_VIEW_INFO', key: 'i_bass', min: -6, max: 6, fmt: fmtDb }),
      range({ label: 'Treble', hint: 'Custom EQ', msg: 'EQ_VIEW_INFO', key: 'i_treble', min: -6, max: 6, fmt: fmtDb }),
      toggle({ label: 'Night mode', hint: 'Softens loud peaks for late nights', msg: 'SETTING_VIEW_INFO', key: 'b_night_mode' }),
      toggle({ label: 'Dynamic range control', hint: 'Evens out loud and quiet parts', msg: 'SETTING_VIEW_INFO', key: 'b_drc' }),
      toggle({ label: 'Auto volume', hint: 'Smooths sudden jumps in volume', msg: 'SETTING_VIEW_INFO', key: 'b_auto_vol' })
    ];
  }

  function speakerRows() {
    return levelRows().concat([
      toggle({ label: 'Rear speakers', hint: 'Wireless rears on or off', msg: 'SETTING_VIEW_INFO', key: 'b_rear' }),
      toggle({ label: 'DTS Neural:X', hint: 'Spreads ordinary sound into the height speakers', msg: 'SETTING_VIEW_INFO', key: 'b_neuralx' })
    ]);
  }

  function tuneRows() {
    var rows = [{ type: 'qr' }];
    CLIPS.forEach(function (c) {
      var on = tune.playing === c.id;
      rows.push(button({
        label: c.name, hint: c.hint, btn: on ? 'Playing — stop' : 'Play', active: on,
        action: function () {
          if (tune.playing === c.id) luna('stop', {});
          else luna('play', { clip: c.id }, function (res) { if (!res.returnValue) toast(res.errorText || 'Couldn\'t play that'); });
        }
      }));
    });
    rows.push(button({ label: 'Stop', btn: 'Stop', action: function () { luna('stop', {}); } }));
    rows.push(button({
      label: 'Soundbar\'s own test tone', btn: 'Play',
      action: function () {
        luna('testTone', {}, function (res) { toast(res.returnValue ? 'Test tone sent' : (res.errorText || 'Could not play the tone')); });
      }
    }));
    if (tune.playError) rows.push(note(tune.playError, 'bad'));
    return rows;
  }

  function delayRows() {
    return [
      range({
        label: 'Audio delay', hint: 'Hold ◀ ▶ to move faster',
        msg: 'SETTING_VIEW_INFO', key: 'i_av_sync', min: 0, max: 300, step: 1, bigStep: 10, fmt: fmtPlain
      }),
      button({
        label: 'Reset delay', btn: 'Set to 0',
        action: function () { setValue('SETTING_VIEW_INFO', 'i_av_sync', 0, 0); }
      }),
      note('Use this when voices don\'t line up with lips. Higher numbers make the sound come later. The setting is stored on the soundbar, so it stays after you close this app.')
    ];
  }

  function inputRows() {
    var list = getAny([['FUNC_VIEW_INFO', 'ai_func_list'], ['SPK_LIST_VIEW_INFO', 'ai_func_list']]);
    if (!Array.isArray(list) || !list.length) list = DEFAULT_INPUTS;
    var cur = currentInput();
    var rows = list.map(function (i) {
      return {
        type: 'radio',
        label: FUNC_NAMES[i] || ('Input ' + i),
        on: cur === i,
        action: function () { setValue('FUNC_VIEW_INFO', 'i_curr_func', i, 0); }
      };
    });
    rows.push(note('The TV\'s sound comes in on eARC (TV).'));
    return rows;
  }

  function settingsRows() {
    return [
      toggle({ label: 'Auto power', hint: 'Turns on and off with the TV', msg: 'SETTING_VIEW_INFO', key: 'b_auto_power' }),
      toggle({ label: 'Auto display off', hint: 'Front display switches itself off', msg: 'SETTING_VIEW_INFO', key: 'b_auto_display' }),
      toggle({ label: 'TV remote control', hint: 'Lets other TV remotes change the volume', msg: 'SETTING_VIEW_INFO', key: 'b_tv_remote' }),
      toggle({ label: 'Bluetooth standby', hint: 'Bluetooth can wake the soundbar', msg: 'SETTING_VIEW_INFO', key: 'b_bt_standby' }),
      toggle({ label: 'Bluetooth restriction', hint: 'Only LG TVs can connect over Bluetooth', msg: 'SETTING_VIEW_INFO', key: 'b_conn_bt_limit' }),
      range({
        label: 'Sleep timer', msg: 'SETTING_VIEW_INFO', key: 'i_sleep_time', min: 0, max: 180, step: 10,
        fmt: function (v) { return v === undefined ? '—' : (v === 0 ? 'Off' : v + ' min'); }
      })
    ];
  }

  function connectionRows() {
    var rows = [
      { type: 'text', label: 'Soundbar address', hint: 'Press OK to type it, e.g. 192.168.0.23' },
      button({
        label: 'Find my soundbar', hint: 'Searches the TV\'s network',
        btn: scan.running ? 'Searching…' : 'Search', action: startScan
      })
    ];
    if (scan.found.length) {
      rows.push(section('Found'));
      scan.found.forEach(function (h) {
        rows.push(button({
          label: h.name || 'LG soundbar', hint: h.host,
          btn: h.host === S.host ? 'In use' : 'Use this',
          action: function () { useHost(h.host); }
        }));
      });
    } else if (scan.done && !scan.running) {
      rows.push(note(scan.error ? scan.error :
        'No soundbar found on ' + (scan.ranges.join(', ') || 'the network') +
        '. Check the soundbar is set up on Wi-Fi (an HDMI cable alone isn\'t enough) and on the same network as the TV.', 'bad'));
    }
    rows.push(section('Tools'));
    rows.push(button({
      label: 'Reconnect', btn: 'Reconnect',
      action: function () { luna('reconnect', {}, function () { toast('Reconnecting…'); }); }
    }));
    rows.push(button({ label: 'Show everything the soundbar reports', hint: 'Handy for troubleshooting', btn: 'Open', action: openRaw }));
    if (S.error) rows.push(note(S.error, 'bad'));
    return rows;
  }

  var TABS = [
    { id: 'sound', label: 'Sound', rows: soundRows },
    { id: 'speakers', label: 'Speakers', rows: speakerRows },
    { id: 'tune', label: 'Tune', rows: tuneRows, onShow: loadTuneInfo },
    { id: 'delay', label: 'Delay', rows: delayRows },
    { id: 'input', label: 'Input', rows: inputRows },
    { id: 'settings', label: 'Settings', rows: settingsRows },
    { id: 'connection', label: 'Connection', rows: connectionRows }
  ];
  var CONNECTION_TAB = TABS.length - 1;

  var rows = [];

  function focusable(r) { return r.type !== 'note' && r.type !== 'section' && r.type !== 'qr'; }

  // ---------------------------------------------------------------- rendering

  var renderQueued = false;
  function render() {
    if (renderQueued) return;
    renderQueued = true;
    (window.requestAnimationFrame || setTimeout)(function () {
      renderQueued = false;
      draw();
    });
  }

  function draw() {
    drawHeader();
    drawTabs();
    if (!ui.editing) drawRows();
    if (ui.overlay) drawRaw();
  }

  function drawHeader() {
    var name = getAny([['SPK_LIST_VIEW_INFO', 's_user_name'], ['SETTING_VIEW_INFO', 's_user_name'], ['PRODUCT_INFO', 's_model_name']]);
    document.getElementById('name').textContent = name || 'Soundbar';

    var bits = [];
    var inp = currentInput();
    var eq = currentEq();
    var vol = get('SPK_LIST_VIEW_INFO', 'i_vol');
    if (inp !== undefined) bits.push(FUNC_NAMES[inp] || ('Input ' + inp));
    if (eq !== undefined) bits.push(EQ_NAMES[eq] || ('Mode ' + eq));
    if (vol !== undefined) bits.push('Volume ' + vol + (get('SPK_LIST_VIEW_INFO', 'b_mute') ? ' (muted)' : ''));
    document.getElementById('summary').innerHTML = bits.length ? esc(bits.join('  ·  ')) : '&nbsp;';

    var el = document.getElementById('status');
    var text;
    var cls = S.status;
    if (S.serviceDown) { text = 'Background service not running'; cls = 'problem'; }
    else if (S.status === 'connected') text = 'Connected · ' + S.host;
    else if (S.status === 'connecting') text = 'Connecting to ' + S.host + '…';
    else if (S.status === 'reconnecting') { text = 'Can\'t reach ' + S.host + ' — retrying'; cls = 'problem'; }
    else text = S.host ? 'Not connected' : 'No soundbar set';
    el.className = 'status ' + cls;
    el.querySelector('.text').textContent = text;
  }

  function drawTabs() {
    var html = TABS.map(function (t, i) {
      var cls = 'tab' + (i === ui.tab ? ' active' : '') + (i === ui.tab && ui.zone === 'tabs' ? ' focused' : '');
      return '<div class="' + cls + '" data-tab="' + i + '">' + esc(t.label) + '</div>';
    }).join('');
    document.getElementById('tabs').innerHTML = html;
  }

  function drawRows() {
    rows = TABS[ui.tab].rows();
    var idx = focusIndexes();
    if (!idx.length) ui.row = 0;
    else if (idx.indexOf(ui.row) === -1) ui.row = idx[Math.min(idx.length - 1, Math.max(0, nearest(idx, ui.row)))];

    var connected = S.status === 'connected';
    var html = rows.map(function (r, i) {
      var focused = ui.zone === 'rows' && i === ui.row;
      return rowHtml(r, i, focused, connected);
    }).join('');
    var box = document.getElementById('rows');
    box.className = 'tab-' + TABS[ui.tab].id;
    box.innerHTML = html;
    var f = box.querySelector('.row.focused');
    if (f && f.scrollIntoView) f.scrollIntoView({ block: 'nearest' });
  }

  function nearest(list, target) {
    var best = 0;
    for (var i = 0; i < list.length; i++) if (Math.abs(list[i] - target) < Math.abs(list[best] - target)) best = i;
    return best;
  }

  function labelHtml(r, extraHint) {
    var hint = r.hint || '';
    if (extraHint) hint = hint ? hint + ' · ' + extraHint : extraHint;
    return '<div class="label"><span class="name">' + esc(r.label) + '</span>' +
      (hint ? '<span class="hint">' + esc(hint) + '</span>' : '') + '</div>';
  }

  var qrCache = { url: null, svg: '' };

  function qrHtml() {
    var body;
    if (tune.url && window.QR) {
      if (qrCache.url !== tune.url) {
        qrCache.url = tune.url;
        try { qrCache.svg = window.QR.svg(tune.url, 8); } catch (e) { qrCache.svg = ''; }
      }
      body = '<div class="qr">' + qrCache.svg + '</div>' +
        '<div class="qr-title">Scan with your phone</div>' +
        '<div class="qr-url">' + esc(tune.url) + '</div>' +
        '<div class="qr-help">Sit in your usual spot, play <b>Front left</b>, then match each speaker to it.</div>';
    } else {
      body = '<div class="qr-title">Phone page</div><div class="qr-help">' +
        esc(tune.error || 'Starting…') + '</div>';
    }
    return '<div class="qr-card">' + body + '</div>';
  }

  function rowHtml(r, i, focused, connected) {
    if (r.type === 'note') return '<div class="note ' + r.cls + '">' + esc(r.text) + '</div>';
    if (r.type === 'section') return '<div class="section">' + esc(r.text) + '</div>';
    if (r.type === 'qr') return qrHtml();

    var v = r.value ? r.value() : undefined;
    var missing = connected && r.value && v === undefined;
    var cls = 'row t-' + r.type + (focused ? ' focused' : '') + (missing ? ' missing' : '') + (r.active ? ' active' : '');
    var open = '<div class="' + cls + '" data-i="' + i + '">';
    var extra = missing ? 'Not reported by soundbar' : '';

    if (r.type === 'range') {
      var lo = r.lo(), hi = r.hi();
      var cur = num(v, lo < 0 && hi > 0 ? 0 : lo);
      var span = hi - lo || 1;
      var pos = (clamp(cur, lo, hi) - lo) / span * 100;
      var zero = lo < 0 && hi > 0 ? (0 - lo) / span * 100 : 0;
      var left = Math.min(zero, pos), width = Math.abs(pos - zero);
      return open + labelHtml(r, extra) +
        '<div class="ctl">' +
        '<button class="step" data-act="-1">−</button>' +
        '<div class="track"><div class="fill" style="left:' + left + '%;width:' + width + '%"></div>' +
        (lo < 0 && hi > 0 ? '<div class="zero" style="left:' + zero + '%"></div>' : '') + '</div>' +
        '<button class="step" data-act="1">+</button>' +
        '<div class="val">' + esc(r.fmt(v)) + '</div>' +
        '</div></div>';
    }
    if (r.type === 'toggle') {
      var sw = v === true ? ' on' : (v === undefined ? ' unknown' : '');
      return open + labelHtml(r, extra) +
        '<div class="ctl"><div class="val">' + (v === undefined ? '—' : (v ? 'On' : 'Off')) + '</div>' +
        '<div class="switch' + sw + '"></div></div></div>';
    }
    if (r.type === 'choice') {
      var opts = r.options();
      var label = '—';
      opts.forEach(function (o) { if (o.value === v) label = o.label; });
      if (v !== undefined && label === '—') label = EQ_NAMES[v] || ('Mode ' + v);
      return open + labelHtml(r, extra) +
        '<div class="ctl"><button class="step" data-act="-1">‹</button>' +
        '<div class="choice-val">' + esc(label) + '</div>' +
        '<button class="step" data-act="1">›</button></div></div>';
    }
    if (r.type === 'button') {
      return open + labelHtml(r) + '<div class="ctl"><div class="btn">' + esc(r.btn || 'OK') + '</div></div></div>';
    }
    if (r.type === 'radio') {
      return open + labelHtml(r) + '<div class="ctl"><div class="radio' + (r.on ? ' on' : '') + '"></div></div></div>';
    }
    if (r.type === 'text') {
      return open + labelHtml(r) + '<div class="ctl">' +
        '<input id="host" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" value="' +
        esc(S.host || '') + '" placeholder="192.168.0.x"></div></div>';
    }
    return '';
  }

  function drawRaw() {
    var dump = {
      status: S.status,
      host: S.host,
      error: S.error,
      reported: S.d
    };
    document.getElementById('raw').textContent = JSON.stringify(dump, null, 2);
  }

  var toastTimer = null;
  function toast(text) {
    var el = document.getElementById('toast');
    el.textContent = text;
    el.className = 'show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = ''; }, 2600);
  }

  // ---------------------------------------------------------------- actions

  function focusIndexes() {
    var out = [];
    rows.forEach(function (r, i) { if (focusable(r)) out.push(i); });
    return out;
  }

  function currentRow() { return ui.zone === 'rows' ? rows[ui.row] : null; }

  function moveRow(dir) {
    var idx = focusIndexes();
    var at = idx.indexOf(ui.row);
    if (dir < 0 && at <= 0) { ui.zone = 'tabs'; render(); return; }
    var next = idx[clamp(at + dir, 0, idx.length - 1)];
    if (next !== undefined) ui.row = next;
    render();
  }

  function switchTab(i) {
    i = clamp(i, 0, TABS.length - 1);
    if (i === ui.tab) return;
    ui.tab = i;
    ui.row = 0;
    if (TABS[i].onShow) TABS[i].onShow();
    render();
  }

  function adjust(dir, fast) {
    var r = currentRow();
    if (!r) return;
    if (r.type === 'range') {
      var lo = r.lo(), hi = r.hi();
      var cur = num(r.value(), lo < 0 ? 0 : lo);
      var step = fast && r.bigStep ? r.bigStep : (r.step || 1);
      var next = clamp(cur + dir * step, lo, hi);
      if (next !== cur || r.value() === undefined) setValue(r.msg, r.key, next, 200);
    } else if (r.type === 'choice') {
      var opts = r.options();
      if (!opts.length) return;
      var v = r.value();
      var at = -1;
      opts.forEach(function (o, i) { if (o.value === v) at = i; });
      var n = at < 0 ? 0 : (at + dir + opts.length) % opts.length;
      setValue(r.msg, r.key, opts[n].value, r.delay || 0);
    } else if (r.type === 'toggle') {
      var want = dir > 0;
      if (r.value() !== want) setValue(r.msg, r.key, want, 0);
    }
  }

  function activate() {
    var r = currentRow();
    if (!r) return;
    if (r.type === 'toggle') setValue(r.msg, r.key, !r.value(), 0);
    else if (r.type === 'button' || r.type === 'radio') r.action();
    else if (r.type === 'text') startEditing();
  }

  function startEditing() {
    var input = document.getElementById('host');
    if (!input) return;
    ui.editing = true;
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* ignore */ }
  }

  function stopEditing(save) {
    var input = document.getElementById('host');
    ui.editing = false;
    if (input) {
      var value = input.value.trim();
      input.blur();
      if (save && value) useHost(value);
    }
    render();
  }

  function useHost(host) {
    try { localStorage.setItem(HOST_KEY, host); } catch (e) { /* ignore */ }
    var same = host === S.host;
    if (!same) S.d = {};
    S.host = host;
    if (same && S.status === 'connected') {
      ui.tab = 0; ui.zone = 'rows'; ui.row = 0;
      luna('refresh', {});
      render();
      return;
    }
    ui.jumpOnConnect = true;
    luna('connect', { host: host }, function (res) {
      if (!res.returnValue) toast(res.errorText || 'Could not use that address');
    });
    render();
  }

  function startScan(auto) {
    if (scan.running) return;
    scan.running = true;
    scan.done = false;
    scan.found = [];
    scan.error = null;
    render();
    luna('scan', {}, function (res) {
      scan.running = false;
      scan.done = true;
      if (res.returnValue) {
        scan.found = res.found || [];
        scan.ranges = res.ranges || [];
        if (auto === true && scan.found.length === 1 && !S.host) useHost(scan.found[0].host);
      } else {
        scan.error = res.errorText || 'Search failed';
      }
      render();
    });
  }

  function openRaw() {
    ui.overlay = true;
    document.getElementById('overlay').hidden = false;
    document.getElementById('raw').scrollTop = 0;
    luna('refresh', {});
    drawRaw();
  }

  function closeRaw() {
    ui.overlay = false;
    document.getElementById('overlay').hidden = true;
  }

  function goBack() {
    if (ui.overlay) { closeRaw(); return; }
    if (ui.zone === 'rows') { ui.zone = 'tabs'; render(); return; }
    if (tune.playing) luna('stop', {});
    if (window.PalmSystem && window.PalmSystem.platformBack) window.PalmSystem.platformBack();
    else window.close();
  }

  // ---------------------------------------------------------------- input

  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;

    if (ui.editing) {
      if (k === KEY.OK) { e.preventDefault(); stopEditing(true); }
      else if (k === KEY.BACK || k === KEY.ESC) { e.preventDefault(); stopEditing(false); }
      return;
    }

    if (ui.overlay) {
      var raw = document.getElementById('raw');
      if (k === KEY.UP) raw.scrollTop -= 160;
      else if (k === KEY.DOWN) raw.scrollTop += 160;
      else if (k === KEY.BACK || k === KEY.ESC || k === KEY.BACKSPACE || k === KEY.OK) closeRaw();
      e.preventDefault();
      return;
    }

    ui.hold = e.repeat ? ui.hold + 1 : 0;
    var fast = ui.hold > 5;

    switch (k) {
      case KEY.LEFT:
        if (ui.zone === 'tabs') switchTab(ui.tab - 1); else adjust(-1, fast);
        break;
      case KEY.RIGHT:
        if (ui.zone === 'tabs') switchTab(ui.tab + 1); else adjust(1, fast);
        break;
      case KEY.UP:
        if (ui.zone === 'rows') moveRow(-1);
        break;
      case KEY.DOWN:
        if (ui.zone === 'tabs') {
          if (focusIndexes().length) { ui.zone = 'rows'; ui.row = focusIndexes()[0]; render(); }
        } else moveRow(1);
        break;
      case KEY.OK:
        if (ui.zone === 'tabs') {
          if (focusIndexes().length) { ui.zone = 'rows'; ui.row = focusIndexes()[0]; render(); }
        } else activate();
        break;
      case KEY.BACK:
      case KEY.ESC:
      case KEY.BACKSPACE:
        goBack();
        break;
      default:
        return;
    }
    e.preventDefault();
  });

  document.addEventListener('keyup', function () { ui.hold = 0; });

  // Magic Remote pointer
  var rowsEl = document.getElementById('rows');

  rowsEl.addEventListener('mouseover', function (e) {
    if (ui.editing) return;
    var rowEl = e.target.closest ? e.target.closest('.row') : null;
    if (!rowEl) return;
    var i = Number(rowEl.getAttribute('data-i'));
    if (ui.zone !== 'rows' || ui.row !== i) {
      ui.zone = 'rows';
      ui.row = i;
      var prev = rowsEl.querySelector('.row.focused');
      if (prev) prev.classList.remove('focused');
      rowEl.classList.add('focused');
      drawTabs();
    }
  });

  rowsEl.addEventListener('click', function (e) {
    if (ui.editing) return;
    var rowEl = e.target.closest ? e.target.closest('.row') : null;
    if (!rowEl) return;
    ui.zone = 'rows';
    ui.row = Number(rowEl.getAttribute('data-i'));
    var act = e.target.getAttribute && e.target.getAttribute('data-act');
    if (act) adjust(Number(act), false);
    else activate();
  });

  document.getElementById('tabs').addEventListener('click', function (e) {
    var t = e.target.getAttribute && e.target.getAttribute('data-tab');
    if (t === null || t === undefined) return;
    switchTab(Number(t));
    ui.zone = 'tabs';
    render();
  });

  document.getElementById('overlay').addEventListener('click', closeRaw);

  // ---------------------------------------------------------------- start

  try { S.host = localStorage.getItem(HOST_KEY) || ''; } catch (e) { S.host = ''; }

  if (!window.PalmServiceBridge) {
    S.serviceDown = true;
    S.error = 'This app only works on the TV';
  }

  if (!S.host) {
    ui.tab = CONNECTION_TAB;
    ui.zone = 'rows';
    ui.row = 0;
  }

  draw();
  subscribe();
  if (!S.host) startScan(true);
})();
