const assert = require('node:assert/strict');
const { test } = require('node:test');
const create = require('../index');
const metre = 1 / 111195.08;

function setup(t, settings = {}) {
  let receive;
  const values = [], errors = [];
  const app = {
    debug() {}, setPluginStatus() {}, setPluginError(message) { errors.push(message); },
    streambundle: { getBus: () => ({ onValue(fn) { receive = fn; return () => { receive = null; }; } }) },
    handleMessage(_, delta) { values.push(delta.updates[0].values.map(v => v.value)); }
  };
  const plugin = create(app);
  const opts = Object.fromEntries(Object.entries(plugin.schema.properties).map(([k, v]) =>
    [k, v.type === 'object' ? Object.fromEntries(Object.entries(v.properties).map(([key, f]) => [key, f.default])) : v.default]));
  Object.assign(opts, { portDistanceFromBow: { value: 0, unit: 'm' },
    stbdDistanceFromBow: { value: 0, unit: 'm' },
    portDistanceAthwart: { value: 2.5, unit: 'm' },
    stbdDistanceAthwart: { value: 2.5, unit: 'm' }, filterAlpha: 1 }, settings);
  plugin.start(opts);
  t.after(() => plugin.stop());
  const feed = (source, latitude, longitude, timestamp = new Date().toISOString()) =>
    receive({ $source: source, timestamp, value: { latitude, longitude } });
  return { plugin, opts, values, errors, feed, port: opts.portSource, stbd: opts.stbdSource };
}

test('east-west baseline gives north heading, midpoint remains at the dateline', t => {
  const { feed, port, stbd, values } = setup(t);
  feed(port, 0, 180 - metre * 2.5);
  feed(stbd, 0, -180 + metre * 2.5);
  const [position, heading] = values.at(-1);
  assert.ok(Math.abs(Math.abs(position.longitude) - 180) < 1e-6);
  assert.ok(Math.abs(heading) < 1e-6 || Math.abs(heading - 2 * Math.PI) < 1e-6);
});

test('stale antenna fixes invalidate previous output and recover with fresh pairs', t => {
  const { feed, port, stbd, values, errors } = setup(t);
  feed(port, 0, 0);
  feed(stbd, 0, 5 * metre);
  assert.equal(typeof values.at(-1)[1], 'number');
  feed(port, 0, 0, new Date(Date.now() - 60_000).toISOString());
  assert.deepEqual(values.at(-1), [null, null]);
  assert.match(errors.at(-1), /expired/);
  feed(port, 0, 0);
  assert.equal(typeof values.at(-1)[1], 'number');
});
test('rejects skew, invalid coordinates, zero separation and unrealistic separation', t => {
  const { feed, port, stbd, values, errors } = setup(t);
  feed(port, 0, 0);
  feed(stbd, 0, 5 * metre, new Date(Date.now() - 2000).toISOString());
  assert.match(errors.at(-1), /time aligned/);
  feed(stbd, 0, 50 * metre);
  assert.match(errors.at(-1), /separation/);
  feed(stbd, 0, 0);
  assert.match(errors.at(-1), /separation/);
  feed(stbd, 91, 0);
  assert.match(errors.at(-1), /valid fixes/);
  assert.equal(values.length, 0);
});

test('expires without another incoming GPS update', async t => {
  const { feed, port, stbd, values } = setup(t, { maxFixAgeSeconds: 0.05 });
  feed(port, 0, 0);
  feed(stbd, 0, 5 * metre);
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.deepEqual(values.at(-1), [null, null]);
});
