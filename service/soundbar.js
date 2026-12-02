/*
 * Talks to an LG Wi-Fi soundbar (SN11RG and friends) on TCP port 9741.
 * Same protocol as Google's python-temescal library (used by Home Assistant):
 *   0x10 | 4-byte big-endian length | AES-256-CBC encrypted JSON
 * Plain Node, no webOS bits, so it can be tested on any computer.
 */
'use strict';

var net = require('net');
var crypto = require('crypto');
var os = require('os');
var util = require('util');
var EventEmitter = require('events').EventEmitter;

var PORT = 9741;
var KEY = Buffer.from('T^&*J%^7tr~4^%^&I(o%^!jIJ__+a0 k', 'latin1');
var IV = Buffer.from("'%^Ur7gy$~t+f)%@", 'latin1');

// Things we ask the soundbar for when we connect, and every 30 seconds after.
var GETS = ['PRODUCT_INFO', 'SPK_LIST_VIEW_INFO', 'SETTING_VIEW_INFO', 'EQ_VIEW_INFO', 'FUNC_VIEW_INFO', 'PLAY_INFO'];

// ---------- packet encoding ----------

function encode(obj) {
  var plain = Buffer.from(JSON.stringify(obj), 'utf8');
  var pad = 16 - (plain.length % 16);
  var padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  var cipher = crypto.createCipheriv('aes-256-cbc', KEY, IV);
  cipher.setAutoPadding(false);
  var body = Buffer.concat([cipher.update(padded), cipher.final()]);
  var head = Buffer.alloc(5);
  head[0] = 0x10;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

function decrypt(body) {
  var decipher = crypto.createDecipheriv('aes-256-cbc', KEY, IV);
  decipher.setAutoPadding(false);
  var out = Buffer.concat([decipher.update(body), decipher.final()]);
  var pad = out[out.length - 1];
  if (pad > 0 && pad <= 16) out = out.slice(0, out.length - pad);
  return out.toString('utf8');
}

// Splits the TCP stream back into whole packets.
function Parser(onMessage) {
  this.buf = Buffer.alloc(0);
  this.onMessage = onMessage;
}

Parser.prototype.push = function (chunk) {
  this.buf = Buffer.concat([this.buf, chunk]);
  while (this.buf.length > 0) {
    if (this.buf[0] !== 0x10) {
      var start = this.buf.indexOf(0x10);
      if (start === -1) { this.buf = Buffer.alloc(0); return; }
      this.buf = this.buf.slice(start);
    }
    if (this.buf.length < 5) return;
    var len = this.buf.readUInt32BE(1);
    if (len === 0 || len % 16 !== 0 || len > 1048576) { this.buf = this.buf.slice(1); continue; }
    if (this.buf.length < 5 + len) return;
    var body = this.buf.slice(5, 5 + len);
    this.buf = this.buf.slice(5 + len);
    var msg;
    try { msg = JSON.parse(decrypt(body)); } catch (e) { continue; }
    this.onMessage(msg);
  }
};

// ---------- the soundbar connection ----------

function Soundbar() {
  EventEmitter.call(this);
  this.host = null;
  this.status = 'idle';        // idle | connecting | connected | reconnecting
  this.lastError = null;
  this.state = {};             // msg name -> latest data the soundbar reported
  this.socket = null;
  this.wanted = false;         // true while someone wants us connected
  this.retryTimer = null;
  this.pollTimer = null;
  this.targets = {};           // "MSG.key" -> level we're stepping towards
  this.stepping = {};          // "MSG.key" -> true while a step is in flight
}
util.inherits(Soundbar, EventEmitter);

Soundbar.prototype._setStatus = function (status, error) {
  this.status = status;
  if (error !== undefined) this.lastError = error;
  this.emit('status', status, this.lastError);
};

Soundbar.prototype.connect = function (host) {
  if (host && host !== this.host) {
    this._teardown();
    this.host = host;
    this.state = {};
    this.lastError = null;
  }
  this.wanted = true;
  if (!this.host) { this._setStatus('idle', 'No soundbar address set yet'); return; }
  if (this.socket) return;
  this._open();
};

Soundbar.prototype.reconnect = function () {
  this._teardown();
  this.connect();
};

Soundbar.prototype.disconnect = function () {
  this.wanted = false;
  this._teardown();
  this._setStatus('idle');
};

Soundbar.prototype._teardown = function () {
  clearTimeout(this.retryTimer);
  clearInterval(this.pollTimer);
  this.targets = {};
  this.stepping = {};
  if (this.socket) {
    var s = this.socket;
    this.socket = null;
    s.destroy();
  }
};

Soundbar.prototype._open = function () {
  var self = this;
  clearTimeout(this.retryTimer);
  this._setStatus('connecting');
  var sock = net.createConnection({ host: this.host, port: PORT });
  this.socket = sock;
  sock.setTimeout(8000);
  var parser = new Parser(function (m) { self._onMessage(m); });

  sock.on('connect', function () {
    if (self.socket !== sock) return;
    sock.setTimeout(0);
    sock.setKeepAlive(true, 10000);
    self._setStatus('connected', null);
    self.refresh();
    clearInterval(self.pollTimer);
    self.pollTimer = setInterval(function () { self.refresh(); }, 30000);
  });
  sock.on('data', function (d) { parser.push(d); });
  sock.on('timeout', function () {
    self.lastError = 'No answer from ' + self.host + ' (is the soundbar on and on Wi-Fi?)';
    sock.destroy();
  });
  sock.on('error', function (e) {
    self.lastError = friendlyError(e, self.host);
  });
  sock.on('close', function () {
    if (self.socket !== sock) return;
    self.socket = null;
    clearInterval(self.pollTimer);
    if (self.wanted) {
      self._setStatus('reconnecting', self.lastError);
      self.retryTimer = setTimeout(function () { if (!self.socket && self.wanted) self._open(); }, 3000);
    } else {
      self._setStatus('idle');
    }
  });
};

function friendlyError(e, host) {
  if (e.code === 'ECONNREFUSED') return host + ' refused the connection - is that the soundbar\'s address?';
  if (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') return 'Can\'t reach ' + host + ' - is the TV on the same network?';
  return e.message;
}

Soundbar.prototype._onMessage = function (m) {
  if (!m || typeof m.msg !== 'string') return;
  if (m.data && typeof m.data === 'object') this._merge(m.msg, m.data);
};

Soundbar.prototype._merge = function (msg, data) {
  var cur = this.state[msg] || (this.state[msg] = {});
  Object.keys(data).forEach(function (k) { cur[k] = data[k]; });
  this.emit('update', msg, data);
};

Soundbar.prototype.send = function (packet) {
  if (!this.socket || this.status !== 'connected') return false;
  this.socket.write(encode(packet));
  return true;
};

Soundbar.prototype.refresh = function () {
  var self = this;
  GETS.forEach(function (m, i) {
    setTimeout(function () { self.send({ cmd: 'get', msg: m }); }, i * 80);
  });
};

// Change a setting, then ask the soundbar what it actually stored.
// Speaker levels (any *_level number) are walked one step at a time,
// because the soundbar only moves a level by one step per command.
Soundbar.prototype.set = function (msg, data) {
  var self = this;
  if (!this.socket || this.status !== 'connected') return false;
  var direct = {};
  var hasDirect = false;
  Object.keys(data).forEach(function (k) {
    if (/_level$/.test(k) && typeof data[k] === 'number') self._stepTo(msg, k, Math.round(data[k]));
    else { direct[k] = data[k]; hasDirect = true; }
  });
  if (hasDirect) {
    this.send({ cmd: 'set', msg: msg, data: direct });
    this._merge(msg, direct);
    setTimeout(function () { self.send({ cmd: 'get', msg: msg }); }, 400);
  }
  return true;
};

Soundbar.prototype._stepTo = function (msg, key, target) {
  var st = this.state[msg] || {};
  var base = key.replace(/^i_/, '').replace(/_level$/, '');
  var lo = st['i_' + base + '_min'], hi = st['i_' + base + '_max'];
  if (typeof lo === 'number') target = Math.max(lo, target);
  if (typeof hi === 'number') target = Math.min(hi, target);
  var id = msg + '.' + key;
  this.targets[id] = { msg: msg, key: key, target: target };
  if (!this.stepping[id]) this._step(id, 0);
};

Soundbar.prototype._step = function (id, stalls) {
  var self = this;
  var t = this.targets[id];
  if (!t || this.status !== 'connected') { delete this.stepping[id]; return; }
  var cur = (this.state[t.msg] || {})[t.key];
  var data = {};

  if (typeof cur !== 'number') {
    // We don't know where it is yet: send the target as-is and re-read.
    delete this.targets[id];
    delete this.stepping[id];
    data[t.key] = t.target;
    this.send({ cmd: 'set', msg: t.msg, data: data });
    setTimeout(function () { self.send({ cmd: 'get', msg: t.msg }); }, 400);
    return;
  }

  if (cur === t.target) {
    delete this.targets[id];
    delete this.stepping[id];
    this.emit('levelDone', t.msg, t.key, cur, true);
    return;
  }

  this.stepping[id] = true;
  data[t.key] = cur + (t.target > cur ? 1 : -1);
  this.send({ cmd: 'set', msg: t.msg, data: data });

  var waited = 0;
  (function check() {
    if (!self.targets[id] || self.status !== 'connected') { delete self.stepping[id]; return; }
    var now = (self.state[t.msg] || {})[t.key];
    if (now !== cur) return self._step(id, 0);       // it moved: carry on from wherever it is now
    waited += 100;
    if (waited === 300) self.send({ cmd: 'get', msg: t.msg });
    if (waited >= 900) {
      if (stalls >= 2) {                              // three tries with no change: give up
        delete self.targets[id];
        delete self.stepping[id];
        self.emit('levelDone', t.msg, t.key, now, false);
        return;
      }
      return self._step(id, stalls + 1);
    }
    setTimeout(check, 100);
  })();
};

Soundbar.prototype.testTone = function () {
  return this.send({ cmd: 'set', msg: 'TEST_TONE_REQ' });
};

// ---------- finding the soundbar on the network ----------

function localSubnets() {
  var out = [];
  var ifs = os.networkInterfaces();
  Object.keys(ifs).forEach(function (name) {
    (ifs[name] || []).forEach(function (a) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) {
        var p = a.address.split('.');
        out.push({ prefix: p[0] + '.' + p[1] + '.' + p[2] + '.', self: a.address });
      }
    });
  });
  return out;
}

