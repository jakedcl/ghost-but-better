import { randomUUID } from 'node:crypto';
import { place } from './validation.mjs';

export const DEFAULT_ROUTE_SPEED_MPH = 45;
export const MIN_ROUTE_SPEED_MPH = 3;
export const MAX_ROUTE_SPEED_MPH = 80;
export const mphToMps = mph => mph * 1609.344 / 3600;
export const ROUTE_SPEED_MPS = mphToMps(DEFAULT_ROUTE_SPEED_MPH);
const radians = degrees => degrees * Math.PI / 180;
const longitudeDelta = (from, to) => ((to - from + 540) % 360) - 180;

export function distanceBetween(a, b) {
  const dLat = radians(b[1] - a[1]), dLon = radians(longitudeDelta(a[0], b[0]));
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a[1])) * Math.cos(radians(b[1])) * Math.sin(dLon / 2) ** 2;
  return 6371008.8 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

export function measurePath(coordinates) {
  if (!Array.isArray(coordinates) || coordinates.length < 2 || coordinates.length > 100000) throw new Error('The routing service returned an invalid or excessively long path.');
  const cumulative = [0];
  coordinates.forEach((p, i) => {
    if (!Array.isArray(p) || p.length !== 2) throw new Error('Invalid route coordinates.');
    place({ longitude: p[0], latitude: p[1] });
    if (i) cumulative.push(cumulative[i - 1] + distanceBetween(coordinates[i - 1], p));
  });
  if (cumulative.at(-1) < 1) throw new Error('Choose two different locations at least a metre apart.');
  return { coordinates, cumulative, distanceMeters: cumulative.at(-1) };
}

export function pointAlong(path, distance) {
  const target = Math.min(path.distanceMeters, Math.max(0, distance));
  let lo = 1, hi = path.cumulative.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (path.cumulative[mid] < target) lo = mid + 1; else hi = mid;
  }
  const a = path.coordinates[lo - 1], b = path.coordinates[lo];
  const length = path.cumulative[lo] - path.cumulative[lo - 1];
  const fraction = length ? (target - path.cumulative[lo - 1]) / length : 0;
  // Spherical interpolation stays on the segment, including across the dateline.
  const angle = distanceBetween(a, b) / 6371008.8;
  let latitude, longitude;
  if (angle < 1e-10) [longitude, latitude] = a;
  else {
    const x = Math.sin((1 - fraction) * angle) / Math.sin(angle), y = Math.sin(fraction * angle) / Math.sin(angle);
    const aLat = radians(a[1]), aLon = radians(a[0]), bLat = radians(b[1]), bLon = radians(b[0]);
    const vx = x * Math.cos(aLat) * Math.cos(aLon) + y * Math.cos(bLat) * Math.cos(bLon);
    const vy = x * Math.cos(aLat) * Math.sin(aLon) + y * Math.cos(bLat) * Math.sin(bLon);
    const vz = x * Math.sin(aLat) + y * Math.sin(bLat);
    latitude = Math.atan2(vz, Math.hypot(vx, vy)) * 180 / Math.PI;
    longitude = Math.atan2(vy, vx) * 180 / Math.PI;
  }
  if (target === path.distanceMeters) [longitude, latitude] = path.coordinates.at(-1);
  return { latitude, longitude };
}

export class Router {
  constructor({ fetcher = fetch, now = Date.now } = {}) { this.fetcher = fetcher; this.now = now; this.lastRequest = -Infinity; }
  async plan(input) {
    if (!Array.isArray(input) || input.length < 2 || input.length > 12) throw new Error('Add between 2 and 12 route stops.');
    const waypoints = input.map(p => {
      const waitSeconds = normalizeWaitSeconds(p?.waitSeconds);
      return waitSeconds ? { ...place(p), waitSeconds } : place(p);
    });
    if (this.now() - this.lastRequest < 1000) throw new Error('Wait a second before planning another route.');
    this.lastRequest = this.now();
    const coordinates = waypoints.map(p => `${p.longitude},${p.latitude}`).join(';');
    const url = `https://router.project-osrm.org/route/v1/driving/${coordinates}?overview=full&geometries=geojson&steps=false&alternatives=false&radiuses=${waypoints.map(() => 1000).join(';')}`;
    let data;
    try {
      const response = await this.fetcher(url, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'GhostLocation/0.1.5', Accept: 'application/json' } });
      if (!response.ok) throw new Error(`Routing service returned HTTP ${response.status}.`);
      const body = await response.text();
      if (body.length > 8_000_000) throw new Error('Route is too large. Choose a shorter path.');
      data = JSON.parse(body);
    } catch (error) { throw new Error(`Could not plan the road route. Check your internet connection and try again. ${error.message}`); }
    if (data.code !== 'Ok' || data.routes?.[0]?.geometry?.type !== 'LineString') throw new Error('No drivable route found. Move the pins closer to connected roads and try again.');
    const path = measurePath(data.routes[0].geometry.coordinates);
    return { id: randomUUID(), waypoints, coordinates: path.coordinates, distanceMeters: path.distanceMeters, durationSeconds: path.distanceMeters / ROUTE_SPEED_MPS, speedMph: DEFAULT_ROUTE_SPEED_MPH };
  }
}

