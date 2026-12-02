/*
 * webOS background service for the Soundbar app.
 * The TV app talks to this over luna; this talks to the soundbar over TCP.
 *
 *   events  (subscribe)  live status + everything the soundbar reports
 *   connect {host}       set / change the soundbar address
 *   reconnect            drop and re-open the connection
 *   set     {msg, data}  change a setting
 *   testTone             play the soundbar's built-in test tone
 *   refresh              ask the soundbar for everything again
 *   scan                 look for soundbars on the TV's network
 */
'use strict';

var pkg = require('./package.json');
var Service = require('webos-service');
var sb = require('./soundbar');

var service = new Service(pkg.name);
var bar = new sb.Soundbar();

// Messages the app is allowed to change. Factory reset is deliberately left out.
var SETTABLE = {
  SPK_LIST_VIEW_INFO: true,
  SETTING_VIEW_INFO: true,
  EQ_VIEW_INFO: true,
  FUNC_VIEW_INFO: true
};

// ---------- keep the service running while the app is open ----------

var subscribers = {};
var keepAlive = null;
var creatingKeepAlive = false;
var wantAlive = false;
var scanning = false;

function syncKeepAlive() {
  try {
    if ((wantAlive || scanning) && !keepAlive && !creatingKeepAlive) {
      creatingKeepAlive = true;
      service.activityManager.create('sn11rg-keepalive', function (activity) {
        creatingKeepAlive = false;
        keepAlive = activity;
        syncKeepAlive();
      });
    } else if (!wantAlive && !scanning && keepAlive) {
      var a = keepAlive;
      keepAlive = null;
      service.activityManager.complete(a, function () {});
    }
  } catch (e) {
    console.error('keepAlive: ' + e.message);
  }
}

function subscriberCount() { return Object.keys(subscribers).length; }

function broadcast(payload) {
  payload.returnValue = true;
  payload.subscribed = true;
  Object.keys(subscribers).forEach(function (token) {
    try { subscribers[token].respond(payload); } catch (e) { delete subscribers[token]; }
  });
}

bar.on('status', function (status, error) {
  broadcast({ type: 'status', status: status, host: bar.host, error: error || null });
});

bar.on('update', function (msg, data) {
  broadcast({ type: 'update', msg: msg, data: data });
});

// ---------- methods ----------

var events = service.register('events');

events.on('request', function (message) {
  var payload = message.payload || {};
  if (message.isSubscription) {
    subscribers[message.uniqueToken] = message;
    wantAlive = true;
    syncKeepAlive();
  }
  message.respond({
    returnValue: true,
    subscribed: !!message.isSubscription,
    type: 'snapshot',
    status: bar.status,
    host: bar.host,
    error: bar.lastError,
    state: bar.state
  });
  if (payload.host) bar.connect(String(payload.host).trim());
  else if (bar.host) bar.connect();
});

events.on('cancel', function (message) {
  delete subscribers[message.uniqueToken];
  if (!subscriberCount()) {
    wantAlive = false;
    bar.disconnect();
    syncKeepAlive();
  }
});

service.register('connect', function (message) {
  var host = String((message.payload || {}).host || '').trim();
  if (!/^[A-Za-z0-9.\-]+$/.test(host)) {
    message.respond({ returnValue: false, errorText: 'That doesn\'t look like an IP address' });
    return;
  }
  bar.connect(host);
  message.respond({ returnValue: true, host: host });
});

service.register('reconnect', function (message) {
  bar.reconnect();
  message.respond({ returnValue: true });
});

service.register('set', function (message) {
  var p = message.payload || {};
  if (!SETTABLE[p.msg] || !p.data || typeof p.data !== 'object') {
    message.respond({ returnValue: false, errorText: 'Unknown setting' });
    return;
  }
  var ok = bar.set(p.msg, p.data);
  message.respond(ok ? { returnValue: true } : { returnValue: false, errorText: 'Soundbar not connected' });
});

service.register('testTone', function (message) {
  var ok = bar.testTone();
  message.respond(ok ? { returnValue: true } : { returnValue: false, errorText: 'Soundbar not connected' });
});

service.register('refresh', function (message) {
  bar.refresh();
  message.respond({ returnValue: true });
});

service.register('scan', function (message) {
  if (scanning) {
    message.respond({ returnValue: false, errorText: 'Already searching' });
    return;
  }
  scanning = true;
  syncKeepAlive();
  sb.scan(function (err, found, ranges) {
    scanning = false;
    syncKeepAlive();
    if (err) message.respond({ returnValue: false, errorText: err.message });
    else message.respond({ returnValue: true, found: found, ranges: ranges });
  });
});
