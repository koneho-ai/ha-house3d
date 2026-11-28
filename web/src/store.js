import { post, call, canCommand } from './bridge.js';
import { hasFixedColour, ledState, linksOf } from './config.js';

const STORAGE_KEY = 'house-control:state:v1';

export const AC_MODES = ['cool', 'heat', 'dry', 'fan', 'auto'];
export const AC_FANS = ['auto', 'low', 'medium', 'high', 'turbo'];
export const AC_SWINGS = ['swing', 'l1', 'l2', 'l3', 'l4', 'l5', 'off'];

// house3d: a floorTriple lamp has three globes, each with its own state and entity.
// Its store entry keeps the per-globe states plus a fixture-level summary (on when
// any globe is on) that tiles, scenes and "all lights" read.
const isMulti = (cfg) => cfg?.type === 'floorTriple';
const globeCaps = (cfg, i) => cfg?.globeCaps?.[i] || cfg?.capabilities || [];
// One command slot per device — a globe of a triple lamp is a slot of its own.
const slotKey = (id, globe) => (globe != null ? `${id}:${globe}` : id);

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function defaultLight(cfg) {
  return { on: false, brightness: 0.8, temp: 3000, color: cfg.color || null };
}

// house3d: plain lamps (not plates, not dumb devices) are what "all lights" and scenes' "*" mean.
const isLamp = (cfg) => !cfg.plate && !cfg.dumb && !cfg.device;
// house3d: "critical" devices (a fridge's or a server's plug…) are never switched in bulk.
const bulk = (cfg) => isLamp(cfg) && !cfg.critical;

function defaultAC(cfg, outdoor) {
  return {
    on: false, target: 24, mode: 'cool', fan: 'auto', swing: 'swing',
    sleep: false, eco: false, roomTemp: Math.min(outdoor - 2, 27),
    // On but not running right now (a real thermostat says so); never sent to a device.
    idle: false,
  };
}

