import test from 'node:test';
import assert from 'node:assert/strict';
import { Router, measurePath, pointAlong, distanceBetween, ROUTE_SPEED_MPS, mphToMps, MIN_ROUTE_SPEED_MPH, MAX_ROUTE_SPEED_MPH, normalizeWaitSeconds, locateStops, advanceRouteProgress, routeFinished, routeRemainingSeconds, waitingMessage } from '../backend/routing.mjs';
import { Controller } from '../backend/controller.mjs';
import { defaults } from '../backend/store.mjs';

const close = (a, b, epsilon = 0.001) => assert.ok(Math.abs(a - b) < epsilon, `${a} differs from ${b}`);
const path = measurePath([[0, 0], [0.001, 0], [0.001, 0.001]]);
const plan = { id: 'road', coordinates: path.coordinates, distanceMeters: path.distanceMeters, durationSeconds: path.distanceMeters / ROUTE_SPEED_MPS, waypoints: [{latitude: 0, longitude: 0, label: 'Start'}, {latitude: 0.001, longitude: 0.001, label: 'End'}] };

test('45 mph advances 20.1168 metres each second along segments, including corners', () => {
  close(ROUTE_SPEED_MPS, 20.1168, 1e-12);
  const before = pointAlong(path, ROUTE_SPEED_MPS * 5);
  assert.equal(before.latitude, 0);
  close(distanceBetween([0, 0], [before.longitude, before.latitude]), 100.584);
  const after = pointAlong(path, ROUTE_SPEED_MPS * 6);
  close(after.longitude, 0.001, 1e-9);
  close(path.cumulative[1] + distanceBetween([0.001, 0], [after.longitude, after.latitude]), 120.7008);
  assert.deepEqual(pointAlong(path, 10000), {latitude: 0.001, longitude: 0.001});
});
test('duplicate points, start clamp, and dateline crossing do not create jumps', () => {
  const repeated = measurePath([[0, 0], [0, 0], [0.001, 0]]);
  assert.deepEqual(pointAlong(repeated, -100), {latitude: 0, longitude: 0});
  close(pointAlong(repeated, repeated.distanceMeters / 2).longitude, 0.0005, 1e-9);
  const dateline = measurePath([[179.999, 0], [-179.999, 0]]);
  close(Math.abs(pointAlong(dateline, dateline.distanceMeters / 2).longitude), 180, 1e-9);
  assert.throws(() => measurePath([[0, 0], [0, 0]]), /different/);
  for (const coordinates of [[], [[0, 0], [181, 0]], [[0, 0], [0, NaN]], [[0, 0], ['1', 0]]]) assert.throws(() => measurePath(coordinates));
});
test('OSRM requests ordered driving stops and full geometry only on explicit planning', async () => {
  const calls = [];
  const router = new Router({now: () => 1000, fetcher: async (...args) => { calls.push(args); return new Response(JSON.stringify({code: 'Ok', routes: [{geometry: {type: 'LineString', coordinates: path.coordinates}}]})); }});
  const result = await router.plan(plan.waypoints);
  const url = new URL(calls[0][0]);
  assert.match(url.pathname, /driving\/0,0;0.001,0.001/);
  assert.equal(url.searchParams.get('overview'), 'full');
  assert.equal(url.searchParams.get('geometries'), 'geojson');
  assert.equal(result.distanceMeters, path.distanceMeters);
  close(result.durationSeconds, path.distanceMeters / ROUTE_SPEED_MPS);
  await assert.rejects(router.plan(plan.waypoints), /Wait a second/);
  assert.equal(calls.length, 1);
});
test('no-route, HTTP, malformed response and invalid stops fail without a straight-line fallback', async () => {
  for (const response of [new Response('', {status: 503}), new Response('{'), new Response(JSON.stringify({code: 'NoRoute'})), new Response(JSON.stringify({code: 'Ok', routes: [{geometry: {type: 'LineString', coordinates: [[0, 0], [0, 91]]}}]}))]) {
    await assert.rejects(new Router({fetcher: async () => response}).plan(plan.waypoints));
  }
  const router = new Router({fetcher: () => assert.fail('Invalid stops reached the network')});
  for (const stops of [null, [], [plan.waypoints[0]], Array(13).fill(plan.waypoints[0]), [{latitude: 91, longitude: 0}, plan.waypoints[1]]]) await assert.rejects(router.plan(stops));
});