export const MAX_STOP_WAIT_SECONDS = 24 * 3600;

// Optional "wait here" time on a stop, in whole seconds. Missing means no wait.
export function normalizeWaitSeconds(value) {
  if (value == null || value === '') return 0;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Wait times must be zero or more.');
  if (seconds > MAX_STOP_WAIT_SECONDS) throw new Error('A stop can wait up to 24 hours.');
  return Math.round(seconds);
}

// Distance along the road path where each stop sits. Each stop is matched to the
// closest path point at or after the previous stop, so loops and out-and-back
// roads keep the stops in travel order. The first stop is 0 and the last is the end.
export function locateStops(path, waypoints) {
  const last = waypoints.length - 1;
  let from = 0;
  return waypoints.map((waypoint, index) => {
    let distanceMeters = 0;
    if (index === last) distanceMeters = path.distanceMeters;
    else if (index > 0) {
      distanceMeters = closestDistanceAlong(path, [waypoint.longitude, waypoint.latitude], from);
      from = distanceMeters;
    }
    return { index, distanceMeters, waitSeconds: normalizeWaitSeconds(waypoint.waitSeconds) };
  });
}

function closestDistanceAlong(path, point, minDistance) {
  const scale = Math.cos(radians(point[1]));
  let best = { offset: Infinity, distance: minDistance };
  for (let i = 1; i < path.coordinates.length; i++) {
    const start = path.cumulative[i - 1], end = path.cumulative[i];
    if (end < minDistance) continue;
    const a = path.coordinates[i - 1], b = path.coordinates[i];
    const ax = longitudeDelta(point[0], a[0]) * scale, ay = a[1] - point[1];
    const bx = longitudeDelta(point[0], b[0]) * scale, by = b[1] - point[1];
    const dx = bx - ax, dy = by - ay;
    const lengthSquared = dx * dx + dy * dy;
    let t = lengthSquared ? -(ax * dx + ay * dy) / lengthSquared : 0;
    t = Math.min(1, Math.max(0, t));
    const segment = end - start;
    if (start + t * segment < minDistance && segment > 0) t = Math.min(1, (minDistance - start) / segment);
    const offset = Math.hypot(ax + t * dx, ay + t * dy);
    if (offset < best.offset) best = { offset, distance: start + t * segment };
  }
  return best.distance;
}

// Advance playback by `seconds` of wall time. Travel follows the speed; when the
// phone reaches a stop with a wait, it holds there and the wait counts down.
// Leftover time after arriving at or leaving a stop carries into the next leg or
// wait, so one-second ticks do not drift. Mutates and returns `progress`:
// { traveledMeters, dwell: {index, remainingSeconds} | null, nextStopIndex }.
export function advanceRouteProgress(progress, stops, seconds, speedMps) {
  let time = Math.max(0, seconds);
  const startWait = stop => {
    progress.nextStopIndex = stop.index + 1;
    if (stop.waitSeconds > 0) progress.dwell = { index: stop.index, remainingSeconds: stop.waitSeconds };
  };
  // The start stop can have its own wait before the phone begins moving.
  if (progress.nextStopIndex === 0 && !progress.dwell) startWait(stops[0]);
  for (let guard = 0; guard < stops.length * 2 + 4 && time > 1e-9; guard++) {
    if (progress.dwell) {
      const used = Math.min(time, progress.dwell.remainingSeconds);
      progress.dwell.remainingSeconds -= used; time -= used;
      if (progress.dwell.remainingSeconds > 1e-9) break;
      progress.dwell = null;
      continue;
    }
    const next = stops[progress.nextStopIndex];
    if (!next) break; // Destination reached and its wait (if any) is over.
    const gap = Math.max(0, next.distanceMeters - progress.traveledMeters);
    const travelTime = speedMps > 0 ? gap / speedMps : Infinity;
    if (travelTime > time) {
      progress.traveledMeters += speedMps * time; time = 0;
      break;
    }
    progress.traveledMeters = Math.max(progress.traveledMeters, next.distanceMeters);
    time -= travelTime;
    startWait(next);
  }
  return progress;
}

export function routeFinished(progress, stops) {
  return !progress.dwell && progress.nextStopIndex >= stops.length;
}

// Seconds left: current wait, the road still ahead at the current speed, and
// waits at stops not yet reached.
export function routeRemainingSeconds(progress, stops, speedMps) {
  let seconds = progress.dwell ? progress.dwell.remainingSeconds : 0;
  const ahead = Math.max(0, stops.at(-1).distanceMeters - progress.traveledMeters);
  seconds += speedMps > 0 ? ahead / speedMps : 0;
  for (let i = progress.nextStopIndex; i < stops.length; i++) seconds += stops[i].waitSeconds;
  return seconds;
}

export function formatCountdown(seconds) {
  const total = Math.max(0, Math.ceil(seconds - 1e-6));
  const h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function waitingMessage(dwell) {
  return `Waiting at Stop ${dwell.index + 1}, ${formatCountdown(dwell.remainingSeconds)} left. Your phone holds this stop.`;
}
