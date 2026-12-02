/*
 * Small web server on the TV for tuning speaker levels from a phone.
 *
 *   GET  /              the phone page (phone/index.html)
 *   GET  /api/state     everything known right now
 *   GET  /api/events    live updates (server-sent events)
 *   POST /api/set       {msg, data}  change a soundbar setting
 *   POST /api/play      {clip}       ask the TV app to play a test clip
 *   POST /api/stop                   stop the test clip
 *   POST /api/testtone               the soundbar's own test tone
 *   POST /api/refresh                ask the soundbar for everything again
 *
 * Plain Node, no webOS bits, so it can be tested on any computer.
 */
'use strict';

var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');

var PORT = 8910;
var CLIPS = ['front-left', 'centre', 'front-right', 'surround-left', 'surround-right', 'subwoofer'];
var PAGE = path.join(__dirname, 'phone', 'index.html');

function tvAddress() {
  var ifs = os.networkInterfaces();
  var names = Object.keys(ifs).sort(function (a, b) {
    function rank(n) { return /^wlan/.test(n) ? 0 : /^eth/.test(n) ? 1 : 2; }
    return rank(a) - rank(b);
  });
  for (var i = 0; i < names.length; i++) {
    var list = ifs[names[i]] || [];
    for (var j = 0; j < list.length; j++) {
      var a = list[j];
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) return a.address;
    }
  }
  return null;
}

/*
 * opts.bar       the Soundbar connection
 * opts.canSet    function (msg) -> true if the app may change that message
 * opts.play      function (clip) -> error text or null
 * opts.stop      function ()
 * opts.playing   function () -> {clip, error}
 */
function Tuner(opts) {
  this.opts = opts;
  this.bar = opts.bar;
  this.server = null;
  this.error = null;
  this.clients = [];
  this.heartbeat = null;
}

Tuner.prototype.start = function (cb) {
  var self = this;
  var done = function (err) { if (cb) { var c = cb; cb = null; c(err || null); } };
  if (this.server) return done();
  var server = http.createServer(function (req, res) { self._handle(req, res); });
  server.on('error', function (e) {
    self.error = e.code === 'EADDRINUSE' ? 'Port ' + PORT + ' is already in use on the TV' : e.message;
    self.server = null;
    done(e);
  });
  server.listen(PORT, '0.0.0.0', function () {
    self.server = server;
    self.error = null;
    clearInterval(self.heartbeat);
    self.heartbeat = setInterval(function () { self._write(': ping\n\n'); }, 15000);
    done();
  });
};

Tuner.prototype.stop = function () {
  clearInterval(this.heartbeat);
  this.clients.forEach(function (res) { try { res.end(); } catch (e) { /* ignore */ } });
  this.clients = [];
  if (this.server) {
    this.server.close();
    this.server = null;
  }
};

Tuner.prototype.url = function () {
  var ip = tvAddress();
  return ip ? 'http://' + ip + ':' + PORT + '/' : null;
};

Tuner.prototype.info = function () {
  return { running: !!this.server, url: this.server ? this.url() : null, error: this.error, phones: this.clients.length };
};

Tuner.prototype.snapshot = function () {
  var p = this.opts.playing();
  return {
    type: 'snapshot',
    status: this.bar.status,
    host: this.bar.host,
    error: this.bar.lastError,
    state: this.bar.state,
    playing: p.clip,
    playError: p.error
  };
};

// Send an event to every open phone page.
Tuner.prototype.push = function (event) {
  this._write('data: ' + JSON.stringify(event) + '\n\n');
};

Tuner.prototype._write = function (text) {
  this.clients = this.clients.filter(function (res) {
    try { res.write(text); return true; } catch (e) { return false; }
  });
};

function sendJson(res, code, obj) {
  var body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req, cb) {
  var chunks = [];
  var size = 0;
  req.on('data', function (c) {
    size += c.length;
    if (size > 16384) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', function () {
    var text = Buffer.concat(chunks).toString('utf8');
    if (!text) return cb(null, {});
    try { cb(null, JSON.parse(text)); } catch (e) { cb(new Error('Bad JSON')); }
  });
  req.on('error', function (e) { cb(e); });
}

Tuner.prototype._handle = function (req, res) {
  var self = this;
  var url = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    fs.readFile(PAGE, function (err, html) {
      if (err) { res.writeHead(500); res.end('Phone page missing'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    return;
  }

  if (req.method === 'GET' && url === '/api/state') return sendJson(res, 200, this.snapshot());

  if (req.method === 'GET' && url === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 2000\n\n');
    res.write('data: ' + JSON.stringify(this.snapshot()) + '\n\n');
    this.clients.push(res);
    req.on('close', function () {
      self.clients = self.clients.filter(function (r) { return r !== res; });
    });
    return;
  }

  if (req.method !== 'POST') return sendJson(res, 404, { ok: false, error: 'Not found' });

  readJson(req, function (err, body) {
    if (err) return sendJson(res, 400, { ok: false, error: err.message });

    if (url === '/api/set') {
      if (!body || !self.opts.canSet(body.msg) || !body.data || typeof body.data !== 'object') {
        return sendJson(res, 400, { ok: false, error: 'Unknown setting' });
      }
      var ok = self.bar.set(body.msg, body.data);
      return sendJson(res, ok ? 200 : 503, ok ? { ok: true } : { ok: false, error: 'Soundbar not connected' });
    }

    if (url === '/api/play') {
      if (CLIPS.indexOf(body.clip) === -1) return sendJson(res, 400, { ok: false, error: 'Unknown test sound' });
      var problem = self.opts.play(body.clip);
      return sendJson(res, problem ? 503 : 200, problem ? { ok: false, error: problem } : { ok: true });
    }

    if (url === '/api/stop') {
      self.opts.stop();
      return sendJson(res, 200, { ok: true });
    }

    if (url === '/api/testtone') {
      var sent = self.bar.testTone();
      return sendJson(res, sent ? 200 : 503, sent ? { ok: true } : { ok: false, error: 'Soundbar not connected' });
    }

    if (url === '/api/refresh') {
      self.bar.refresh();
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });
};

module.exports = { Tuner: Tuner, CLIPS: CLIPS, PORT: PORT, tvAddress: tvAddress };