async function fixture(t, platform = 'ios', connection = 'usb') {
  const phone = { id: `${platform}:USB123`, serial: 'USB123', platform, name: 'Test phone', connection, state: 'ready' };
  let timestamp = 0, devices = [phone];
  const calls = [], data = defaults(); data.preferences.connection = connection;
  const store = {load: async () => structuredClone(data), save: async value => { calls.push(['persist']); Object.assign(data, structuredClone(value)); }};
  const adapter = {status: async () => ({available: true}), list: async () => devices,
    set: async (device, point) => { calls.push(['set', device.id, {...point}]); return {}; },
    update: async (device, point) => { calls.push(['update', device.id, {...point}]); return {}; },
    clear: async () => calls.push(['clear']), reset: async () => calls.push(['reset']), dispose: async () => {}};
  const c = new Controller({adapters: {[platform]: adapter}, store, router: {plan: async () => structuredClone(plan)}, clock: () => timestamp, now: () => Date.parse('2026-09-13T12:00:00Z') + timestamp});
  await c.init(); await c.planRoute(plan.waypoints);
  t.after(() => c.dispose({restore: false}));
  const start = () => c.startRoute({deviceId: phone.id, routeId: plan.id});
  return {c, phone, adapter, calls, data, start, advance: ms => { timestamp += ms; }, disconnect: () => {devices = [];}, reconnect: () => {devices = [phone];}, replace: () => {devices = [{...phone, id: `${platform}:SECOND`, serial: 'SECOND'}];}};
}

