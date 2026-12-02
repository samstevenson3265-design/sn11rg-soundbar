// Fake SN11RG: answers gets, applies sets, logs what it receives.
const net = require('net');
const sb = require('../service/soundbar.js');
const state = {
  PRODUCT_INFO: { i_network_type: 0, i_model_no: 9, i_model_type: 0, s_model_name: 'SN11RG' },
  SPK_LIST_VIEW_INFO: { i_vol: 12, i_vol_min: 0, i_vol_max: 40, b_mute: false, i_curr_func: 20, s_user_name: 'LG SN11RG(D3)' },
  SETTING_VIEW_INFO: { b_drc: false, b_auto_display: false, b_auto_vol: false, b_night_mode: false, b_bt_standby: false,
    b_tv_remote: false, b_rear: true, b_auto_power: true, b_conn_bt_limit: false, b_neuralx: false,
    i_rear_min: -6, i_rear_max: 6, i_rear_level: 0, i_center_min: -6, i_center_max: 6, i_center_level: 1,
    i_top_min: -6, i_top_max: 6, i_top_level: -2, i_woofer_min: -15, i_woofer_max: 6, i_woofer_level: -3,
    i_av_sync: 0, i_sleep_time: 0, i_curr_eq: 19, s_user_name: 'LG SN11RG(D3)' },
  EQ_VIEW_INFO: { i_curr_eq: 19, i_bass: 0, i_treble: 0, ai_eq_list: [0, 19, 7, 20, 21, 22, 6, 14, 2, 15, 18, 5] },
  FUNC_VIEW_INFO: { ai_func_list: [20, 6, 4, 1, 0, 18], i_curr_func: 20, s_bt_name: 'LG SN11RG(D3)' },
  PLAY_INFO: { i_stream_type: 0, b_isplaying: false }
};
const received = [];
const frozen = new Set();   // keys the fake soundbar refuses to change
const sockets = new Set();
function start(port, host, cb) {
  const server = net.createServer(sock => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    const p = new sb.Parser(m => {
      received.push(m);
      if (m.cmd === 'get' && state[m.msg]) sock.write(sb.encode({ msg: m.msg, cmd: 'notibyget', data: state[m.msg], result: 'ok' }));
      if (m.cmd === 'set' && m.data) {
        const target = state[m.msg] || (state[m.msg] = {});
        const applied = {};
        Object.keys(m.data).forEach(k => {
          let v = m.data[k];
          if (frozen.has(k)) v = target[k];
          // Like the real SN11RG: a speaker level only moves one step per command.
          else if (/_level$/.test(k) && typeof target[k] === 'number' && typeof v === 'number') v = target[k] + Math.sign(v - target[k]);
          target[k] = v;
          applied[k] = v;
        });
        sock.write(sb.encode({ msg: m.msg, cmd: 'notibyset', data: applied, result: 'ok' }));
      }
    });
    sock.on('data', d => p.push(d));
  });
  server.listen(port, host, cb);
  return { server, state, received, frozen, dropAll: () => sockets.forEach(s => s.destroy()) };
}
module.exports = { start };
