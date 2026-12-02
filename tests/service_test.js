const path = require('path');
const assert = require('assert');
const mock = require('./mock_soundbar.js').start(9741, '127.0.0.1', run);
const wait = ms => new Promise(r => setTimeout(r, ms));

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

  // soundbar drops the connection -> service reconnects by itself
  const before = events.length;
  mock.dropAll();
  await wait(3800);
  const after = events.slice(before).filter(e => e.type === 'status').map(e => e.status);
  console.log('after drop:', after.join(' -> '));
  assert.equal(after[after.length - 1], 'connected');

  // wrong address -> sensible error
  let errEv = [];
  svc.call('connect', { host: '127.0.0.2' }, () => {});
  await wait(1500);
  const last = events[events.length - 1];
  console.log('wrong host status:', last.status, '|', last.error);

  svc.call('connect', { host: 'bad host!' }, p => r = p);
  assert.equal(r.returnValue, false);

  // closing the app -> disconnect + release keep-alive
  sub.cancel();
  await wait(100);
  assert.equal(svc.alive, 0, 'keep-alive released');
  console.log('cancel ok, keep-alive released');

  // scan finishes in reasonable time
  const t0 = Date.now();
  await new Promise(res => svc.call('scan', {}, p => { r = p; res(); }));
  console.log('scan:', JSON.stringify(r), 'in', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  assert.equal(svc.alive, 0);
  console.log('ALL SERVICE TESTS PASSED');
  process.exit(0);
}