for (const connection of ['usb', 'wifi']) for (const platform of ['ios', 'android']) test(`${platform} ${connection} route sends one point per second, preserves session, and holds exact endpoint`, async t => {
  const f = await fixture(t, platform, connection); await f.start();
  const id = f.c.state.session.id; f.calls.length = 0;
  for (let second = 1; second <= 12; second++) { f.advance(1000); await f.c.tickRoute(); }
  assert.equal(f.c.state.route.status, 'completed');
  const updates = f.calls.filter(c => c[0] === 'update');
  assert.equal(updates.length, 12);
  assert.ok(updates.every(c => c[1] === f.phone.id && c[2].sessionId === id));
  close(distanceBetween([0, 0], [updates[0][2].longitude, updates[0][2].latitude]), ROUTE_SPEED_MPS);
  assert.equal(f.c.state.session.latitude, 0.001); assert.equal(f.c.state.session.longitude, 0.001);
  assert.equal(f.c.state.busy, false); assert.equal(f.c.state.session.status, 'active');
  assert.equal(f.calls.filter(c => c[0] === 'persist').length, 1, 'Only arrival journals, not every tick');
  await f.c.tickRoute(); assert.equal(f.calls.filter(c => c[0] === 'update').length, 12);
  await f.c.stopLocation(); assert.equal(f.c.state.route, null); assert.equal(f.c.state.session, null);
});
test('backend timer sends updates independently of renderer events', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = await fixture(t); await f.start();
  for (let i = 0; i < 6; i++) { f.advance(1000); t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); }
  assert.equal(f.calls.filter(c => c[0] === 'update').length, 6);
});
test('pause holds location and resume excludes paused time from speed', async t => {
  const f = await fixture(t); await f.start();
  f.advance(1000); await f.c.tickRoute();
  await f.c.pauseRoute(); const point = {...f.c.state.route.point};
  f.advance(60000); await f.c.tickRoute(); assert.deepEqual(f.c.state.route.point, point);
  await f.c.resumeRoute(); f.advance(1000); await f.c.tickRoute();
  close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS * 2);
});
test('disconnect and sleep pause progress; reconnect holds the last point until explicit resume', async t => {
  const f = await fixture(t); await f.start(); f.advance(1000); await f.c.tickRoute();
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Cable removed'});
  f.disconnect(); f.advance(30000); await f.c.scanDevices(); await f.c.tickRoute();
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS);
  f.reconnect(); await f.c.scanDevices();
  assert.equal(f.c.state.session.status, 'active'); assert.equal(f.c.state.route.status, 'paused');
  await f.c.resumeRoute(); f.advance(1000); await f.c.tickRoute(); close(f.c.state.route.traveledMeters, 2 * ROUTE_SPEED_MPS);
  await f.c.suspend(); f.advance(30000); await f.c.resume();
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, 2 * ROUTE_SPEED_MPS);
});
test('failed initial route can resume through manual reconnect, without getting stuck', async t => {
  const f = await fixture(t); const set = f.adapter.set;
  f.adapter.set = async () => {throw new Error('USB lost');};
  await assert.rejects(f.start()); assert.equal(f.c.state.route.status, 'paused');
  f.adapter.set = set; await f.c.resumeRoute(); assert.equal(f.c.state.route.status, 'running');
});
test('slow transport and long scheduling stalls pause instead of queueing or jumping', async t => {
  const f = await fixture(t); await f.start();
  let finish; f.adapter.update = () => new Promise(resolve => {finish = resolve;});
  f.advance(1000); const tick = f.c.tickRoute();
  await f.c.tickRoute(); // No concurrent write.
  f.advance(1500); finish({}); await tick;
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS);
  await f.c.resumeRoute(); f.advance(60000); await f.c.tickRoute();
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS);
});
test('Restore waits for an in-flight update, then clears without a late restart', async t => {
  const f = await fixture(t); await f.start(); let finish;
  f.adapter.update = () => new Promise(resolve => {finish = resolve;});
  f.advance(1000); const tick = f.c.tickRoute(); const stop = f.c.stopLocation();
  assert.ok(!f.calls.some(c => c[0] === 'clear')); finish({});
  await Promise.all([tick, stop]);
  assert.equal(f.c.state.session, null); assert.equal(f.c.state.route, null); assert.equal(f.c.routeTimer, null);
});
test('failed update or late acknowledgement cannot hide transport loss, and a new phone never receives the route', async t => {
  const f = await fixture(t); await f.start();
  f.adapter.update = async () => {await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost USB'}); return {};};
  f.advance(1000); await f.c.tickRoute();
  assert.equal(f.c.state.session.status, 'waiting'); assert.equal(f.c.state.route.status, 'paused');
  f.replace(); await f.c.scanDevices();
  assert.equal(f.c.state.route, null); assert.equal(f.c.state.session, null);
  assert.equal(f.calls.filter(c => c[0] === 'set').length, 1);
});
test('unplanned routes and changed endpoints cannot bypass route planning', async t => {
  const f = await fixture(t);
  await assert.rejects(f.c.startRoute({deviceId: f.phone.id, routeId: 'other'}), /Plan the route/);
  await f.start(); await assert.rejects(f.c.planRoute(plan.waypoints), /restore real location/);
  await assert.rejects(f.start(), /Restore real location/);
});
test('route speed can change mid-playback and updates remaining time and motion', async t => {
  const f = await fixture(t); await f.start();
  f.advance(1000); await f.c.tickRoute();
  close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS);
  const slowMph = 15, slowMps = mphToMps(slowMph);
  await f.c.setRouteSpeed({speedMph: slowMph});
  close(f.c.state.route.speedMph, slowMph);
  close(f.c.state.route.remainingSeconds, (plan.distanceMeters - ROUTE_SPEED_MPS) / slowMps, 0.01);
  f.advance(1000); await f.c.tickRoute();
  close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS + slowMps);
  await assert.rejects(f.c.setRouteSpeed({speedMph: 2}), new RegExp(`${MIN_ROUTE_SPEED_MPH}`));
  await assert.rejects(f.c.setRouteSpeed({speedMph: 120}), new RegExp(`${MAX_ROUTE_SPEED_MPH}`));
});
test('route start accepts a custom playback speed', async t => {
  const customMph = 25, customMps = mphToMps(customMph);
  const f = await fixture(t);
  await f.c.startRoute({deviceId: f.phone.id, routeId: plan.id, speedMph: customMph});
  assert.equal(f.c.state.route.speedMph, customMph);
  assert.equal(f.c.state.route.status, 'running');
  f.advance(1000); await f.c.tickRoute();
  close(f.c.state.route.traveledMeters, customMps);
});

