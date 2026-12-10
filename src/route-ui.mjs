export function stopsMatch(a, b) {
  if (!a || !b) return false;
  return Math.abs(a.latitude - b.latitude) < 0.000001 && Math.abs(a.longitude - b.longitude) < 0.000001;
}

export function routePrimaryLabel({ busy, running, paused, completed, hasPlan, stopCount, speedMph = 45 }) {
  if (busy) return 'Working…';
  if (running) return 'Pause route';
  if (paused) return `Resume route · ${speedMph} mph`;
  if (completed) return 'Route completed';
  if (!hasPlan && stopCount >= 2) return 'Plan road route';
  if (hasPlan) return `Start route · ${speedMph} mph`;
  return 'Plan road route';
}

export function routePrimaryDisabled({
  busy, active, running, paused, device, otherSession, hasPlan, stopCount, deviceReady,
}) {
  if (busy) return true;
  if (active) {
    return !running && (!paused || !device || otherSession || !['ready', 'setup-required'].includes(device?.state));
  }
  if (!hasPlan) return stopCount < 2 || Boolean(otherSession);
  return device?.state !== 'ready' || Boolean(otherSession);
}

export function routePrimaryMode({ active, running, paused, completed, hasPlan, stopCount }) {
  if (running) return 'pause';
  if (paused) return 'resume';
  if (completed) return 'completed';
  if (!hasPlan && stopCount >= 2) return 'plan';
  if (hasPlan) return 'start';
  return 'plan';
}

// Time left on a route. A running or paused route reports its own remaining time;
// before it starts, work it out from the distance and the speed picked in the menu.
export function routeEstimateSeconds({ distanceMeters, speedMph, remainingSeconds }) {
  if (Number.isFinite(remainingSeconds)) return remainingSeconds;
  return distanceMeters / (speedMph * 1609.344 / 3600);
}

export const MAX_STOP_WAIT_MINUTES = 24 * 60;

// The per-stop "wait" box takes minutes, optionally with seconds as m:ss
// (for example 10 or 1:30). Empty or invalid text means no wait.
export function parseWaitInput(value) {
  const text = String(value ?? '').trim();
  if (!text) return 0;
  const clock = /^(\d+):([0-5]?\d)$/.exec(text);
  if (clock) return Math.min(Number(clock[1]) * 60 + Number(clock[2]), MAX_STOP_WAIT_MINUTES * 60);
  const minutes = Number(text);
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.round(Math.min(minutes, MAX_STOP_WAIT_MINUTES) * 60);
}

export function formatWaitInput(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  if (total % 60 === 0) return String(total / 60);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