// Connects to host:9741 and asks for its name. Calls back with
// null (nothing there) or { host, name }.
function probe(host, cb) {
  var done = false;
  var sock = net.createConnection({ host: host, port: PORT });
  var name = null;
  var timer = setTimeout(function () { finish(); }, 700);
  function finish() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    sock.destroy();
    cb(sock._sbOpen ? { host: host, name: name } : null);
  }
  var parser = new Parser(function (m) {
    var d = (m && m.data) || {};
    name = d.s_user_name || d.s_model_name || name;
    if (name) finish();
  });
  sock.on('connect', function () {
    sock._sbOpen = true;
    clearTimeout(timer);
    timer = setTimeout(finish, 1500);
    sock.write(encode({ cmd: 'get', msg: 'SPK_LIST_VIEW_INFO' }));
  });
  sock.on('data', function (d) { parser.push(d); });
  sock.on('error', finish);
  sock.on('close', finish);
}

function scan(cb) {
  var subnets = localSubnets();
  if (!subnets.length) return cb(new Error('The TV has no network address'), [], []);
  var hosts = [];
  subnets.forEach(function (sn) {
    for (var i = 1; i < 255; i++) {
      var h = sn.prefix + i;
      if (h !== sn.self) hosts.push(h);
    }
  });
  var found = [];
  var next = 0;
  var active = 0;
  var finished = false;
  function pump() {
    if (finished) return;
    if (next >= hosts.length && active === 0) {
      finished = true;
      found.sort(function (a, b) { return a.host.localeCompare(b.host, undefined, { numeric: true }); });
      return cb(null, found, subnets.map(function (s) { return s.prefix + '0/24'; }));
    }
    while (active < 48 && next < hosts.length) {
      active++;
      probe(hosts[next++], function (hit) {
        active--;
        if (hit) found.push(hit);
        pump();
      });
    }
  }
  pump();
}

module.exports = {
  Soundbar: Soundbar,
  scan: scan,
  encode: encode,
  decrypt: decrypt,
  Parser: Parser,
  PORT: PORT
};