test('stop waits are located along the road in travel order, including loops', () => {
  const loop = measurePath([[0, 0], [0.001, 0], [0.001, 0.001], [0, 0.001], [0, 0]]);
  const stops = locateStops(loop, [
    { latitude: 0, longitude: 0 },
    { latitude: 0, longitude: 0.001, waitSeconds: 90 },
    { latitude: 0, longitude: 0 },
  ]);
  close(stops[0].distanceMeters, 0);
  close(stops[1].distanceMeters, loop.distanceMeters * 0.25, 0.01);
  close(stops[2].distanceMeters, loop.distanceMeters, 0.01);
  assert.equal(stops[1].waitSeconds, 90);
  assert.equal(stops[0].waitSeconds, 0);
  for (const bad of [-1, 'abc', 25 * 3600]) assert.throws(() => normalizeWaitSeconds(bad));
});

test('playback holds at stops with waits, carries leftover time, and waits at the destination', () => {
  const stops = [
    { index: 0, distanceMeters: 0, waitSeconds: 0 },
    { index: 1, distanceMeters: 100, waitSeconds: 5 },
    { index: 2, distanceMeters: 200, waitSeconds: 3 },
  ];
  const progress = { traveledMeters: 0, dwell: null, nextStopIndex: 0 };
  advanceRouteProgress(progress, stops, 0, 20);
  for (let i = 0; i < 5; i++) advanceRouteProgress(progress, stops, 1, 20);
  close(progress.traveledMeters, 100);
  close(progress.dwell.remainingSeconds, 5);
  advanceRouteProgress(progress, stops, 1, 20);
  close(progress.dwell.remainingSeconds, 4);
  assert.equal(waitingMessage(progress.dwell), 'Waiting at Stop 2, 0:04 left. Your phone holds this stop.');
  for (let i = 0; i < 4; i++) advanceRouteProgress(progress, stops, 1, 20);
  assert.equal(progress.dwell, null);
  close(progress.traveledMeters, 100);
  // One tick covers the end of the wait and part of the next leg.
  progress.dwell = { index: 1, remainingSeconds: 0.25 };
  advanceRouteProgress(progress, stops, 1, 20);
  close(progress.traveledMeters, 115);
  for (let i = 0; i < 4; i++) advanceRouteProgress(progress, stops, 1, 20);
  close(progress.traveledMeters, 195);
  advanceRouteProgress(progress, stops, 1, 20);
  close(progress.traveledMeters, 200);
  close(progress.dwell.remainingSeconds, 2.25);
  assert.equal(routeFinished(progress, stops), false);
  close(routeRemainingSeconds(progress, stops, 20), 2.25);
  for (let i = 0; i < 3; i++) advanceRouteProgress(progress, stops, 1, 20);
  assert.equal(routeFinished(progress, stops), true);
});

test('a wait at the start holds the phone before moving', () => {
  const stops = [{ index: 0, distanceMeters: 0, waitSeconds: 2 }, { index: 1, distanceMeters: 100, waitSeconds: 0 }];
  const progress = { traveledMeters: 0, dwell: null, nextStopIndex: 0 };
  advanceRouteProgress(progress, stops, 0, 20);
  assert.equal(progress.dwell.index, 0);
  advanceRouteProgress(progress, stops, 1, 20);
  close(progress.traveledMeters, 0);
  advanceRouteProgress(progress, stops, 1.5, 20);
  close(progress.traveledMeters, 10);
});