export function createStore(config) {
  const listeners = new Set();
  const lightCfg = new Map(config.lights.map((l) => [l.id, l]));
  const acCfg = new Map(config.acs.map((a) => [a.id, a]));

  const state = { lights: {}, acs: {}, scene: null };
  for (const l of config.lights) {
    state.lights[l.id] = isMulti(l)
      ? { ...defaultLight(l), globes: [defaultLight(l), defaultLight(l), defaultLight(l)] }
      : defaultLight(l);
  }
  for (const a of config.acs) state.acs[a.id] = defaultAC(a, config.outdoorTemp);
  // What each real AC can do, as reported by the native side. A simulated AC can do everything.
  const features = {};

  let restored = false;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && saved.home === config.name) {
      for (const [id, s] of Object.entries(saved.lights || {})) if (state.lights[id]) Object.assign(state.lights[id], s);
      for (const [id, s] of Object.entries(saved.acs || {})) if (state.acs[id]) Object.assign(state.acs[id], s);
      for (const [id, f] of Object.entries(saved.features || {})) if (state.acs[id]) features[id] = f;
      state.scene = saved.scene || null;
      restored = true;
    }
  } catch { /* storage unavailable: start from defaults */ }

  for (const l of config.lights) {
    if (!hasFixedColour(l)) continue;
    if (isMulti(l)) {
      // Only the globes with no entity of their own take the fixed LED colour.
      const links = linksOf(l);
      state.lights[l.id].globes.forEach((g, i) => { if (!links[i]) Object.assign(g, ledState(l)); });
    } else Object.assign(state.lights[l.id], ledState(l));
  }

  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ home: config.name, ...state, features }));
      } catch { /* ignore */ }
    }, 200);
  }

  // A dumb device shows the on/off state of whatever powers it.
  const dumb = config.lights.filter((l) => l.dumb && l.poweredBy);
  function mirror() {
    for (const d of dumb) state.lights[d.id].on = Boolean(state.lights[d.poweredBy]?.on);
  }

  function emit(change) {
    mirror();
    for (const fn of listeners) fn(change);
    if (change.type !== 'tick') {
      persist();
      post('summary', summary());
      // The native shell passes this on to its other views of the same home (the panel
      // and the island each run their own store), which adopt it without re-sending.
      if (!change.adopted) post('state', { lights: state.lights, acs: state.acs, scene: state.scene, source: change.source ?? store.source ?? null });
    }
  }

  // One command per device is in flight at a time. Whatever changes meanwhile is merged
  // into a single follow-up, so dragging a slider costs a couple of requests (or infrared
  // key presses) instead of dozens. A change the device refuses is rolled back.
  const COOL_DOWN = { light: 300, ac: 900 };
  const outbox = new Map();

  // house3d: what this view last asked each device for. Until the device reports it (or has had
  // HOLD ms after its last command to do so), Home Assistant's older values - the previous step of
  // a slider drag, the middle of a fade - must not overwrite it, or the control snaps back. When
  // the hold ends, onSettled asks for the device's real state again: a command a cloud device
  // silently dropped then shows as not done instead of looking done forever.
  const HOLD = { light: 2500, ac: 6000 };
  const intent = new Map(); // id -> { want: { key: value }, timer }
  // Devices report back slightly different numbers than were sent (4200 K -> 4201 K, a colour after
  // HSV rounding): close enough counts as confirmed, so the control does not jump when the hold ends.
  const rgbOfHex = (x) => (typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x) ? [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16)) : null);
  const same = (a, b, key) => {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < (key === 'temp' ? 60 : key === 'target' ? 0.5 : 0.015); // K, °, 0-1
    const ra = rgbOfHex(a), rb = rgbOfHex(b);
    return Boolean(ra && rb && ra.every((v, i) => Math.abs(v - rb[i]) <= 8));
  };
  function hold(key, keys) {
    const g = intent.get(key) || { want: {}, timer: 0 };
    Object.assign(g.want, keys);
    clearTimeout(g.timer); g.timer = 0; // held for as long as a command is in flight
    intent.set(key, g);
  }
  function release(kind, key) {
    const g = intent.get(key);
    if (!g) return;
    clearTimeout(g.timer);
    g.timer = setTimeout(() => { if (intent.get(key) === g) intent.delete(key); store.onSettled?.(key); }, HOLD[kind]);
  }
  /** A remote patch minus the keys a local change still owns. */
  function screen(key, patch) {
    const g = intent.get(key);
    if (!g) return patch;
    const out = {};
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in g.want)) out[k] = v;
      else if (same(v, g.want[k], k)) { delete g.want[k]; out[k] = v; } // confirmed by the device
    }
    return out;
  }

  function transmit(kind, key, patch, id, globe) {
    if (!canCommand()) return Promise.resolve();
    const current = kind === 'light'
      ? (globe != null ? state.lights[id]?.globes?.[globe] : state.lights[id])
      : state.acs[id];
    const sent = call('command', { kind, id, globe, patch, state: { ...current } });
    // Never let a lost reply block the device for good.
    return Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 20000))]);
  }

  function dispatch(kind, key, patch, before, id, globe) {
    const slot = outbox.get(key);
    if (slot) {
      slot.pending = { ...slot.pending, ...patch };
      slot.before = { ...before, ...slot.before }; // the oldest value is the one to return to
      return;
    }
    const entry = { pending: null, before: null };
    outbox.set(key, entry);
    run(kind, key, patch, before, entry, id, globe);
  }

  function run(kind, key, patch, before, entry, id, globe) {
    const started = performance.now();
    transmit(kind, key, patch, id, globe)
      .catch((error) => rollback(kind, key, patch, before, entry, error, id, globe))
      .then(() => setTimeout(() => {
        if (!entry.pending) { outbox.delete(key); release(kind, key); return; }
        const [next, prior] = [entry.pending, entry.before];
        entry.pending = entry.before = null;
        run(kind, key, next, prior, entry, id, globe);
      }, Math.max(0, COOL_DOWN[kind] - (performance.now() - started))));
  }

  function rollback(kind, key, patch, before, entry, error, id, globe) {
    const current = kind === 'light'
      ? (globe != null ? state.lights[id]?.globes?.[globe] : state.lights[id])
      : state.acs[id];
    let any = false;
    for (const k of error.detail?.failed || Object.keys(patch)) {
      if (!(k in patch)) continue;
      // Changed again in the meantime: that follow-up now falls back to the last good value.
      if (entry.pending && k in entry.pending) { entry.before[k] = before[k]; continue; }
      if (current[k] !== patch[k]) continue; // a real device reported something newer
      current[k] = before[k];
      any = true;
    }
    if (any) { if (globe != null) syncFixtureState(id); emit({ type: kind, id, globe, reverted: true }); }
    store.onDeviceError?.(id, error.message);
  }

  function sanitizeLight(id, patch, globe = null) {
    const caps = globe != null ? globeCaps(lightCfg.get(id), globe) : lightCfg.get(id).capabilities;
    const out = {};
    if ('on' in patch) out.on = Boolean(patch.on);
    if ('brightness' in patch && caps.includes('brightness')) out.brightness = clamp(patch.brightness, 0.05, 1);
    if ('temp' in patch && caps.includes('temp')) { out.temp = clamp(patch.temp, 2200, 6500); out.color = null; }
    if ('color' in patch && caps.includes('color')) out.color = patch.color;
    return out;
  }

  /** The fixture-level summary of a triple lamp: on when any globe is on. */
  function syncFixtureState(id) {
    const cur = state.lights[id];
    if (!cur?.globes) return;
    const on = cur.globes.filter((g) => g.on);
    cur.on = on.length > 0;
    if (on.length) {
      cur.brightness = Math.max(...on.map((g) => g.brightness));
      cur.temp = on[0].temp;
      cur.color = on[0].color;
    }
  }

  function writeLight(id, patch, { remote = false, globe = null } = {}) {
    const cur = state.lights[id];
    if (!cur) return false;
    const cfg = lightCfg.get(id);
    // No globe given for a triple lamp: the patch goes to every globe.
    if (globe == null && isMulti(cfg)) {
      let any = false;
      for (let i = 0; i < 3; i++) any = writeLight(id, patch, { remote, globe: i }) || any;
      return any;
    }
    const target = globe != null ? cur.globes?.[globe] : cur;
    if (!target) return false;
    const clean = sanitizeLight(id, patch, globe);
    // Only what actually changed is worth sending to the device.
    const diff = Object.fromEntries(Object.entries(clean).filter(([k, v]) => target[k] !== v));
    // Learned IR power is an estimate. Explicit room/scene commands must reach
    // the blaster even if a handheld remote changed the actual lamp meanwhile.
    if (!remote && cfg.tuya?.sceneSwitch && 'on' in clean) diff.on = clean.on;
    if (!Object.keys(diff).length) return false;
    const before = Object.fromEntries(Object.keys(diff).map((k) => [k, target[k]]));
    Object.assign(target, clean);
    if (globe != null) syncFixtureState(id);
    if (!remote) { const key = slotKey(id, globe); hold(key, diff); dispatch('light', key, diff, before, id, globe); }
    return true;
  }

  function writeAC(id, patch, { remote = false } = {}) {
    const cur = state.acs[id];
    const cfg = acCfg.get(id);
    if (!cur) return false;
    const clean = { ...patch };
    if ('target' in clean) clean.target = clamp(Math.round(clean.target), cfg.min, cfg.max);
    // Switched on here: running until the thermostat says otherwise at the next poll.
    if (!remote && clean.on === true && !cur.on) clean.idle = false;
    const diff = Object.fromEntries(Object.entries(clean).filter(([k, v]) => cur[k] !== v));
    if (!Object.keys(diff).length) return false;
    const before = Object.fromEntries(Object.keys(diff).map((k) => [k, cur[k]]));
    Object.assign(cur, clean);
    const { roomTemp, idle, ...sendable } = diff;
    if (!remote && Object.keys(sendable).length) { hold(id, sendable); dispatch('ac', id, sendable, before, id, null); }
    return true;
  }

  // The devices a scene switches on: named ones, or every one when "*" turns them on.
  function sceneTargets(scene, kind = 'lights') {
    const rules = scene[kind] || {};
    const all = Object.keys(kind === 'lights' ? state.lights : state.acs);
    const star = (id) => (kind === 'lights' ? (bulk(lightCfg.get(id)) ? rules['*']?.on : undefined)
      : acCfg.get(id)?.critical ? undefined : rules['*']?.on);
    return all.filter((id) => (rules[id]?.on ?? star(id)) === true);
  }

  function summary() {
    const lights = Object.entries(state.lights).filter(([id]) => isLamp(lightCfg.get(id))).map(([, l]) => l);
    const acs = Object.entries(state.acs).filter(([, a]) => a.on);
    return {
      lightsOn: lights.filter((l) => l.on).length,
      lightsTotal: lights.length,
      acOn: acs.length,
      acTarget: acs.length ? acs[0][1].target : null,
      acMode: acs.length ? acs[0][1].mode : null,
    };
  }

  const store = {
    state,
    config,
    restored,
    lightCfg,
    acCfg,
    summary,
    /** Set by the UI: called with (device id, message) when a real device refuses a change. */
    onDeviceError: null,
    /** Who is changing things right now when it is not the person at this screen ("ChatGPT"…). */
    source: null,

    /** What the panel may offer for this AC: modes, fan speeds, and the optional extras. */
    acFeatures(id) {
      return features[id] || { modes: AC_MODES, fans: AC_FANS, sleep: true, eco: true, swing: true };
    },

    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    setLight(id, patch, globe = null) {
      const cfg = lightCfg.get(id);
      // A dumb device has no switch of its own: its power source is switched instead.
      if (cfg?.dumb) {
        if (cfg.poweredBy && 'on' in patch) store.setLight(cfg.poweredBy, { on: patch.on });
        return;
      }
      if (writeLight(id, patch, { globe })) { state.scene = null; emit({ type: 'light', id, globe }); }
    },
    toggleLight(id, globe = null) {
      const s = globe != null ? state.lights[id]?.globes?.[globe] : state.lights[id];
      if (!s) return;
      store.setLight(id, { on: !s.on }, globe);
    },

    setAllLights(on) {
      let any = false;
      for (const id of Object.keys(state.lights)) if (bulk(lightCfg.get(id))) any = writeLight(id, { on }) || any;
      if (any) { state.scene = null; emit({ type: 'bulk' }); }
    },

    setAC(id, patch) {
      if (writeAC(id, patch)) emit({ type: 'ac', id });
    },

    /** True while a scene is in force: an on/off scene while any lamp it turns on is lit. */
    sceneActive(sceneId) {
      const scene = config.scenes.find((s) => s.id === sceneId);
      if (!scene?.toggle) return state.scene === sceneId;
      return sceneTargets(scene).some((id) => state.lights[id]?.on);
    },

    applyScene(sceneId) {
      const scene = config.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      // An on/off scene ("Living room") a second time turns its lamps (and ACs) off again.
      if (scene.toggle && store.sceneActive(sceneId)) {
        for (const id of sceneTargets(scene)) writeLight(id, { on: false });
        for (const id of sceneTargets(scene, 'acs')) writeAC(id, { on: false });
        if (state.scene === sceneId) state.scene = null;
        emit({ type: 'bulk' });
        return;
      }
      for (const id of Object.keys(state.lights)) {
        if (lightCfg.get(id).dumb) continue;
        const patch = { ...(bulk(lightCfg.get(id)) ? scene.lights['*'] || {} : {}), ...(scene.lights[id] || {}) };
        // A scene that sets a white temperature should not be overridden by a stale colour.
        if (!('color' in patch) && 'temp' in patch) patch.color = null;
        writeLight(id, patch);
      }
      for (const id of Object.keys(state.acs)) {
        const patch = { ...(acCfg.get(id).critical ? {} : scene.acs['*'] || {}), ...(scene.acs[id] || {}) };
        if (Object.keys(patch).length) writeAC(id, patch);
      }
      state.scene = sceneId;
      emit({ type: 'bulk', scene: sceneId });
    },

    /** Reports the state again, for a view that has only just started. */
    share() { post('state', { lights: state.lights, acs: state.acs, scene: state.scene }); },

    // The state of another view of this home (see emit). Nothing goes to the devices:
    // the view where the change was made has already sent it.
    adopt(other) {
      let any = false;
      for (const [id, s] of Object.entries(other.lights || {})) {
        if (s?.globes) {
          for (let i = 0; i < s.globes.length; i++) {
            if (s.globes[i]) any = writeLight(id, s.globes[i], { remote: true, globe: i }) || any;
          }
        } else any = writeLight(id, s, { remote: true }) || any;
      }
      for (const [id, s] of Object.entries(other.acs || {})) any = writeAC(id, s, { remote: true }) || any;
      const scene = other.scene ?? null;
      if (scene !== state.scene) { state.scene = scene; any = true; }
      if (any) emit({ type: 'bulk', remote: true, adopted: true, source: other.source || null });
    },

    // State reported by real devices (native provider). Never echoed back as a command.
    applyRemote(update) {
      let any = false;
      for (const [id, patch] of Object.entries(update.lights || {})) {
        if (patch?.globes) {
          for (const [gi, gp] of Object.entries(patch.globes)) {
            any = writeLight(id, screen(slotKey(id, +gi), gp), { remote: true, globe: +gi }) || any;
          }
        } else any = writeLight(id, screen(id, patch), { remote: true }) || any;
      }
      for (const [id, patch] of Object.entries(update.acs || {})) any = writeAC(id, screen(id, patch), { remote: true }) || any;
      for (const [id, f] of Object.entries(update.features || {})) {
        if (!state.acs[id] || JSON.stringify(features[id]) === JSON.stringify(f)) continue;
        features[id] = f;
        any = true;
      }
      if (any) emit({ type: 'bulk', remote: true });
    },
  };

  // Without real sensors the room temperature is simulated: it drifts towards the
  // set-point while an AC runs and back towards the outdoor-ish ambient when it is off.
  setInterval(() => {
    let any = false;
    for (const [id, a] of Object.entries(state.acs)) {
      const cfg = acCfg.get(id);
      if (cfg.tuya?.sensorId || cfg.sensor?.id || cfg.link?.id) continue; // a real sensor or unit reports this room
      const ambient = Math.min(config.outdoorTemp - 2, 27);
      const goal = a.on && a.mode !== 'fan' ? a.target : ambient;
      const step = a.on ? 0.2 : 0.1;
      const next = Math.abs(goal - a.roomTemp) <= step ? goal : a.roomTemp + Math.sign(goal - a.roomTemp) * step;
      if (next !== a.roomTemp) { a.roomTemp = Math.round(next * 10) / 10; any = true; }
    }
    if (any) { for (const fn of listeners) fn({ type: 'tick' }); persist(); }
  }, 3000);

  return store;
}
