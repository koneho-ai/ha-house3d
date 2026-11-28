// house3d: Home Assistant adapter. Replaces House Control's native (Swift) device layer.
//
// The page runs inside Home Assistant (a "Webpage" dashboard or an iframe card on the same
// origin), so it borrows the frontend's live `hass` object from the parent window: no token,
// and state updates arrive through the frontend's own websocket subscription.
// Ported from core/Sources/HouseCore/HomeAssistantService.swift (reading / calls).

const LINK = 'homeassistant';

import { linksOf } from './config.js';

/** The Home Assistant frontend's `hass`, when this page is framed by it (or handed one). */
export function getHass() {
  if (window.__HASS__) return window.__HASS__;
  try {
    const root = window.parent !== window && window.parent.document.querySelector('home-assistant');
    return root?.hass || null;
  } catch {
    return null; // cross-origin parent: not inside Home Assistant
  }
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const hex = (r, g, b) => '#' + [r, g, b].map((c) => Math.round(clamp(c, 0, 255)).toString(16).padStart(2, '0')).join('');
const rgbOf = (h) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(h || '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const offline = (s) => !s || s.state === 'unavailable' || s.state === 'unknown';

// The panel's AC modes -> the climate entity's names for them.
function modeTable(hvacModes = []) {
  const out = {};
  for (const [panel, names] of [['cool', ['cool']], ['heat', ['heat']], ['dry', ['dry']],
    ['fan', ['fan_only']], ['auto', ['auto', 'heat_cool']]]) {
    const name = names.find((n) => hvacModes.includes(n));
    if (name) out[panel] = name;
  }
  return out;
}

const FAN_ORDER = ['auto', 'low', 'medium', 'high', 'turbo'];
// Thermostats name their fan modes differently (Sensi: auto / on / Circulate).
const FAN_ALIASES = { auto: ['auto'], low: ['low', 'quiet', 'circulate'], medium: ['medium', 'mid', 'middle'],
  high: ['high', 'on'], turbo: ['turbo', 'top', 'highest', 'strong'] };
function fanTable(fanModes = []) {
  const out = {};
  for (const [panel, names] of Object.entries(FAN_ALIASES)) {
    const name = fanModes.find((m) => names.includes(String(m).toLowerCase()));
    if (name) out[panel] = name;
  }
  return out;
}

/** HA state object -> House Control light patch ({ on, brightness, temp, color }). */
export function lightReading(s) {
  if (offline(s)) return null;
  const a = s.attributes || {};
  if (s.entity_id?.startsWith('media_player.')) return { on: !['off', 'standby'].includes(s.state) }; // on, idle, playing…
  const light = { on: s.state === 'on' };
  if (s.state === 'on' && Number.isFinite(a.brightness)) light.brightness = clamp(a.brightness / 255, 0.05, 1);
  if (a.color_mode === 'color_temp' && Number.isFinite(a.color_temp_kelvin)) {
    light.temp = clamp(a.color_temp_kelvin, 2200, 6500);
    light.color = null;
  } else if (['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(a.color_mode) && Array.isArray(a.rgb_color)) {
    light.color = hex(...a.rgb_color);
  }
  return light;
}

/** HA climate state -> { ac patch, features }. */
export function acReading(s) {
  if (offline(s)) return null;
  const a = s.attributes || {};
  const modes = modeTable(a.hvac_modes);
  const ac = { on: s.state !== 'off' };
  ac.idle = s.state !== 'off' && (a.hvac_action === 'idle' || a.hvac_action === 'off');
  const mode = Object.entries(modes).find(([, n]) => n === s.state)?.[0];
  if (mode) ac.mode = mode;
  if (Number.isFinite(a.temperature)) ac.target = a.temperature;
  else if (Number.isFinite(a.target_temp_low) && Number.isFinite(a.target_temp_high)) {
    ac.target = Math.round((a.target_temp_low + a.target_temp_high) / 2);
  }
  if (Number.isFinite(a.current_temperature)) ac.roomTemp = a.current_temperature;
  const fans = fanTable(a.fan_modes);
  const fan = Object.entries(fans).find(([, n]) => n === a.fan_mode)?.[0];
  if (fan) ac.fan = fan;
  const swings = a.swing_modes || [];
  if (a.swing_mode && swings.length) ac.swing = a.swing_mode === 'off' ? 'off' : 'swing';
  const presets = a.preset_modes || [];
  if (presets.includes('sleep')) ac.sleep = a.preset_mode === 'sleep';
  if (presets.includes('eco')) ac.eco = a.preset_mode === 'eco';
  const features = {
    modes: ['cool', 'heat', 'dry', 'fan', 'auto'].filter((m) => modes[m]),
    fans: FAN_ORDER.filter((f) => fans[f]),
    swing: swings.includes('off') && swings.length > 1,
    sleep: presets.includes('sleep'),
    eco: presets.includes('eco'),
  };
  return { ac, features };
}

/** A temperature sensor's reading in °C, or null. */
function temperature(s) {
  if (offline(s)) return null;
  const t = Number(s.state);
  if (!Number.isFinite(t)) return null;
  return s.attributes?.unit_of_measurement === '°F' ? (t - 32) * 5 / 9 : t;
}

/** House Control patch -> list of [domain, service, data] Home Assistant service calls. */
// house3d: colour, white and brightness changes fade through the user's own script.light_soft_fade
// (HA scripts.yaml + custom_templates/hall_animations.jinja). It expands groups, walks IKEA KAJPLATS
// bulbs around the band where they show colours as green (kaj_bri / kaj_tr), and steps Tapo L530s,
// which ignore native fades. A native `transition` is never sent from here: it flashes a KAJPLATS
// green and a Tapo ignores it. Without that script: instant, as before.
const FADE_SCRIPT = 'script.light_soft_fade';
const FADE_SECONDS = 0.6;
function hsOfRgb([r, g, b]) {
  const mx = Math.max(r, g, b) / 255, mn = Math.min(r, g, b) / 255, d = mx - mn;
  const [R, G, B] = [r / 255, g / 255, b / 255];
  let h = 0;
  if (d > 0) h = mx === R ? (60 * (G - B) / d + 360) % 360 : mx === G ? 60 * (B - R) / d + 120 : 60 * (R - G) / d + 240;
  return [Math.round(h * 10) / 10, Math.round((mx > 0 ? d / mx : 0) * 1000) / 10];
}
/** The light_soft_fade target for a patch: { hs | kelvin, brightness }, or null for a lamp without colour.
 *  brightness is always sent: the script reads `to.brightness` and stops with an error without it
 *  (a temperature or colour change alone then did nothing). Unchanged = the lamp's current level. */
function fadeTarget(patch, stateObj, rgb, current) {
  const a = stateObj?.attributes || {};
  const t = {};
  if (rgb) t.hs = hsOfRgb(rgb);
  else if (Number.isFinite(patch.temp)) t.kelvin = Math.round(patch.temp);
  else if (stateObj?.state === 'on' && a.color_mode === 'color_temp' && a.color_temp_kelvin) t.kelvin = a.color_temp_kelvin;
  else if (stateObj?.state === 'on' && Array.isArray(a.hs_color) && ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(a.color_mode)) t.hs = a.hs_color;
  else return null;
  const level = Number.isFinite(patch.brightness) ? patch.brightness
    : Number.isFinite(current?.brightness) ? current.brightness
    : stateObj?.state === 'on' && Number.isFinite(a.brightness) ? a.brightness / 255 : 1;
  t.brightness = Math.max(1, Math.min(255, Math.round(level * 255)));
  return t;
}

export function callsFor(entity, patch, current, stateObj, states = null) {
  const domain = entity.split('.')[0];
  const target = { entity_id: entity };
  const call = (service, data = {}, d = domain) => [d, service, { ...target, ...data }];

  if (domain === 'switch' || domain === 'fan' || domain === 'input_boolean' || domain === 'media_player') {
    if (typeof patch.on !== 'boolean') return [];
    return [call(patch.on ? 'turn_on' : 'turn_off')];
  }
  if (domain === 'light') {
    if (patch.on === false) return [call('turn_off')];
    const data = {};
    if (Number.isFinite(patch.brightness)) data.brightness_pct = Math.round(patch.brightness * 100);
    if (Number.isFinite(patch.temp)) data.color_temp_kelvin = Math.round(patch.temp);
    const rgb = rgbOf(patch.color);
    if (rgb) data.rgb_color = rgb;
    if (!Object.keys(data).length && patch.on !== true) return [];
    // house3d: a colour / white / brightness change fades (see FADE_SCRIPT); a plain on stays instant
    const fade = Object.keys(data).length && states?.[FADE_SCRIPT] ? fadeTarget(patch, stateObj, rgb, current) : null;
    if (fade) return [['script', 'turn_on', { entity_id: FADE_SCRIPT, variables: { lights: entity, to: fade, seconds: FADE_SECONDS } }]];
    return [call('turn_on', data)];
  }
  if (domain !== 'climate') return [];

  const a = stateObj?.attributes || {};
  const modes = modeTable(a.hvac_modes);
  const fans = fanTable(a.fan_modes);
  const out = [];
  if (patch.on === false) return [call('set_hvac_mode', { hvac_mode: 'off' })];
  if (patch.on === true || patch.mode) {
    // Off, a climate entity forgets its mode: pick heat or cool from the room temperature.
    const wasOff = !stateObj || stateObj.state === 'off';
    const guess = Number.isFinite(current?.roomTemp) && Number.isFinite(current?.target) && current.roomTemp < current.target ? 'heat' : 'cool';
    const mode = patch.mode || (wasOff ? guess : current?.mode) || guess;
    const name = modes[mode] || Object.values(modes)[0];
    if (name) out.push(call('set_hvac_mode', { hvac_mode: name }));
  }
  if (Number.isFinite(patch.target)) out.push(call('set_temperature', { temperature: patch.target }));
  if (patch.fan && fans[patch.fan]) out.push(call('set_fan_mode', { fan_mode: fans[patch.fan] }));
  if (patch.swing) out.push(call('set_swing_mode', { swing_mode: patch.swing === 'off' ? 'off' : 'on' }));
  for (const preset of ['sleep', 'eco']) {
    if (typeof patch[preset] === 'boolean') out.push(call('set_preset_mode', { preset_mode: patch[preset] ? preset : 'none' }));
  }
  return out;
}

// ---------- the live link between a plan and Home Assistant ----------

const devices = new Map(); // plan device id -> { kind, entity, sensor }

export function bindPlan(config) {
  devices.clear();
  const ha = (l) => (l?.service === LINK && l.id ? l.id : null);
  for (const l of config.lights) {
    // A floorTriple registers one device per globe, keyed "id:globe" (bottom 0, middle 1, top 2).
    if (l.type === 'floorTriple') {
      linksOf(l).forEach((link, i) => { if (ha(link)) devices.set(`${l.id}:${i}`, { kind: 'light', entity: link.id }); });
    } else if (ha(l.link)) devices.set(l.id, { kind: 'light', entity: l.link.id });
  }
  for (const a of config.acs) {
    if (ha(a.link) || ha(a.sensor)) devices.set(a.id, { kind: 'ac', entity: ha(a.link), sensor: ha(a.sensor) });
  }
}

export const isLinkedHere = (id) => devices.has(id) || devices.has(`${id}:0`);

/** Sends one store command to Home Assistant. Rejects when HA refuses, so the store rolls back. */
export async function command({ id, globe, patch, state }) {
  const dev = devices.get(globe != null ? `${id}:${globe}` : id);
  const hass = getHass();
  if (!dev?.entity || !hass) return; // simulated device
  const calls = callsFor(dev.entity, patch, state, hass.states[dev.entity], hass.states);
  for (const [domain, service, data] of calls) {
    const { entity_id, ...rest } = data;
    await hass.callService(domain, service, rest, { entity_id });
  }
}

// house3d: devices to report again at the next poll although their state object is unchanged
// (the store asks once a command has settled, see store.onSettled).
const stale = new Set();
export const resync = (id) => {
  stale.add(id);
  for (const k of devices.keys()) if (k.startsWith(`${id}:`)) stale.add(k); // a triple lamp's globes
};

/** Watches the linked entities and reports their changes as `applyRemote` updates. */
export function watch(apply, { interval = 250 } = {}) {
  // house3d: per plan item, not per entity: two items can share one entity (a bike and the plug
  // its charger is on); keyed by entity, only the first of them would hear of a change.
  const seen = new Map(); // item id -> { s, t }: last state objects (the frontend replaces them on change)
  let first = true;
  const tick = () => {
    const hass = getHass();
    if (!hass) return;
    const update = { lights: {}, acs: {}, features: {} };
    let any = false;
    for (const [id, dev] of devices) {
      const s = dev.entity ? hass.states[dev.entity] : null;
      const t = dev.sensor ? hass.states[dev.sensor] : null;
      const last = seen.get(id);
      const forced = stale.delete(id);
      const changed = forced || first || !last || last.s !== s || last.t !== t;
      if (!changed) continue;
      seen.set(id, { s, t });
      if (dev.kind === 'light') {
        const r = lightReading(s);
        if (r) {
          // A triple lamp's globe reports under its fixture id, keyed by globe.
          const m = id.match(/^(.*):(\d+)$/);
          if (m) {
            update.lights[m[1]] ??= {};
            update.lights[m[1]].globes ??= {};
            update.lights[m[1]].globes[m[2]] = r;
          } else update.lights[id] = r;
          any = true;
        }
      } else {
        const r = s ? acReading(s) : null;
        const patch = r ? { ...r.ac } : {};
        const room = temperature(t);
        if (room != null) patch.roomTemp = room;
        if (Object.keys(patch).length) { update.acs[id] = patch; any = true; }
        if (r) update.features[id] = r.features;
      }
    }
    first = false;
    if (any) apply(update);
  };
  tick();
  const timer = setInterval(tick, interval);
  return () => clearInterval(timer);
}

// ---------- the editor: Home Assistant's entities, and where the plan is kept ----------

/** Every entity a plan item can link to, in the shape the editor's device pickers expect. */
export function listDevices() {
  const hass = getHass();
  if (!hass) return [];
  const areaOf = (eid) => {
    const e = hass.entities?.[eid];
    const area = e?.area_id || hass.devices?.[e?.device_id]?.area_id;
    return area ? hass.areas?.[area]?.name || area : null;
  };
  const out = [];
  for (const [eid, s] of Object.entries(hass.states)) {
    const reg = hass.entities?.[eid];
    if (reg?.hidden || reg?.entity_category) continue; // config/diagnostic switches etc.
    const domain = eid.split('.')[0];
    const a = s.attributes || {};
    const d = { service: LINK, id: eid, name: a.friendly_name || eid, room: areaOf(eid), online: !offline(s) };
    if (domain === 'light') {
      const modes = a.supported_color_modes || [];
      const caps = [];
      if (modes.some((m) => m !== 'onoff')) caps.push('brightness');
      if (modes.includes('color_temp')) caps.push('temp');
      if (modes.some((m) => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(m))) caps.push('color');
      out.push({ ...d, kind: 'light', capabilities: caps, detail: `light · ${modes.join(', ') || 'on/off'}` });
    } else if (['switch', 'fan', 'input_boolean'].includes(domain)) {
      out.push({ ...d, kind: 'light', capabilities: [], detail: `${domain} · ${a.device_class || 'on/off'}` });
    } else if (domain === 'media_player') {
      out.push({ ...d, kind: 'light', capabilities: [], detail: `media player · ${a.device_class || 'on/off'}` });
    } else if (domain === 'climate') {
      out.push({ ...d, kind: 'ac', min: a.min_temp, max: a.max_temp, detail: `climate · ${(a.hvac_modes || []).join(', ')}` });
    } else if (domain === 'sensor' && (a.device_class === 'temperature' || ['°C', '°F'].includes(a.unit_of_measurement))) {
      out.push({ ...d, kind: 'sensor', detail: 'temperature sensor' });
    }
  }
  // alphabetical by name (the area still shows after it in the pickers)
  return out.sort((p, q) => p.name.localeCompare(q.name, undefined, { sensitivity: 'base', numeric: true })
    || p.id.localeCompare(q.id));
}

// The plan lives in Home Assistant itself, in the storage of a dashboard that is not in the
// sidebar ("house3d-data"): shared by every user and device, kept in HA's backups, and only
// an admin can change it. The previous version is kept beside it.
const STORE = 'house3d-data';

export async function loadStoredPlan() {
  const hass = getHass();
  if (!hass?.callWS) return null;
  try {
    const cfg = await hass.callWS({ type: 'lovelace/config', url_path: STORE });
    return cfg?.house3d_plan || null;
  } catch {
    return null; // nothing saved yet
  }
}

export async function saveStoredPlan(plan) {
  const hass = getHass();
  if (!hass?.callWS) throw new Error('Open this page from Home Assistant to save');
  if (!hass.user?.is_admin) throw new Error('Only a Home Assistant admin can change the plan');
  let prev = null;
  try { prev = (await hass.callWS({ type: 'lovelace/config', url_path: STORE }))?.house3d_plan || null; } catch { /* first save */ }
  await hass.callWS({ type: 'lovelace/config/save', url_path: STORE, config: {
    views: [], house3d_plan: plan, house3d_plan_prev: prev, saved: new Date().toISOString(), by: hass.user?.name || null,
  } });
}

// ---------- groups: HA entities that list member entities (light groups, group.*) ----------

/** The plan's devices grouped the way Home Assistant groups them: [{ id, name, members }]. */
export function findGroups(config) {
  const hass = getHass();
  if (!hass) return [];
  const planOf = new Map(); // entity -> every plan item linked to it (a bike and its charger's plug share one)
  for (const l of config.lights) for (const link of linksOf(l)) {
    if (link?.service === LINK && link.id) planOf.set(link.id, [...(planOf.get(link.id) || []), l.id]);
  }
  const expand = (eid, seen = new Set()) => {
    if (seen.has(eid)) return [];
    seen.add(eid);
    const m = hass.states[eid]?.attributes?.entity_id;
    return Array.isArray(m) ? m.flatMap((x) => expand(x, seen)) : [eid];
  };
  const out = [];
  for (const [eid, s] of Object.entries(hass.states)) {
    if (!Array.isArray(s.attributes?.entity_id)) continue;
    if (!['light', 'switch', 'group', 'fan', 'media_player'].includes(eid.split('.')[0])) continue;
    const members = [...new Set(expand(eid).flatMap((e) => planOf.get(e) || []))];
    if (members.length >= 2) out.push({ id: eid, name: s.attributes.friendly_name || eid, members });
  }
  // smaller groups first: they are the specific ones
  return out.sort((a, b) => a.members.length - b.members.length || a.name.localeCompare(b.name));
}

/** Switches a whole group in Home Assistant (members report back through watch()). */
export async function setGroup(entity, on) {
  const hass = getHass();
  if (!hass) return;
  const domain = entity.split('.')[0] === 'group' ? 'homeassistant' : entity.split('.')[0];
  await hass.callService(domain, on ? 'turn_on' : 'turn_off', {}, { entity_id: entity });
}

/** Calls back with Home Assistant's sun ({ azimuth, elevation, state }) whenever it moves. */
export function watchSun(cb, { interval = 5000 } = {}) {
  let last = null;
  const tick = () => {
    const s = getHass()?.states?.['sun.sun'];
    if (!s || s === last) return;
    last = s;
    cb({ azimuth: Number(s.attributes.azimuth), elevation: Number(s.attributes.elevation), state: s.state });
  };
  tick();
  const t = setInterval(tick, interval);
  return () => clearInterval(t);
}

// ---------- media players (TV / soundbar sheets) ----------

/** The live Home Assistant state of an entity, or null. */
export const entityState = (entity) => getHass()?.states?.[entity] || null;

/** house3d: the HA device model behind an entity ('' if unknown), e.g. to spot IKEA KAJPLATS bulbs. */
export function deviceModel(entity) {
  const hass = getHass();
  return hass?.devices?.[hass?.entities?.[entity]?.device_id]?.model || '';
}

/** Calls a media_player service on an entity (volume, mute, source, sound mode, play/pause…). */
export async function mediaCall(entity, service, data = {}) {
  const hass = getHass();
  if (!hass) throw new Error('Not connected to Home Assistant');
  await hass.callService('media_player', service, data, { entity_id: entity });
}

/** Any Home Assistant service on an entity (remote.send_command, script.…). */
export async function serviceCall(domain, service, data = {}, entity = null) {
  const hass = getHass();
  if (!hass) throw new Error('Not connected to Home Assistant');
  await hass.callService(domain, service, data, entity ? { entity_id: entity } : undefined);
}

/** Live state of every presence sensor in the plan: cb(id, { present, moving, distance (m), inBed }). */
export function watchPresence(config, cb, { interval = 500 } = {}) {
  const items = config.lights.filter((l) => l.type === 'presence' && (l.presence || l.inBed));
  if (!items.length) return () => {};
  const last = new Map();
  const on = (s) => s?.state === 'on';
  const tick = () => {
    const st = getHass()?.states;
    if (!st) return;
    for (const l of items) {
      const dist = st[l.distance];
      let m = dist ? Number(dist.state) : NaN;
      const unit = dist?.attributes?.unit_of_measurement;
      if (unit === 'cm') m /= 100; else if (unit === 'mm') m /= 1000; else if (unit === 'ft') m *= 0.3048;
      const s = { present: on(st[l.presence]), moving: on(st[l.moving]), distance: Number.isFinite(m) ? Math.round(m * 20) / 20 : null,
        inBed: on(st[l.inBed]) };
      const key = JSON.stringify(s);
      if (last.get(l.id) !== key) { last.set(l.id, key); cb(l.id, s); }
    }
  };
  tick();
  const t = setInterval(tick, interval);
  return () => clearInterval(t);
}