const cornerPlan = () => ({ ...structuredClone(plan), waypoints: [plan.waypoints[0], { latitude: 0, longitude: 0.001, label: 'Corner' }, plan.waypoints[1]] });
async function dwellFixture(t, waits) {
  const f = await fixture(t);
  f.c.router = { plan: async () => cornerPlan() };
  await f.c.planRoute(cornerPlan().waypoints);
  await f.c.startRoute({ deviceId: f.phone.id, routeId: plan.id, waitSeconds: waits });
  f.tick = async (seconds = 1) => { for (let i = 0; i < seconds; i++) { f.advance(1000); await f.c.tickRoute(); } };
  return f;
}

test('route waits at an intermediate stop, keeps resending it, and continues afterwards', async t => {
  const f = await dwellFixture(t, [0, 4, 0]);
  f.calls.length = 0;
  await f.tick(6);
  let route = f.c.state.route;
  assert.equal(route.status, 'running');
  assert.equal(route.dwell?.index, 1);
  assert.match(route.message, /^Waiting at Stop 2, 0:0\d left\. Your phone holds this stop\.$/);
  const corner = pointAlong(path, route.stops[1].distanceMeters);
  const held = f.calls.filter(c => c[0] === 'update').slice(-1)[0][2];
  close(held.latitude, corner.latitude, 1e-9); close(held.longitude, corner.longitude, 1e-9);
  const before = f.calls.filter(c => c[0] === 'update').length;
  await f.tick(2);
  assert.equal(f.calls.filter(c => c[0] === 'update').length, before + 2, 'Still sends every second while waiting');
  assert.equal(f.c.state.route.traveledMeters, route.traveledMeters);
  await f.tick(3);
  route = f.c.state.route;
  assert.equal(route.dwell, null);
  assert.ok(route.traveledMeters > route.stops[1].distanceMeters, 'Continues after the wait');
  assert.match(route.message, /^Following the road at 45 mph/);
});

test('pause and resume during a wait keep the remaining wait; Restore ends it', async t => {
  const f = await dwellFixture(t, [0, 10, 0]);
  await f.tick(7);
  assert.equal(f.c.state.route.dwell?.index, 1);
  await f.c.pauseRoute();
  const remaining = f.c.state.route.dwell.remainingSeconds;
  f.advance(30000); await f.c.tickRoute();
  assert.equal(f.c.state.route.status, 'paused');
  close(f.c.state.route.dwell.remainingSeconds, remaining);
  await f.c.resumeRoute();
  assert.match(f.c.state.route.message, /^Waiting at Stop 2/);
  await f.tick(1);
  close(f.c.state.route.dwell.remainingSeconds, remaining - 1);
  await f.c.stopLocation();
  assert.equal(f.c.state.route, null);
});

test('speed changes during a wait apply to the next moving leg; destination wait delays completion', async t => {
  const f = await dwellFixture(t, [0, 0, 3]);
  await f.tick(3);
  await f.c.setRouteSpeed({ speedMph: 15 });
  const slow = mphToMps(15);
  const traveled = f.c.state.route.traveledMeters;
  await f.tick(1);
  close(f.c.state.route.traveledMeters, traveled + slow);
  while (f.c.state.route.status === 'running' && !f.c.state.route.dwell) await f.tick(1);
  assert.equal(f.c.state.route.dwell?.index, 2);
  assert.equal(f.c.state.route.status, 'running');
  await f.tick(4);
  assert.equal(f.c.state.route.status, 'completed');
});

test('routes planned without waits behave as before and invalid waits are rejected', async t => {
  const f = await dwellFixture(t, undefined);
  assert.ok(f.c.state.route.stops.every(stop => stop.waitSeconds === 0));
  await assert.rejects(dwellFixture(t, [0, 5]), /match the planned route stops/);
  await assert.rejects(dwellFixture(t, [0, -5, 0]), /zero or more/);
});
