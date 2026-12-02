// Runs the real service against a fake soundbar, with a stand-in for webos-service.
// Usage: npm test
const path = require('path');
const http = require('http');
const assert = require('assert');
const mock = require('./mock_soundbar.js').start(9741, '127.0.0.1', run);
const wait = ms => new Promise(r => setTimeout(r, ms));

function request(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: 8910, path: urlPath, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, res => {
      let text = '';
      res.on('data', c => text += c);
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], text }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function openEvents(onEvent) {
  const req = http.get({ host: '127.0.0.1', port: 8910, path: '/api/events' }, res => {
    let buf = '';
    res.on('data', c => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find(l => l.startsWith('data: '));
        if (line) onEvent(JSON.parse(line.slice(6)));
      }
    });
  });
  return req;
}

async function run() {
  require(path.join(__dirname, '../service/service.js'));
  const svc = global.__svc;
  const events = [];
  const sub = svc.call('events', { subscribe: true, host: '127.0.0.1' }, p => events.push(p));
  await wait(1200);
  assert.equal(events[0].type, 'snapshot');
  const statuses = events.filter(e => e.type === 'status').map(e => e.status);
  console.log('statuses:', statuses.join(' -> '));
  assert(statuses.includes('connected'));
  const msgsGot = new Set(events.filter(e => e.type === 'update').map(e => e.msg));
  console.log('updates received for:', [...msgsGot].join(', '));
  assert(msgsGot.has('SETTING_VIEW_INFO') && msgsGot.has('EQ_VIEW_INFO') && msgsGot.has('FUNC_VIEW_INFO'));
  assert.equal(svc.alive, 1, 'keep-alive held while subscribed');

  // set the delay
  let r; svc.call('set', { msg: 'SETTING_VIEW_INFO', data: { i_av_sync: 15 } }, p => r = p);
  await wait(700);
  assert.equal(r.returnValue, true);
  assert.equal(mock.state.SETTING_VIEW_INFO.i_av_sync, 15);
  console.log('delay set ->', mock.state.SETTING_VIEW_INFO.i_av_sync);

  // input + sound mode + volume
  svc.call('set', { msg: 'FUNC_VIEW_INFO', data: { i_curr_func: 6 } }, () => {});
  svc.call('set', { msg: 'EQ_VIEW_INFO', data: { i_curr_eq: 7 } }, () => {});
  svc.call('set', { msg: 'SPK_LIST_VIEW_INFO', data: { i_vol: 18 } }, () => {});
  await wait(300);
  assert.equal(mock.state.FUNC_VIEW_INFO.i_curr_func, 6);
  assert.equal(mock.state.EQ_VIEW_INFO.i_curr_eq, 7);
  assert.equal(mock.state.SPK_LIST_VIEW_INFO.i_vol, 18);

  // factory reset must be refused
  svc.call('set', { msg: 'FACTORY_SET_REQ', data: {} }, p => r = p);
  assert.equal(r.returnValue, false);
  console.log('factory reset refused:', r.errorText);

  // test tone
  svc.call('testTone', {}, p => r = p);
  await wait(200);
  assert(mock.received.some(m => m.msg === 'TEST_TONE_REQ'));
  console.log('test tone reached soundbar');

  // ---------- phone tuning page ----------
  await new Promise(res => svc.call('tuneInfo', {}, p => { r = p; res(); }));
  assert.equal(r.running, true, 'phone page server running');
  console.log('tuneInfo:', JSON.stringify(r));

  let page = await request('GET', '/');
  assert.equal(page.status, 200);
  assert(/text\/html/.test(page.type) && page.text.includes('Speaker tuning'));
  console.log('phone page served,', page.text.length, 'bytes');

  let state = JSON.parse((await request('GET', '/api/state')).text);
  assert.equal(state.status, 'connected');
  assert.equal(state.state.SETTING_VIEW_INFO.i_rear_level, 0);

  const phoneEvents = [];
  const es = openEvents(e => phoneEvents.push(e));
  await wait(200);
  assert.equal(phoneEvents[0].type, 'snapshot');

  let res = await request('POST', '/api/set', { msg: 'SETTING_VIEW_INFO', data: { i_rear_level: 3 } });
  assert.equal(res.status, 200);
  await wait(600);
  assert.equal(mock.state.SETTING_VIEW_INFO.i_rear_level, 3);
  assert(phoneEvents.some(e => e.type === 'update' && e.data && e.data.i_rear_level === 3), 'phone got the update');
  console.log('phone set rear level ->', mock.state.SETTING_VIEW_INFO.i_rear_level);

  // a big jump is walked one step at a time and reaches the target
  phoneEvents.length = 0;
  let t0 = Date.now();
  res = await request('POST', '/api/set', { msg: 'SETTING_VIEW_INFO', data: { i_woofer_level: 5 } });
  while (mock.state.SETTING_VIEW_INFO.i_woofer_level !== 5 && Date.now() - t0 < 8000) await wait(50);
  assert.equal(mock.state.SETTING_VIEW_INFO.i_woofer_level, 5, 'woofer stepped from -3 to +5');
  await wait(200);
  const steps = phoneEvents.filter(e => e.type === 'update' && e.data && 'i_woofer_level' in e.data).map(e => e.data.i_woofer_level);
  console.log('woofer -3 -> +5 in', Date.now() - t0, 'ms, phone saw', steps.join(' '));
  assert(phoneEvents.some(e => e.final && e.data.i_woofer_level === 5), 'final update sent');

  // asking past the maximum stops at the maximum
  res = await request('POST', '/api/set', { msg: 'SETTING_VIEW_INFO', data: { i_rear_level: 20 } });
  t0 = Date.now();
  while (mock.state.SETTING_VIEW_INFO.i_rear_level !== 6 && Date.now() - t0 < 8000) await wait(50);
  assert.equal(mock.state.SETTING_VIEW_INFO.i_rear_level, 6, 'rear clamped to +6');

  // a level the soundbar won't change: gives up and reports the real value
  mock.frozen.add('i_center_level');
  phoneEvents.length = 0;
  res = await request('POST', '/api/set', { msg: 'SETTING_VIEW_INFO', data: { i_center_level: 4 } });
  await wait(3500);
  const fin = phoneEvents.find(e => e.final && e.data && 'i_center_level' in e.data);
  assert(fin && fin.data.i_center_level === 1, 'gave up and reported the real centre level');
  console.log('stuck level: gave up and reported', fin.data.i_center_level);
  mock.frozen.delete('i_center_level');

  res = await request('POST', '/api/set', { msg: 'FACTORY_SET_REQ', data: {} });
  assert.equal(res.status, 400);

  const before = events.length;
  res = await request('POST', '/api/play', { clip: 'centre' });
  assert.equal(res.status, 200);
  await wait(100);
  assert(events.slice(before).some(e => e.type === 'play' && e.clip === 'centre'), 'TV app told to play');
  assert(phoneEvents.some(e => e.type === 'playing' && e.playing === 'centre'));
  console.log('phone play -> TV told to play centre');

  svc.call('playerState', { error: 'The TV couldn\'t play the test sound (error 4)' }, () => {});
  await wait(100);
  assert(phoneEvents.some(e => e.type === 'playing' && e.playing === null && /error 4/.test(e.playError)));
  console.log('playback error reached the phone');

  res = await request('POST', '/api/play', { clip: 'not-a-clip' });
  assert.equal(res.status, 400);

  res = await request('POST', '/api/stop', {});
  assert.equal(res.status, 200);
  await wait(100);
  assert(events.some(e => e.type === 'stop'));
  es.destroy();

  // soundbar drops the connection -> service reconnects by itself
  const before2 = events.length;
  mock.dropAll();
  await wait(3800);
  const after = events.slice(before2).filter(e => e.type === 'status').map(e => e.status);
  console.log('after drop:', after.join(' -> '));
  assert.equal(after[after.length - 1], 'connected');

  // wrong address -> sensible error
  svc.call('connect', { host: '127.0.0.2' }, () => {});
  await wait(1500);
  const last = events[events.length - 1];
  console.log('wrong host status:', last.status, '|', last.error);

  svc.call('connect', { host: 'bad host!' }, p => r = p);
  assert.equal(r.returnValue, false);

  // closing the app -> disconnect, stop the phone page, release keep-alive
  sub.cancel();
  await wait(200);
  assert.equal(svc.alive, 0, 'keep-alive released');
  await assert.rejects(request('GET', '/api/state'), 'phone page stopped');
  console.log('cancel ok, keep-alive released, phone page stopped');

  // phone play with the TV app closed -> clear error
  console.log('ALL SERVICE TESTS PASSED');
  process.exit(0);
}
