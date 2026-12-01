const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const workDir = path.resolve(__dirname, "../custom_components/homie_dashboard/frontend");
const configPath = path.resolve(__dirname, "../config/config.js");

// Runs config/config.js through the same path the v5 integration does: the
// Setup wizard's "Import from v4" (parseOldConfig in setup.html: evaluate,
// serialize, sanitize), Home Assistant's JSON storage, then config-runtime.js
// (deep-merge over homie-defaults.js and resolve), so the suite tests the
// CONFIG the dashboard actually gets rather than the source file's literal.
function loadV5Config() {
  const context = { console };
  context.window = context;
  vm.createContext(context);
  for (const helper of ["homie-common.js", "homie-defaults.js"]) {
    vm.runInContext(fs.readFileSync(path.join(workDir, helper), "utf8"), context);
  }
  const source = fs.readFileSync(configPath, "utf8");
  vm.runInContext(
    `(function (ICONS) {\n${source}\n;globalThis.__imported = { CONFIG, code: ALARM_CODE, interval: PHOTO_FRAME_INTERVAL };\n})(HomieCommon.makeIconProxy());`,
    context,
  );
  vm.runInContext(
    `{
      const C = HomieCommon;
      let d = C.serialize(__imported.CONFIG);
      delete d.wsUrl; delete d.welcomeText;
      d = C.sanitize(d) || {};
      const stored = JSON.parse(JSON.stringify(d));
      globalThis.__stored = stored;
      globalThis.__config = Object.assign({}, C.resolve(C.deepMerge(window.HOMIE_DEFAULTS, stored), {}));
    }`,
    context,
  );
  return context;
}

function loadConfig() {
  return loadV5Config().__config;
}

function loadCustomizations() {
  const modulePath = path.join(workDir, "homie-custom.js");
  assert.ok(fs.existsSync(modulePath), "homie-custom.js must exist");
  return require(modulePath);
}

function cssDeclarations(source, selector) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `${selector} CSS rule must exist`);
  return match[1];
}

function dashboardElementsById(source) {
  const elements = new Map();
  const stack = [];
  const tags = source.matchAll(/<\/?([a-z][\w-]*)([^>]*)>/gi);

  for (const match of tags) {
    const [markup, tagName, attributes = ""] = match;
    if (markup.startsWith("</")) {
      stack.pop();
      continue;
    }

    const element = {
      tagName: tagName.toLowerCase(),
      id: attributes.match(/\bid="([^"]+)"/)?.[1] || null,
      className: attributes.match(/\bclass="([^"]+)"/)?.[1] || "",
      onclick: attributes.match(/\bonclick="([^"]+)"/)?.[1] || "",
      parent: stack.at(-1) || null,
    };
    if (element.id) elements.set(element.id, element);
    if (!markup.endsWith("/>") && !["input", "meta", "link", "br", "img", "hr"].includes(element.tagName)) {
      stack.push(element);
    }
  }

  return elements;
}

// Minimal CustomEvent stand-in: a fresh vm context has none of Node's WHATWG globals,
// only the JS language's own built-ins, so openThermostatNative's `new CustomEvent(...)`
// needs this passed in explicitly like every other global the sandbox stubs.
class FakeCustomEvent {
  constructor(type, init) {
    this.type = type;
    this.detail = init && init.detail;
    this.bubbles = Boolean(init && init.bubbles);
    this.composed = Boolean(init && init.composed);
  }
}

// openThermostatNative is async (it awaits an input_boolean.turn_on before dispatching, see
// below), but its callers (openThermostat, thermSelectRoom, the floors-card opener) fire it
// without awaiting, same as any other click handler on this dashboard. A test that calls one
// of those synchronously and asserts right after would run before that pending promise's
// continuation (the dispatch itself) has had a turn -- setImmediate defers past the whole
// microtask queue, not just one hop of it, so it's used here rather than a bare
// `await Promise.resolve()` whose hop count would be an implementation detail to keep in sync.
const flush = () => new Promise((resolve) => setImmediate(resolve));

// withParentFrame: false simulates Homie having no reachable parent HA frame at all (e.g. a
// future change to iframe sandboxing, or the page loaded directly with no parent) -- used by
// the "can't reach the parent frame" test below, sharing the real sliced source rather than
// a hand-copied duplicate that could drift from it.
function loadThermostatOverlay({ withParentFrame = true } = {}) {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const thermostatSource = source.slice(
    source.indexOf("let _thermEntities"),
    source.indexOf("/** _buildThermTabs"),
  );
  const openerStart = source.indexOf("function _openFloorsThermostat");
  const openerSource = source.slice(openerStart, source.indexOf("}", openerStart) + 1);
  // thermSelectRoom lives after the _thermEntities..._buildThermTabs slice above (it calls
  // closeThermostat/openThermostatNative, defined inside that slice), so it's grabbed the
  // same way as _openFloorsThermostat rather than widening the main slice to also swallow
  // _buildThermTabs/_refreshThermTabStates, which this harness stubs out instead.
  const selectRoomStart = source.indexOf("function thermSelectRoom");
  const selectRoomSource = source.slice(selectRoomStart, source.indexOf("}", selectRoomStart) + 1);
  const overlayClasses = new Set();
  const dispatchedEvents = [];
  const calls = [];
  const order = [];
  // dialog-closed listeners registered on the mock parent document, keyed by function
  // identity so removeEventListener(handler) actually removes the matching one, same as
  // a real EventTarget.
  const dialogClosedListeners = new Set();
  // Stands in for the real parent HA frame's <home-assistant> element, which
  // openThermostatNative reaches via window.parent.document.querySelector(...).
  const mockHomeAssistantEl = { dispatchEvent: (evt) => { order.push("dispatch"); dispatchedEvents.push(evt); } };
  const mockParentDocument = {
    querySelector: (sel) => sel === "home-assistant" ? mockHomeAssistantEl : null,
    addEventListener: (type, handler) => { if (type === "dialog-closed") dialogClosedListeners.add(handler); },
    removeEventListener: (type, handler) => { if (type === "dialog-closed") dialogClosedListeners.delete(handler); },
  };
  const context = {
    CONFIG: loadConfig(),
    HOMIE_CUSTOM: loadCustomizations(),
    document: {
      getElementById: (id) => id === "thermostat-overlay"
        ? { classList: { add: (name) => overlayClasses.add(name), remove: (name) => overlayClasses.delete(name) } }
        : null,
    },
    haptic: () => {},
    _closeLauncher: () => {},
    _buildThermTabs: () => {},
    haService: async (domain, service, data) => {
      calls.push({ domain, service, data });
      if (domain === "input_boolean") order.push(service); // "turn_on" / "turn_off"
    },
    window: withParentFrame
      ? { parent: { document: mockParentDocument } }
      : {}, // no .parent at all -- window.parent === window is the top-level-page case
    CustomEvent: FakeCustomEvent,
  };
  vm.createContext(context);
  vm.runInContext(
    `${thermostatSource}\n` +
      `let _ov3FloorsList = []; let _ov3FloorsActiveIndex = 0;\n` +
      `${openerSource}\n` +
      `${selectRoomSource}\n` +
      `globalThis.__thermostat = { openThermostat, closeThermostat, entities: () => _thermEntities };\n` +
      `globalThis.__floors = { open: _openFloorsThermostat, setState: (list, idx) => { _ov3FloorsList = list; _ov3FloorsActiveIndex = idx; } };\n` +
      `globalThis.__selectRoom = thermSelectRoom;\n` +
      `globalThis.__openNative = openThermostatNative;\n` +
      `globalThis.__nativeDialogHelper = NATIVE_DIALOG_HELPER;`,
    context,
  );
  return {
    context,
    overlayClasses,
    dispatchedEvents,
    calls,
    order,
    nativeDialogHelper: context.__nativeDialogHelper,
    // Simulates HA's own ha-more-info-dialog (or any other dialog) firing its bubbled,
    // composed `dialog-closed` event on the parent document when it closes.
    fireDialogClosed: (dialog) => {
      for (const handler of Array.from(dialogClosedListeners)) handler({ detail: { dialog } });
    },
    thermostat: context.__thermostat,
    floors: context.__floors,
    selectRoom: context.__selectRoom,
    openThermostatNative: context.__openNative,
  };
}

// loadSceneToggle: sceneAffectedEntities/sceneIsOn/togglePopupScene against a fake
// stateCache and a fake bubble element, the same slice-real-source approach as
// loadThermostatOverlay above rather than a hand-copied duplicate that could drift.
function loadSceneToggle() {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const entityIsOnStart = source.indexOf("function entityIsOn(state, entity)");
  const entityIsOnSource = source.slice(entityIsOnStart, source.indexOf("}", entityIsOnStart) + 1);
  const helpersStart = source.indexOf("function sceneAffectedEntities(entities)");
  const helpersEnd = source.indexOf("function irrigationDisabledZones()");
  const helpersSource = source.slice(helpersStart, helpersEnd);
  const toggleStart = source.indexOf("async function togglePopupScene(entities, bubbleId, activate, allMustBeOn, activateOnly)");
  const toggleEnd = source.indexOf("\nconst DYNAMIC_PLAYLIST_ICON", toggleStart);
  const toggleSource = source.slice(toggleStart, toggleEnd);
  assert.ok(entityIsOnStart > -1 && helpersStart > -1 && helpersEnd > helpersStart && toggleStart > -1 && toggleEnd > toggleStart,
    "entityIsOn/sceneAffectedEntities/sceneIsOn/togglePopupScene must all be found");

  const stateCache = new Map();
  const calls = [];
  const classSets = new Map(); // bubbleId -> Set<string>
  const bubble = (id) => {
    if (!classSets.has(id)) classSets.set(id, new Set());
    const classes = classSets.get(id);
    return {
      offsetWidth: 0,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => { (force ?? !classes.has(c)) ? classes.add(c) : classes.delete(c); },
        contains: (c) => classes.has(c),
      },
    };
  };
  const context = {
    haGetCached: (id) => stateCache.get(id) ?? null,
    haService: async (domain, service, data) => { calls.push({ domain, service, data }); },
    haptic: () => {},
    document: { getElementById: bubble },
    setTimeout: () => {}, // fired-class removal not exercised by these tests
    // togglePopupScene's full-undo off-branch looks up the Music chip's
    // configured entity here, the same way the real config.js does.
    CONFIG: { controls: [{ isMusicChip: true, entity: "media_player.crestron" }] },
  };
  vm.createContext(context);
  vm.runInContext(
    `${entityIsOnSource}\n${helpersSource}\n${toggleSource}\n` +
      `globalThis.__toggle = togglePopupScene;\n` +
      `globalThis.__sceneIsOn = sceneIsOn;\n` +
      `globalThis.__sceneAffected = sceneAffectedEntities;`,
    context,
  );
  return {
    toggle: context.__toggle,
    sceneIsOn: context.__sceneIsOn,
    sceneAffectedEntities: context.__sceneAffected,
    setState: (id, state, attributes = {}) => stateCache.set(id, { state, attributes }),
    calls,
    classesOf: (id) => classSets.get(id) || new Set(),
  };
}

// Every togglePopupScene on->off call now also runs a full undo of whatever
// music a scene's script may have started, via stopPopupMusic()'s exact
// sequence (media_stop, then Harmony off) — see togglePopupScene's own doc
// comment. Shared by every on->off test below rather than repeating the same
// two assertions three times.
function assertFullUndoStopsMusic(calls, fromIndex) {
  assert.equal(calls[fromIndex].domain, "media_player");
  assert.equal(calls[fromIndex].service, "media_stop");
  assert.equal(calls[fromIndex].data.entity_id, "media_player.crestron");
  assert.equal(calls[fromIndex + 1].domain, "remote");
  assert.equal(calls[fromIndex + 1].service, "turn_off");
  assert.equal(calls[fromIndex + 1].data.entity_id, "remote.harmony_hub");
}

test("Screen A has the agreed balanced status grid", () => {
  const config = loadConfig();
  assert.deepEqual(
    Array.from(config.homeStats, (entry) => [entry.label, entry.entity, entry.unit || ""]),
    [
      ["Alarm", "sensor.homie_alarm_status", ""],
      ["Lights", "sensor.homie_lights_status", ""],
      ["Main House", "sensor.casasolar_south_zone_1_casasolar_south_zone_1_temperature", " °F"],
      ["Office Wing", "sensor.casasolar_north_zone_1_casasolar_north_zone_1_temperature", " °F"],
      ["Media", "sensor.homie_media_status", ""],
      ["Irrigation", "sensor.homie_irrigation_status", ""],
      ["Robot", "sensor.homie_robot_status", ""],
      ["EV", "sensor.homie_ev_status", ""],
    ],
  );
});

test("Overview B inherits Overview A's four-column center grid", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.match(cssDeclarations(source, ".hero-stats"), /grid-template-columns:\s*repeat\(4,\s*1fr\)/);
  assert.doesNotMatch(cssDeclarations(source, ".ov2-stats"), /grid-template-columns/);
});

test("condition pills contain only agreed zone and solar readings", () => {
  const config = loadConfig();
  assert.deepEqual(
    Array.from(config.floorSensors, (panel) => ({
      label: panel.label,
      interactive: panel.interactive !== false,
      sensors: Array.from(panel.sensors, (sensor) => [sensor.type, sensor.entity, sensor.unit]),
    })),
    [
      {
        label: "Main House",
        interactive: true,
        sensors: [
          ["temp", "sensor.casasolar_south_zone_1_casasolar_south_zone_1_temperature", "°F"],
          ["humidity", "sensor.casasolar_south_zone_1_casasolar_south_zone_1_humidity", "%"],
        ],
      },
      {
        label: "Office Wing",
        interactive: true,
        sensors: [
          ["temp", "sensor.casasolar_north_zone_1_casasolar_north_zone_1_temperature", "°F"],
          ["humidity", "sensor.casasolar_north_zone_1_casasolar_north_zone_1_humidity", "%"],
        ],
      },
      {
        label: "Solar",
        interactive: false,
        sensors: [
          ["solar", "sensor.homie_solar_generation", "kW"],
          ["power", "sensor.homie_whole_house_load", "kW"],
          ["export", "sensor.homie_grid_flow", "kW"],
        ],
      },
    ],
  );
});

test("solar data roles bind the accepted Sense and Electricity Maps entities", () => {
  const config = loadConfig();
  assert.deepEqual(
    Array.from(config.solar.stats, (entry) => [entry.type, entry.entity]),
    [
      ["live-consumption", "sensor.sense_287516_energy"],
      ["solar", "sensor.sense_287516_production"],
      ["export", "sensor.homie_grid_flow"],
      ["daily-consumption", "sensor.sense_287516_daily_energy"],
      ["monthly-kwh", "sensor.sense_287516_monthly_energy"],
      ["net-today", "sensor.sense_287516_daily_net_production"],
      ["daily-production", "sensor.sense_287516_daily_production"],
      ["daily-from-grid", "sensor.sense_287516_daily_from_grid"],
      ["daily-to-grid", "sensor.sense_287516_daily_to_grid"],
      ["fossil-percentage", "sensor.electricity_maps_grid_fossil_fuel_percentage"],
      ["co2-intensity", "sensor.electricity_maps_co2_intensity"],
      ["solar-temp", ""],
    ],
  );
});

test("solar value helpers preserve units and house-centric grid direction", () => {
  const custom = loadCustomizations();
  assert.equal(custom.powerKw({ state: "3354", attributes: { unit_of_measurement: "W" } }), 3.354);
  assert.equal(custom.powerKw({ state: "-2.1", attributes: { unit_of_measurement: "kW" } }), -2.1);
  assert.equal(custom.powerKw({ state: "unavailable", attributes: {} }), null);
  assert.equal(custom.signedValue(6.4, 1), "+6.4");
  assert.equal(custom.signedValue(-0.7, 1), "-0.7");
  assert.deepEqual(custom.gridDirection(-2.1), { label: "Export", magnitude: 2.1, mode: "export" });
  assert.deepEqual(custom.gridDirection(1.2), { label: "Import", magnitude: 1.2, mode: "import" });
  assert.deepEqual(custom.gridDirection(0), { label: "Grid", magnitude: 0, mode: "neutral" });
  assert.equal(custom.lowCarbonPercentage(73.52), 26.48);
  assert.equal(custom.lowCarbonPercentage(120), null);
});

test("home green percentage blends solar and grid-import green share", () => {
  const custom = loadCustomizations();
  // Exporting: home consumption is fully covered by solar, so it's 100% green
  // regardless of the grid's own mix.
  assert.equal(custom.homeGreenPercentage(3.354, -2.1, 1.269, 26.48), 100);
  // Neutral grid (no meaningful import or export): same, still fully solar-covered.
  assert.equal(custom.homeGreenPercentage(1, 0, 1, 50), 100);
  // No solar at all: home green % collapses to the raw grid green %.
  assert.equal(custom.homeGreenPercentage(0, 2, 2, 40), 40);
  // Mixed solar + grid import: weighted by each source's share of consumption.
  assert.equal(custom.homeGreenPercentage(1, 1, 2, 50), 75);
  // Clamped even if sensor noise would push the blend past 100.
  assert.equal(custom.homeGreenPercentage(5, 0.5, 3, 100), 100);
  // Missing inputs, or importing with no grid-mix data, yield null.
  assert.equal(custom.homeGreenPercentage(null, 1, 2, 50), null);
  assert.equal(custom.homeGreenPercentage(1, 1, 0, 50), null);
  assert.equal(custom.homeGreenPercentage(1, 2, 3, null), null);
});

test("mergeHourlyStatistics aligns per-hour series by bucket start, nulling absent points", () => {
  const custom = loadCustomizations();
  assert.deepEqual(
    custom.mergeHourlyStatistics({
      solar: [{ start: 1000, change: 2 }, { start: 2000, change: 0 }],
      export: [{ start: 1000, change: 0.5 }, { start: 2000, change: 0 }],
      import: [{ start: 1000, change: 1 }, { start: 2000, change: 3 }, { start: 3000, change: 5 }],
      fossilPct: [{ start: 1000, mean: 40 }, { start: 2000, mean: 70 }],
      co2: [{ start: 1000, mean: 400 }],
    }),
    [
      { start: 1000, solarChange: 2, exportChange: 0.5, importChange: 1, fossilPctMean: 40, co2Mean: 400 },
      { start: 2000, solarChange: 0, exportChange: 0, importChange: 3, fossilPctMean: 70, co2Mean: null },
      // import reported an hour none of the other series has yet; still shows up, nulled elsewhere.
      { start: 3000, solarChange: null, exportChange: null, importChange: 5, fossilPctMean: null, co2Mean: null },
    ],
  );
});

test("today's green % sums self-consumed solar plus grid-import green share across the elapsed hours", () => {
  const custom = loadCustomizations();
  const hours = [
    // 2 kWh solar, 0.5 kWh exported: 1.5 kWh self-consumed + 1 kWh import at 60% green = 2.1
    { solarChange: 2, exportChange: 0.5, importChange: 1, fossilPctMean: 40 },
    // No solar: 3 kWh import at 30% green = 0.9
    { solarChange: 0, exportChange: 0, importChange: 3, fossilPctMean: 70 },
  ];
  // (2.1 + 0.9) / 5 kWh today = 60%
  assert.equal(custom.todayGreenPercentage(hours, 5), 60);

  // An hour missing any required input is skipped, not zeroed — result is unchanged.
  const withGap = hours.concat([{ solarChange: 1, exportChange: 0, importChange: 1, fossilPctMean: null }]);
  assert.equal(custom.todayGreenPercentage(withGap, 5), 60);

  // Clamped to 100 even if independently-metered sensors would blend past it.
  assert.equal(custom.todayGreenPercentage([{ solarChange: 10, exportChange: 0, importChange: 10, fossilPctMean: 0 }], 5), 100);

  // No hour today has a complete set of inputs: nothing to report.
  assert.equal(custom.todayGreenPercentage([{ solarChange: null, exportChange: 0, importChange: 1, fossilPctMean: 50 }], 5), null);

  // No live consumption reading yet (e.g. just after midnight): can't divide.
  assert.equal(custom.todayGreenPercentage(hours, null), null);
  assert.equal(custom.todayGreenPercentage(hours, 0), null);
});

test("today's CO2 intensity weights grid import by that hour's CO2 mean, solar hours contribute zero", () => {
  const custom = loadCustomizations();
  const hours = [
    { importChange: 1, co2Mean: 400 },
    { importChange: 3, co2Mean: 500 },
  ];
  // (400 + 1500) grams / 5 kWh today = 380 gCO2/kWh
  assert.equal(custom.todayCo2Intensity(hours, 5), 380);

  // An hour missing CO2 data is skipped, not zeroed.
  const withGap = hours.concat([{ importChange: 2, co2Mean: null }]);
  assert.equal(custom.todayCo2Intensity(withGap, 5), 380);

  assert.equal(custom.todayCo2Intensity([{ importChange: null, co2Mean: 400 }], 5), null);
  assert.equal(custom.todayCo2Intensity(hours, null), null);
  assert.equal(custom.todayCo2Intensity(hours, 0), null);
});

test("Overview C solar view model formats live, daily, solar, and grid values", () => {
  const custom = loadCustomizations();
  assert.deepEqual(
    custom.solarCardView({
      "live-consumption": { state: "1269", attributes: { unit_of_measurement: "W" } },
      "net-today": { state: "6.4", attributes: { unit_of_measurement: "kWh" } },
      solar: { state: "3354", attributes: { unit_of_measurement: "W" } },
      export: { state: "-2.1", attributes: { unit_of_measurement: "kW" } },
    }),
    {
      liveWatts: "1269",
      netToday: "+6.4 kWh",
      solar: "3.35 kW",
      grid: "2.10 kW",
      gridLabel: "Export",
      gridMode: "export",
    },
  );
});

test("Overview C solar view model resets unavailable values", () => {
  const custom = loadCustomizations();
  assert.deepEqual(custom.solarCardView({}), {
    liveWatts: "—",
    netToday: "—",
    solar: "—",
    grid: "—",
    gridLabel: "Grid",
    gridMode: "neutral",
  });
});

test("full-screen solar view model uses real usage and Electricity Maps values", () => {
  const custom = loadCustomizations();
  assert.deepEqual(
    custom.solarFullscreenView({
      "live-consumption": { state: "1269", attributes: { unit_of_measurement: "W" } },
      "daily-consumption": { state: "8.6", attributes: { unit_of_measurement: "kWh" } },
      "monthly-kwh": { state: "271.1", attributes: { unit_of_measurement: "kWh" } },
      "fossil-percentage": { state: "73.52", attributes: { unit_of_measurement: "%" } },
      "co2-intensity": { state: "450", attributes: { unit_of_measurement: "gCO2eq/kWh" } },
      solar: { state: "3354", attributes: { unit_of_measurement: "W" } },
      export: { state: "-2.1", attributes: { unit_of_measurement: "kW" } },
      "solar-temp": null,
    }),
    {
      liveWatts: "1269",
      dailyUsage: "8.6",
      monthlyUsage: "271.1",
      // Exporting, so solar alone covers all consumption: 100% green, not the
      // raw grid mix (which would have been 26.5).
      lowCarbon: "100.0",
      co2Intensity: "450",
      solarKw: 3.354,
      homeKw: 1.269,
      gridKw: -2.1,
      gridLabel: "Export",
      gridMagnitude: "2.10",
      inverterTemp: "—",
    },
  );
});

test("full-screen solar view model blends solar and grid-import green share while importing", () => {
  const custom = loadCustomizations();
  const view = custom.solarFullscreenView({
    "live-consumption": { state: "2000", attributes: { unit_of_measurement: "W" } },
    "daily-consumption": { state: "8.6", attributes: { unit_of_measurement: "kWh" } },
    "monthly-kwh": { state: "271.1", attributes: { unit_of_measurement: "kWh" } },
    "fossil-percentage": { state: "50", attributes: { unit_of_measurement: "%" } },
    "co2-intensity": { state: "450", attributes: { unit_of_measurement: "gCO2eq/kWh" } },
    solar: { state: "1000", attributes: { unit_of_measurement: "W" } },
    export: { state: "1", attributes: { unit_of_measurement: "kW" } },
    "solar-temp": null,
  });
  // 1 kW solar (100% green) + 1 kW grid import at 50% green, over 2 kW total
  // consumption, is 75% green.
  assert.equal(view.lowCarbon, "75.0");
  assert.equal(view.gridLabel, "Import");
});

test("hourly power averages convert both Sense series from W to kW", () => {
  const custom = loadCustomizations();
  const values = custom.hourlyPowerAverages(
    [
      { state: "1000", last_changed: "2026-08-07T08:05:00-07:00" },
      { state: "3000", last_changed: "2026-08-07T08:35:00-07:00" },
      { state: "2000", last_changed: "2026-08-07T09:10:00-07:00" },
    ],
    "W",
  );
  assert.equal(values[8], 2);
  assert.equal(values[9], 2);
  assert.equal(values[10], 0);
});

test("full-screen solar markup removes battery and exposes accepted readings", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.doesNotMatch(source, /id="sfs-node-bat-val"|id="sfs-stat-battery"|id="sfs-lbl-charge"/);
  assert.match(source, />Low Carbon</);
  assert.match(source, />CO2 Intensity</);
  // The old, permanently-unbound inverter-temperature placeholders are gone.
  assert.doesNotMatch(source, /id="sfs-stat-left-inverter"|id="sfs-stat-right-inverter"|>Left Inverter<|>Right Inverter</);
  assert.match(source, />% Green Today</);
  assert.match(source, />CO2 Intensity Today</);
  assert.match(source, /id="sfs-stat-green-today" class="sfs-stat-value-green">—<\/span><span class="sfs-stat-unit"> %<\/span>/);
  assert.match(source, /id="sfs-stat-co2-today">—<\/span><span class="sfs-stat-unit"> gCO2\/kWh<\/span>/);
  const statsRow = source.slice(
    source.indexOf('<div class="sfs-stats-row">'),
    source.indexOf("<!-- Hourly chart -->"),
  );
  assert.equal((statsRow.match(/class="sfs-stat-card"/g) || []).length, 5);
  const consumptionRow = source.slice(
    source.indexOf('<div class="sfs-consumption-row">'),
    source.indexOf("<!-- Stats row -->"),
  );
  assert.equal((consumptionRow.match(/class="sfs-con-card"/g) || []).length, 5);
  assert.match(source, />HOURLY AVERAGE POWER</);
  assert.match(source, />kW<\/text>/);
});

test("customization docs make Fahrenheit permanent for every temperature display", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../docs/pdehlke-customizations.md"), "utf8");
  assert.match(source, /all temperature-related displays[^.]*Fahrenheit/i);
  assert.match(source, /future[^.]*convert[^.]*Fahrenheit/i);
});

test("Overview C uses OpenWeatherMap for a five-day future forecast", () => {
  const config = loadConfig();
  assert.equal(config.weather.entity, "weather.openweathermap");
  assert.equal(config.weather.uvEntity, "sensor.openweathermap_uv_index");
  assert.equal(config.weather.tempUnit, "°F");
  assert.equal(config.sun.entity, "sun.sun");
  assert.equal(config.moon.entity, "sensor.moon_phase");
});

test("weather details read native sun attributes and the dedicated UV sensor", () => {
  const custom = loadCustomizations();
  const sun = {
    attributes: {
      next_rising: "2026-08-08T12:43:17+00:00",
      next_setting: "2026-08-08T02:15:19+00:00",
    },
  };
  assert.deepEqual(custom.sunEventTimes(sun), {
    riseISO: "2026-08-08T12:43:17+00:00",
    setISO: "2026-08-08T02:15:19+00:00",
  });
  assert.equal(custom.weatherUvValue({ state: "9.66" }, { attributes: {} }), 9.66);
  assert.equal(custom.weatherUvValue(null, { attributes: { uv_index: 7 } }), 7);
  assert.equal(custom.weatherUvValue({ state: "unavailable" }, { attributes: {} }), null);
});

test("five-day weather selection excludes today and returns five future days", () => {
  const custom = loadCustomizations();
  const forecast = Array.from({ length: 8 }, (_unused, index) => ({ day: index }));
  assert.deepEqual(custom.futureForecastDays(forecast, 5), [
    { day: 1 },
    { day: 2 },
    { day: 3 },
    { day: 4 },
    { day: 5 },
  ]);
});

test("empty configured AQI bands fall back to dashboard defaults", () => {
  const custom = loadCustomizations();
  const defaults = [
    { max: 50, label: "Good" },
    { max: Infinity, label: "Hazardous" },
  ];
  assert.deepEqual(custom.aqiBandForValue([], defaults, 25), defaults[0]);
  assert.deepEqual(custom.aqiBandForValue([], defaults, 125), defaults[1]);
});

test("Overview C and expanded Weather use tested forecast and AQI helpers", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const expandedWeather = source.slice(
    source.indexOf("function _refreshWeatherFS()"),
    source.indexOf("function openWeatherFS()"),
  );
  assert.match(source, /HOMIE_CUSTOM\.futureForecastDays\(forecast,\s*5\)/);
  assert.match(source, /HOMIE_CUSTOM\.aqiBandForValue\(aqiCfg\.bands,\s*defaultBands,\s*aqi\)/);
  assert.match(source, /HOMIE_CUSTOM\.sunEventTimes\(sunD,\s*riseD,\s*setD\)/);
  assert.match(expandedWeather, /const uvD\s*=.*uvEntity/);
  assert.match(expandedWeather, /const uvValue\s*=\s*HOMIE_CUSTOM\.weatherUvValue\(uvD,\s*d\)/);
});

test("AQI configuration binds the accepted Geronimo WAQI station sensors", () => {
  const config = loadConfig();
  assert.deepEqual(
    {
      entity: config.aqi.entity,
      pm25: config.aqi.pm25,
      pm10: config.aqi.pm10,
      co: config.aqi.co,
      no2: config.aqi.no2,
    },
    {
      entity: "sensor.geronimo_pima_county_usa_air_quality_index",
      pm25: "sensor.geronimo_pima_county_usa_pm2_5",
      pm10: "sensor.geronimo_pima_county_usa_pm10",
      co: "sensor.geronimo_pima_county_usa_carbon_monoxide",
      no2: "sensor.geronimo_pima_county_usa_nitrogen_dioxide",
    },
  );
});

test("WAQI pollutant sub-indices stay unitless and preserve zero", () => {
  const custom = loadCustomizations();
  assert.deepEqual(
    custom.aqiPollutantView({
      pm25: { state: "25" },
      pm10: { state: 0 },
      co: { state: "unavailable" },
      no2: { state: "not-a-number" },
    }),
    { pm25: "25.0", pm10: "0.0", co: "—", no2: "—" },
  );
  assert.deepEqual(
    custom.aqiPollutantView({ pm25: null, pm10: { state: "" }, co: { state: "unknown" } }),
    { pm25: "—", pm10: "—", co: "—", no2: "—" },
  );
});

test("Homie HTML loads the v5 runtime config and the fork helpers with one release token", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const version = source.match(/const HOMIE_ASSET_VERSION = "([^"]+)";/)?.[1];
  // Format, not a literal: a hardcoded version fails on every single deploy,
  // which trains everyone to ignore a red suite. What matters is that both
  // fork's nested asset is versioned off the one token.
  assert.match(version, /^\d{8}\.\d+$/, "HOMIE_ASSET_VERSION must be YYYYMMDD.N");
  // Static <script src> tags, not document.write(): the preload scanner can
  // discover a literal src while the parser is still in the stylesheet, but
  // cannot see inside a document.write() string. The version therefore appears
  // in two places, so assert they agree rather than that a template is used.
  // Matches the call form (a template literal), not the prose above it, which
  // explains why document.write() is no longer used here.
  assert.doesNotMatch(source, /document\.write\(`/,
    "document.write hides these fetches from the preload scanner");
  const tag = source.match(/<script src="homie-custom\.js\?v=([^"]+)"><\/script>/);
  assert.ok(tag, "homie-custom.js must load from a static, versioned tag");
  assert.equal(tag[1], version, "homie-custom.js ?v= must match HOMIE_ASSET_VERSION");
  // v5: no config.js. Upstream's three runtime scripts build CONFIG, in
  // order, before homie-custom.js and the installDefaults() call that reads it.
  assert.doesNotMatch(source, /<script src="config\.js/);
  const order = ["homie-common.js", "homie-defaults.js", "config-runtime.js", "homie-custom.js?v=", "HOMIE_CUSTOM.installDefaults("]
    .map((needle) => source.indexOf(needle.startsWith("HOMIE") ? needle : `<script src="${needle}`));
  assert.ok(order.every((at) => at > -1), "every runtime script must be present");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "runtime scripts must load in dependency order");
});

test("Bladerunner (Goudy Bookletter 1911) is registered as the default font", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Catalogue entry: single weight (400 only — Goudy Bookletter 1911 has no
  // light/thin variant), serif generic fallback.
  assert.match(
    source,
    /\{ name: 'Goudy Bookletter 1911', weights: \[400\],\s*generic: 'serif' \}/,
  );

  // Registered as the default in both places that carry a literal fallback.
  assert.match(source, /dashFont:\s*'Goudy Bookletter 1911',/);
  assert.match(source, /dashFontWeight:\s*400,/);
  assert.match(source, /_settings\.dashFont\s*\|\| 'Goudy Bookletter 1911',/);
  assert.match(source, /_settings\.dashFontWeight \|\| 400/);

  // Settings panel radio: labeled "Bladerunner", wired to the real family name.
  assert.match(
    source,
    /onclick="applyFontSetting\('font','Goudy Bookletter 1911'\)">\s*<input type="radio" name="dashFont" value="Goudy Bookletter 1911"[^>]*>\s*<span class="startup-mode-label">Bladerunner<\/span>/,
  );
});

test("Overview C sidebar's Irrigation icon uses material-symbols:sprinkler-rounded, not the generic switch icon", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const fnStart = source.indexOf("function _sbIcon(ctrl)");
  const fnEnd = source.indexOf("\n  const hasPopup", fnStart);
  assert.ok(fnStart > -1 && fnEnd > fnStart, "_sbIcon must be found");
  const fnBody = source.slice(fnStart, fnEnd);

  assert.match(fnBody, /labelLower\.includes\("irrigation"\)/);
  // The fetched Iconify body for material-symbols:sprinkler-rounded, verified
  // against the live API rather than hand-drawn like its siblings.
  assert.match(fnBody, /M11 18H8q-\.425 0-\.712-\.288T7 17t\.288-\.712T8 16h8/);
  // Filled by design (Iconify's "sprinkler-rounded" is the Filled variant),
  // unlike the stroke-outline icons around it in the same map.
  assert.match(fnBody, /fill="currentColor" stroke="none"><path d="M11\.288/);
});

test("Overview C sidebar's Scenes icon uses the existing icons.scene star, not the domain fallback", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const fnStart = source.indexOf("function _sbIcon(ctrl)");
  const fnEnd = source.indexOf("\n  const hasPopup", fnStart);
  assert.ok(fnStart > -1 && fnEnd > fnStart, "_sbIcon must be found");
  const fnBody = source.slice(fnStart, fnEnd);

  // A scene chip has no top-level entity and its subGroups[].scenes[] isn't
  // the subEntities shape the generic domain lookup expects, so without this
  // override it would silently fall through to the "switch" icon.
  assert.match(fnBody, /if \(ctrl\.isSceneChip\) return icons\.scene;/);
  const overrideIndex = fnBody.indexOf("if (ctrl.isSceneChip)");
  const iconsIndex = fnBody.indexOf("const icons = {");
  assert.ok(iconsIndex > -1 && overrideIndex > iconsIndex, "override must come after icons is defined, not before (TDZ)");
});

test("sceneAffectedEntities reads live from the scene entity's own attributes, not config", () => {
  // Array.from: sceneAffectedEntities runs inside the vm sandbox, so it returns
  // a different-realm Array; deepEqual against a plain literal needs it
  // normalized first, same as loadConfig()'s results are elsewhere in this file.
  const scene = loadSceneToggle();
  assert.deepEqual(Array.from(scene.sceneAffectedEntities(["scene.bedroom_evening"])), []); // not in cache yet
  scene.setState("scene.bedroom_evening", "2026-08-12T00:00:00+00:00", {
    entity_id: ["light.bedroom_perimeter", "light.bedroom_diagonals", "light.hallway"],
  });
  assert.deepEqual(Array.from(scene.sceneAffectedEntities(["scene.bedroom_evening"])), [
    "light.bedroom_perimeter", "light.bedroom_diagonals", "light.hallway",
  ]);
});

test("sceneAffectedEntities unions and de-duplicates across multiple scenes (a grouped bubble)", () => {
  // Primary Suite Evening's real shape: two scenes that both touch light.hallway.
  const scene = loadSceneToggle();
  scene.setState("scene.bedroom_evening", "x", {
    entity_id: ["light.bedroom_perimeter", "light.hallway"],
  });
  scene.setState("scene.bathroom_evening", "x", {
    entity_id: ["light.bath_perimeter", "light.hallway"],
  });
  assert.deepEqual(
    Array.from(scene.sceneAffectedEntities(["scene.bedroom_evening", "scene.bathroom_evening"])),
    ["light.bedroom_perimeter", "light.hallway", "light.bath_perimeter"],
  );
});

test("sceneIsOn is any-on across a scene's affected entities, not all-on", () => {
  const scene = loadSceneToggle();
  scene.setState("scene.bedroom_evening", "x", {
    entity_id: ["light.bedroom_perimeter", "light.bedroom_diagonals"],
  });
  scene.setState("light.bedroom_perimeter", "off");
  scene.setState("light.bedroom_diagonals", "off");
  assert.equal(scene.sceneIsOn(["scene.bedroom_evening"]), false);

  scene.setState("light.bedroom_perimeter", "on"); // only one of two
  assert.equal(scene.sceneIsOn(["scene.bedroom_evening"]), true);
});

test("sceneIsOn over a grouped bubble is on if either underlying scene has anything on", () => {
  const scene = loadSceneToggle();
  scene.setState("scene.bedroom_evening", "x", { entity_id: ["light.bedroom_perimeter"] });
  scene.setState("scene.bathroom_evening", "x", { entity_id: ["light.bath_perimeter"] });
  scene.setState("light.bedroom_perimeter", "off");
  scene.setState("light.bath_perimeter", "off");
  assert.equal(scene.sceneIsOn(["scene.bedroom_evening", "scene.bathroom_evening"]), false);

  scene.setState("light.bath_perimeter", "on"); // only the bathroom side is on
  assert.equal(scene.sceneIsOn(["scene.bedroom_evening", "scene.bathroom_evening"]), true);
});

test("togglePopupScene activates the scene when off, and turns off every affected entity when on", async () => {
  // Off -> on: activates the real scene via homeassistant.turn_on (the generic
  // dispatcher, which forwards to scene.turn_on for a scene.* entity — HA scenes
  // have no turn_off action of their own).
  const off = loadSceneToggle();
  off.setState("scene.bedroom_evening", "x", { entity_id: ["light.bedroom_perimeter", "light.hallway"] });
  off.setState("light.bedroom_perimeter", "off");
  off.setState("light.hallway", "off");
  await off.toggle(["scene.bedroom_evening"], "psb-Bedroom-0");
  assert.equal(off.calls.length, 1);
  assert.equal(off.calls[0].domain, "homeassistant");
  assert.equal(off.calls[0].service, "turn_on");
  assert.deepEqual(Array.from(off.calls[0].data.entity_id), ["scene.bedroom_evening"]);
  assert.ok(off.classesOf("psb-Bedroom-0").has("on"), "bubble should show on optimistically after activating");

  // On -> off: turns off every entity the scene controls, not the scene itself
  // (there's nothing to turn a scene off) or just one of its entities.
  const on = loadSceneToggle();
  on.setState("scene.bedroom_evening", "x", { entity_id: ["light.bedroom_perimeter", "light.hallway"] });
  on.setState("light.bedroom_perimeter", "on");
  on.setState("light.hallway", "off"); // only one on is enough to read "on"
  await on.toggle(["scene.bedroom_evening"], "psb-Bedroom-0");
  // data.entity_id is built inside the vm sandbox (a different-realm Array),
  // so it's checked separately via Array.from rather than one deepEqual over
  // the whole call, same reason as the sceneAffectedEntities test above.
  assert.equal(on.calls.length, 3, "light turn_off, then the full-undo music stop");
  assert.equal(on.calls[0].domain, "homeassistant");
  assert.equal(on.calls[0].service, "turn_off");
  assert.deepEqual(Array.from(on.calls[0].data.entity_id), ["light.bedroom_perimeter", "light.hallway"]);
  assertFullUndoStopsMusic(on.calls, 1);
  assert.ok(!on.classesOf("psb-Bedroom-0").has("on"), "bubble should show off optimistically after clearing");
});

test("togglePopupScene on a grouped bubble activates every underlying scene in one call, and clears their de-duplicated union", async () => {
  // Off -> on: one homeassistant.turn_on call targeting both scenes at once,
  // not two separate calls — HA applies a multi-entity target to each entity
  // itself, whichever domain-specific turn_on it forwards to.
  const off = loadSceneToggle();
  off.setState("scene.bedroom_evening", "x", { entity_id: ["light.bedroom_perimeter", "light.hallway"] });
  off.setState("scene.bathroom_evening", "x", { entity_id: ["light.bath_perimeter", "light.hallway"] });
  off.setState("light.bedroom_perimeter", "off");
  off.setState("light.bath_perimeter", "off");
  off.setState("light.hallway", "off");
  await off.toggle(["scene.bedroom_evening", "scene.bathroom_evening"], "psb-PrimarySuite-0");
  assert.equal(off.calls.length, 1);
  assert.equal(off.calls[0].domain, "homeassistant");
  assert.equal(off.calls[0].service, "turn_on");
  assert.deepEqual(Array.from(off.calls[0].data.entity_id), ["scene.bedroom_evening", "scene.bathroom_evening"]);

  // On -> off: one homeassistant.turn_off call over the de-duplicated union —
  // light.hallway (shared by both scenes) appears once, not twice.
  const on = loadSceneToggle();
  on.setState("scene.bedroom_evening", "x", { entity_id: ["light.bedroom_perimeter", "light.hallway"] });
  on.setState("scene.bathroom_evening", "x", { entity_id: ["light.bath_perimeter", "light.hallway"] });
  on.setState("light.bedroom_perimeter", "on");
  on.setState("light.bath_perimeter", "off");
  on.setState("light.hallway", "on");
  await on.toggle(["scene.bedroom_evening", "scene.bathroom_evening"], "psb-PrimarySuite-0");
  assert.equal(on.calls.length, 3, "light turn_off, then the full-undo music stop");
  assert.equal(on.calls[0].domain, "homeassistant");
  assert.equal(on.calls[0].service, "turn_off");
  assert.deepEqual(
    Array.from(on.calls[0].data.entity_id),
    ["light.bedroom_perimeter", "light.hallway", "light.bath_perimeter"],
  );
  assertFullUndoStopsMusic(on.calls, 1);
});

test("sceneAffectedEntities treats a non-scene entity as self-affecting (Dinner's shape)", () => {
  // Dinner's bubble config lists the lights it turns on directly, not a
  // scene.* snapshot — there's no attributes.entity_id to expand, so each
  // entity is its own affected entity.
  const scene = loadSceneToggle();
  assert.deepEqual(
    Array.from(scene.sceneAffectedEntities(["light.kitchen_island", "light.dining_room_table"])),
    ["light.kitchen_island", "light.dining_room_table"],
  );
});

test("sceneIsOn over Dinner's light list is on if any of those lights is on, exactly like a scene", () => {
  const scene = loadSceneToggle();
  scene.setState("light.kitchen_island", "off");
  scene.setState("light.dining_room_table", "off");
  assert.equal(scene.sceneIsOn(["light.kitchen_island", "light.dining_room_table"]), false);

  scene.setState("light.dining_room_table", "on");
  assert.equal(scene.sceneIsOn(["light.kitchen_island", "light.dining_room_table"]), true);
});

test("sceneIsOn's allMustBeOn requires every affected entity on, not just one (Visitors' shape)", () => {
  // Visitors means "every light in the house," so any-on would light its
  // indicator the moment a single overlapping light comes on for any other
  // reason (Dinner, a manual switch) — allMustBeOn is what makes this
  // bubble's "on" actually mean what Visitors is supposed to mean.
  const scene = loadSceneToggle();
  scene.setState("light.a", "on");
  scene.setState("light.b", "off");
  assert.equal(scene.sceneIsOn(["light.a", "light.b"]), true, "default stays any-on for every other bubble");
  assert.equal(scene.sceneIsOn(["light.a", "light.b"], true), false, "one entity off is enough to read off");

  scene.setState("light.b", "on");
  assert.equal(scene.sceneIsOn(["light.a", "light.b"], true), true, "all on reads on");
});

test("sceneIsOn's allMustBeOn reads off for an empty affected-entity list, not vacuously on", () => {
  // Array.prototype.every() on an empty array is true — without the explicit
  // length guard in sceneIsOn, a scene with nothing left to check would read
  // "on" under allMustBeOn, the opposite of every other empty-state default
  // on this dashboard.
  const scene = loadSceneToggle();
  assert.equal(scene.sceneIsOn([], true), false);
});

test("togglePopupScene runs the activate entity when off, not the entities array, and leaves it alone when turning off", async () => {
  // Off -> on: Dinner's tap runs script.scene_dinner, not the lights directly —
  // turning the lights on wouldn't run the TV-off/music sequence the script does.
  const off = loadSceneToggle();
  off.setState("light.kitchen_island", "off");
  off.setState("light.dining_room_table", "off");
  await off.toggle(["light.kitchen_island", "light.dining_room_table"], "psb-Scenes-0", "script.scene_dinner");
  assert.equal(off.calls.length, 1);
  assert.equal(off.calls[0].domain, "homeassistant");
  assert.equal(off.calls[0].service, "turn_on");
  // A bare string, not a one-element array — haService already treats a plain
  // string as { entity_id: string }, same convention the TV chip's All Off uses.
  assert.equal(off.calls[0].data.entity_id, "script.scene_dinner");

  // On -> off: turns off exactly the lights, regardless of what `activate` is —
  // tapping off must not re-run or stop the script.
  const on = loadSceneToggle();
  on.setState("light.kitchen_island", "on");
  on.setState("light.dining_room_table", "off");
  await on.toggle(["light.kitchen_island", "light.dining_room_table"], "psb-Scenes-0", "script.scene_dinner");
  assert.equal(on.calls.length, 3, "light turn_off, then the full-undo music stop");
  assert.equal(on.calls[0].domain, "homeassistant");
  assert.equal(on.calls[0].service, "turn_off");
  assert.deepEqual(Array.from(on.calls[0].data.entity_id), ["light.kitchen_island", "light.dining_room_table"]);
  assertFullUndoStopsMusic(on.calls, 1);
});

test("togglePopupScene falls back to entities for the on-direction when activate is omitted", async () => {
  // Every scene.* bubble that predates `activate` doesn't pass a third arg —
  // confirm the default still targets `entities` itself, not undefined.
  const off = loadSceneToggle();
  off.setState("scene.bedroom_evening", "x", { entity_id: ["light.bedroom_perimeter"] });
  off.setState("light.bedroom_perimeter", "off");
  await off.toggle(["scene.bedroom_evening"], "psb-Bedroom-0");
  assert.deepEqual(Array.from(off.calls[0].data.entity_id), ["scene.bedroom_evening"]);
});

test("activateOnly keeps a bubble's glow but never lets it fire the off branch", async () => {
  // The All AirPlay bubble. Before the six audio zones had entities it carried
  // `entities: []`, which sceneIsOn() reads as off, so every tap activated.
  // Now that it has real switches to glow from, the off branch would become
  // live — homeassistant.turn_off on all six PLUS stopPopupMusic()'s
  // media_stop and Harmony off — and quietly convert a deliberate two-button
  // pair into a toggle. activateOnly is what stops that.
  const zones = [
    "switch.crestron_kitchen_audio",
    "switch.crestron_outdoor_kitchen_audio",
    "switch.crestron_master_bed_audio",
    "switch.crestron_master_bath_audio",
    "switch.crestron_studio_audio",
    "switch.crestron_courtyard_audio",
  ];
  const scene = loadSceneToggle();
  for (const zone of zones) scene.setState(zone, "on");

  // Every room on, so allMustBeOn reads this as on and the glow is real.
  assert.equal(scene.sceneIsOn(zones, true), true, "the bubble should be lit when every room is on");

  await scene.toggle(zones, "psb-Scenes-2", "script.all_rooms_airplay", true, true);

  assert.equal(scene.calls.length, 1, "an activateOnly tap must not turn anything off or stop music");
  assert.equal(scene.calls[0].service, "turn_on");
  assert.equal(scene.calls[0].data.entity_id, "script.all_rooms_airplay");
});

test("activateOnly is what makes the difference, not the entity list", async () => {
  // The same bubble without the flag: proves the off branch really would fire,
  // so the flag is load-bearing rather than decorative. Drop activateOnly from
  // config.js and this is the behaviour that ships.
  const zones = ["switch.crestron_kitchen_audio", "switch.crestron_studio_audio"];
  const scene = loadSceneToggle();
  for (const zone of zones) scene.setState(zone, "on");

  await scene.toggle(zones, "psb-Scenes-2", "script.all_rooms_airplay", true /* no activateOnly */);

  assert.equal(scene.calls[0].service, "turn_off", "without the flag this really does turn the rooms off");
  assertFullUndoStopsMusic(scene.calls, 1);
});

test("an activateOnly bubble flips its glow on after a tap, never off", async () => {
  // The optimistic flip has to follow what the tap did. Reusing the plain
  // `!wasOn` would show a lit bubble going dark at the moment it re-ran the
  // six-zone walk, which is the opposite of what happened.
  const zones = ["switch.crestron_kitchen_audio"];
  const scene = loadSceneToggle();
  scene.setState("switch.crestron_kitchen_audio", "on");

  await scene.toggle(zones, "psb-Scenes-2", "script.all_rooms_airplay", true, true);

  assert.ok(scene.classesOf("psb-Scenes-2").has("on"), "an activateOnly bubble went dark after activating");
});

test("togglePopupScene's allMustBeOn changes which direction a tap fires, not just the glow", async () => {
  // Same shape as Visitors: activate + allMustBeOn, one of two lights off.
  // Under any-on this would read "on" and tap-off would fire; allMustBeOn
  // means it reads "off" instead, so the tap must activate again, not clear.
  const scene = loadSceneToggle();
  scene.setState("light.a", "on");
  scene.setState("light.b", "off");
  await scene.toggle(["light.a", "light.b"], "psb-Scenes-1", "script.scene_visitors", true);
  assert.equal(scene.calls.length, 1, "activation only — allMustBeOn read this as off, not on");
  assert.equal(scene.calls[0].domain, "homeassistant");
  assert.equal(scene.calls[0].service, "turn_on");
  assert.equal(scene.calls[0].data.entity_id, "script.scene_visitors");
  assert.ok(scene.classesOf("psb-Scenes-1").has("on"), "optimistic flip still follows allMustBeOn's read of wasOn");
});

test("scene on-state (sceneIsOn) is shared by the popup bubble, refreshControls, the Overview C sidebar, and the live popup refresh", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Popup bubble render.
  const openStart = source.indexOf("async function openPopup(i)");
  const openEnd = source.indexOf("\n  // ── Determine card type from entity domain", openStart);
  assert.ok(openStart > -1 && openEnd > openStart, "openPopup must be found");
  assert.match(source.slice(openStart, openEnd), /const on = sceneIsOn\(sc\.entities, sc\.allMustBeOn\)/);

  // Bottom chip glow/count.
  const rcStart = source.indexOf("function refreshControls()");
  const rcEnd = source.indexOf("\nfunction refreshNotifications()", rcStart);
  assert.ok(rcStart > -1 && rcEnd > rcStart, "refreshControls must be found");
  assert.match(source.slice(rcStart, rcEnd), /activeCount = allScenes\.filter\(sc => sceneIsOn\(sc\.entities, sc\.allMustBeOn\)\)/);

  // Overview C sidebar glow.
  const sbStart = source.indexOf("function _refreshOv3SidebarControls()");
  const sbEnd = source.indexOf("\n/* Build/rebuild the entire purifier card", sbStart);
  assert.ok(sbStart > -1 && sbEnd > sbStart, "_refreshOv3SidebarControls must be found");
  assert.match(source.slice(sbStart, sbEnd), /flatMap\(g => g\.scenes \|\| \[\]\)\.some\(sc => sceneIsOn\(sc\.entities, sc\.allMustBeOn\)\)/);

  // Live popup refresh (only surface that doesn't reuse refreshControls' loop).
  const ropStart = source.indexOf("function refreshOpenScenePopup()");
  const ropEnd = source.indexOf("\n/**\n * isPopupOpen", ropStart);
  assert.ok(ropStart > -1 && ropEnd > ropStart, "refreshOpenScenePopup must be found");
  assert.match(source.slice(ropStart, ropEnd), /sceneIsOn\(sc\.entities, sc\.allMustBeOn\)/);

  // Called from the popup-open branch of refreshAllUI, not just defined.
  assert.match(source, /refreshOpenAcCards\(\);\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*refreshOpenScenePopup\(\);/);
});

// loadMusicToggle: musicStationIsOn/musicChipIsOn/togglePopupMusic against a fake
// stateCache and a fake bubble element, the same slice-real-source approach as
// loadSceneToggle above. Reuses the identical source slice — Scenes' and Music's
// helper/toggle functions sit adjacent in the real file — and just exposes the
// Music-specific globals instead.
function loadMusicToggle() {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const entityIsOnStart = source.indexOf("function entityIsOn(state, entity)");
  const entityIsOnSource = source.slice(entityIsOnStart, source.indexOf("}", entityIsOnStart) + 1);
  const helpersStart = source.indexOf("function sceneAffectedEntities(entities)");
  const helpersEnd = source.indexOf("function irrigationDisabledZones()");
  const helpersSource = source.slice(helpersStart, helpersEnd);
  const toggleStart = source.indexOf("async function togglePopupScene(entities, bubbleId, activate, allMustBeOn, activateOnly)");
  const toggleEnd = source.indexOf("\nconst DYNAMIC_PLAYLIST_ICON", toggleStart);
  const toggleSource = source.slice(toggleStart, toggleEnd);
  assert.ok(entityIsOnStart > -1 && helpersStart > -1 && helpersEnd > helpersStart && toggleStart > -1 && toggleEnd > toggleStart,
    "entityIsOn/musicStationIsOn/musicChipIsOn/togglePopupMusic must all be found");

  const stateCache = new Map();
  const calls = [];
  const classSets = new Map(); // bubbleId -> Set<string>
  const bubble = (id) => {
    if (!classSets.has(id)) classSets.set(id, new Set());
    const classes = classSets.get(id);
    return {
      offsetWidth: 0,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => { (force ?? !classes.has(c)) ? classes.add(c) : classes.delete(c); },
        contains: (c) => classes.has(c),
      },
    };
  };
  const context = {
    haGetCached: (id) => stateCache.get(id) ?? null,
    haService: async (domain, service, data) => { calls.push({ domain, service, data }); },
    haptic: () => {},
    document: { getElementById: bubble },
    setTimeout: () => {}, // fired-class removal not exercised by these tests
  };
  vm.createContext(context);
  vm.runInContext(
    `${entityIsOnSource}\n${helpersSource}\n${toggleSource}\n` +
      `globalThis.__toggle = togglePopupMusic;\n` +
      `globalThis.__stopAll = stopAllMusic;\n` +
      `globalThis.__stationIsOn = musicStationIsOn;\n` +
      `globalThis.__chipIsOn = musicChipIsOn;`,
    context,
  );
  return {
    toggle: context.__toggle,
    stopAll: context.__stopAll,
    stationIsOn: context.__stationIsOn,
    chipIsOn: context.__chipIsOn,
    setState: (id, state, attributes = {}) => stateCache.set(id, { state, attributes }),
    calls,
    classesOf: (id) => classSets.get(id) || new Set(),
  };
}

test("Overview C sidebar's Music icon uses the explicit icons.music override, not the media_player domain fallback", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const fnStart = source.indexOf("function _sbIcon(ctrl)");
  const fnEnd = source.indexOf("\n  const hasPopup", fnStart);
  assert.ok(fnStart > -1 && fnEnd > fnStart, "_sbIcon must be found");
  const fnBody = source.slice(fnStart, fnEnd);

  // A Music chip does have a top-level entity (media_player.crestron), but
  // "media_player" isn't a key in the generic icons map, so without this
  // override it would silently fall through to the generic default icon.
  assert.match(fnBody, /if \(ctrl\.isMusicChip\) return icons\.music;/);
  const overrideIndex = fnBody.indexOf("if (ctrl.isMusicChip)");
  const iconsIndex = fnBody.indexOf("const icons = {");
  assert.ok(iconsIndex > -1 && overrideIndex > iconsIndex, "override must come after icons is defined, not before (TDZ)");
});

test("musicStationIsOn requires both an exact media_content_id match and a playing state", () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "paused", { media_content_id: "library://radio/38" });
  assert.equal(music.stationIsOn("media_player.crestron", "library://radio/38"), false); // paused, not playing

  music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/1" });
  assert.equal(music.stationIsOn("media_player.crestron", "library://radio/38"), false); // wrong station

  music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/38" });
  assert.equal(music.stationIsOn("media_player.crestron", "library://radio/38"), true);
});

test("musicChipIsOn is on only when the target player is mid-playback of one of that chip's own configured stations", () => {
  const music = loadMusicToggle();
  const chip = {
    entity: "media_player.crestron",
    subGroups: [{ stations: [
      { uri: "library://radio/1", label: "Hiromi + more" },
      { uri: "library://radio/2", label: "80s 90s Radio" },
    ] }],
  };
  music.setState("media_player.crestron", "idle", {});
  assert.equal(music.chipIsOn(chip), false);

  // Playing something real, but not one of this chip's own presets — should
  // not glow, the same way an unrelated AirPlay session shouldn't light it up.
  music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/99" });
  assert.equal(music.chipIsOn(chip), false);

  music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/2" });
  assert.equal(music.chipIsOn(chip), true);
});

// loadDynamicPlaylistsSync: syncDynamicPlaylistsFromHA against a fake CONFIG
// and a fake fetch, the same slice-real-source approach as loadMusicToggle
// above.
function loadDynamicPlaylistsSync() {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("const DYNAMIC_PLAYLIST_ICON");
  const end = source.indexOf('document.addEventListener("DOMContentLoaded", () => { syncDynamicPlaylistsFromHA(); });');
  assert.ok(start > -1 && end > start, "DYNAMIC_PLAYLIST_ICON/syncDynamicPlaylistsFromHA must be found");
  const syncSource = source.slice(start, end);

  let fetchResponse = null; // { ok, json: async () => {...} } or a thrown Error
  const context = {
    CONFIG: null,
    BASE: "https://hass.ehlke.net",
    _haHeaders: () => ({ Authorization: "Bearer fake" }),
    fetch: async (url, opts) => {
      if (fetchResponse instanceof Error) throw fetchResponse;
      return fetchResponse;
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `${syncSource}\n` +
      `globalThis.__sync = syncDynamicPlaylistsFromHA;\n` +
      `globalThis.__icon = DYNAMIC_PLAYLIST_ICON;`,
    context,
  );
  return {
    sync: context.__sync,
    setConfig: (config) => { context.CONFIG = config; },
    setResponse: (ok, attributes) => { fetchResponse = { ok, json: async () => ({ attributes }) }; },
    setFetchError: (err) => { fetchResponse = err; },
    icon: context.__icon,
  };
}

function musicChipWithEmptyPlaylists() {
  return {
    isMusicChip: true,
    entity: "media_player.crestron",
    subGroups: [
      { label: "Favorites", stations: [{ uri: "library://radio/1", label: "Jazz: Hiromi" }] },
      // A browse row that carries the label the dynamic group used to have:
      // the sync must find its group by flag and leave this one alone.
      { label: "Playlists", browse: "playlists" },
      { label: "Jellyfin", dynamicPlaylists: true, stations: [] },
    ],
  };
}

test("syncDynamicPlaylistsFromHA replaces the Playlists subGroup with the sensor's current list", async () => {
  const sync = loadDynamicPlaylistsSync();
  const chip = musicChipWithEmptyPlaylists();
  sync.setConfig({ controls: [chip] });
  sync.setResponse(true, { playlists: [
    { uri: "library://playlist/10", label: "Alternative" },
    { uri: "library://playlist/12", label: "Focus" },
  ] });

  await sync.sync();

  // JSON round-trip: the mapped entries are built by a callback running
  // inside the vm context, so they carry that realm's Object prototype —
  // deepEqual against a plain literal needs both sides normalized first,
  // same as the CONFIG.uiDefaults comparison above.
  const playlistsGroup = chip.subGroups.find(g => g.label === "Jellyfin");
  assert.deepEqual(JSON.parse(JSON.stringify(playlistsGroup.stations)), [
    { uri: "library://playlist/10", label: "Alternative", mediaType: "playlist", icon: sync.icon },
    { uri: "library://playlist/12", label: "Focus", mediaType: "playlist", icon: sync.icon },
  ]);
  // Favorites is untouched by a Jellyfin-only sync, and so is the browse
  // row now labeled "Playlists", which must not grow a stations list.
  assert.deepEqual(chip.subGroups.find(g => g.label === "Favorites").stations,
    [{ uri: "library://radio/1", label: "Jazz: Hiromi" }]);
  assert.equal(chip.subGroups.find(g => g.label === "Playlists").stations, undefined);
});

test("syncDynamicPlaylistsFromHA leaves Playlists alone when the sensor fetch fails", async () => {
  const sync = loadDynamicPlaylistsSync();
  const chip = musicChipWithEmptyPlaylists();
  const playlistsGroup = chip.subGroups.find(g => g.label === "Jellyfin");
  playlistsGroup.stations = [{ uri: "library://playlist/10", label: "Alternative", mediaType: "playlist", icon: "old-icon" }];
  sync.setConfig({ controls: [chip] });
  sync.setResponse(false, {}); // 404, sensor doesn't exist yet

  await sync.sync();

  assert.deepEqual(playlistsGroup.stations,
    [{ uri: "library://playlist/10", label: "Alternative", mediaType: "playlist", icon: "old-icon" }]);
});

test("syncDynamicPlaylistsFromHA swallows a network error instead of throwing", async () => {
  const sync = loadDynamicPlaylistsSync();
  const chip = musicChipWithEmptyPlaylists();
  sync.setConfig({ controls: [chip] });
  sync.setFetchError(new Error("network unreachable"));

  await assert.doesNotReject(sync.sync());
  assert.deepEqual(chip.subGroups.find(g => g.label === "Jellyfin").stations, []);
});

test("syncDynamicPlaylistsFromHA no-ops when CONFIG has no Music chip", async () => {
  const sync = loadDynamicPlaylistsSync();
  sync.setConfig({ controls: [{ label: "Lights", subGroups: [] }] });
  sync.setResponse(true, { playlists: [{ uri: "library://playlist/10", label: "Alternative" }] });

  await assert.doesNotReject(sync.sync());
});

test("config.js no longer hand-maintains the Playlists list — it's populated at runtime", () => {
  const config = loadConfig();
  const musicChip = config.controls.find(c => c.isMusicChip);
  assert.ok(musicChip, "a Music chip must exist in CONFIG.controls");
  const playlistsGroup = musicChip.subGroups.find(g => g.dynamicPlaylists);
  assert.ok(playlistsGroup, "a dynamicPlaylists subGroup must exist");
  assert.equal(playlistsGroup.label, "Jellyfin");
  assert.equal(playlistsGroup.stations.length, 0);
});

// loadMediaBrowser: the real media browser block (open, back, load, and the
// two entry points added 2026-10-02) against a fake socket and a fake DOM.
// `reply` answers the most recent browse_media request.
function loadMediaBrowser() {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("let _mb = {");
  const end = source.indexOf("function _mbRender(", start);
  assert.ok(start > -1 && end > start, "the media browser block must be found");

  const els = {};
  const el = (id) => (els[id] ||= {
    textContent: "", innerHTML: "", style: {},
    classList: { _set: new Set(), add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); } },
  });
  const sent = [];
  const calls = []; // haService calls, in order, interleaved with nothing: see `order`
  const order = []; // "service:<domain>.<service>" and "ws:<type>" in the order they happened
  const stateCache = new Map();
  const playlistStarted = new Map();
  const playStart = source.indexOf("async function _mbPlay(");
  const playEnd = source.indexOf("\n}\n", playStart) + 3;
  const prepStart = source.indexOf("async function startPopupMusicPlayer(");
  const prepEnd = source.indexOf("\n}\n", prepStart) + 3;
  assert.ok(playStart > -1 && prepStart > -1, "_mbPlay and startPopupMusicPlayer must be found");
  const listeners = new Set();
  const ws = {
    readyState: 1,
    send: (raw) => { const m = JSON.parse(raw); sent.push(m); order.push(`ws:${m.service || m.type}`); },
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
  };
  let nextId = 0;
  const rendered = [];
  const context = {
    WebSocket: { OPEN: 1 },
    _ws: ws,
    _wsNextId: () => ++nextId,
    _activeMusicEntity: null,
    _musicEntities: () => ["media_player.carol_2"],
    activeControls: [],
    document: { getElementById: el },
    haptic: () => {},
    fmtLoading: () => "Loading",
    _mbRender: (entity, items) => rendered.push({ entity, items }),
    setTimeout: () => 0,
    clearTimeout: () => {},
    haGetCached: (id) => stateCache.get(id) ?? null,
    haService: async (domain, service, data) => { calls.push({ domain, service, data }); order.push(`service:${domain}.${service}`); },
    _lastPlaylistStarted: playlistStarted,
  };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)}\n${source.slice(prepStart, prepEnd)}\n${source.slice(playStart, playEnd)}\n` +
      `globalThis.__api = { openMediaBrowser, openMusicBrowse, mediaBrowserBack, _mbLoad, _mbPlay };`,
    context,
  );
  return {
    ...context.__api,
    context, sent, rendered, el, calls, order, playlistStarted,
    setState: (id, state) => stateCache.set(id, { state, attributes: {} }),
    reply: (result) => {
      const msg = { data: JSON.stringify({ id: sent.at(-1).id, success: true, result }) };
      for (const fn of [...listeners]) fn(msg);
    },
  };
}

const MUSIC_CHIP_FOR_BROWSE = {
  isMusicChip: true,
  entity: "media_player.crestron",
  subGroups: [
    { label: "Favorites", stations: [] },
    { label: "Radio Stations", browse: "radio" },
  ],
};

test("a Music chip browse row opens the media browser on its category, on the chip's own player", () => {
  const mb = loadMediaBrowser();
  mb.context.activeControls.push(MUSIC_CHIP_FOR_BROWSE);

  mb.openMusicBrowse(0, 1);

  assert.equal(mb.sent.length, 1);
  assert.equal(mb.sent[0].type, "media_player/browse_media");
  // The chip's entity, not the Now Playing source the browser defaults to.
  assert.equal(mb.sent[0].entity_id, "media_player.crestron");
  assert.equal(mb.sent[0].media_content_id, "radio");
  assert.equal(mb.sent[0].media_content_type, "music_assistant");

  // Music Assistant titles this node "Radio stations"; the row said
  // "Radio Stations", and the browser has to agree with the row.
  mb.reply({ title: "Radio stations", media_content_id: "", media_content_type: "music_assistant", children: [{ title: "Blues" }] });
  assert.equal(mb.el("mb-title").textContent, "Radio Stations");
  assert.equal(mb.el("mb-back-btn").style.display, "none", "the category is the top of this session");
  assert.equal(mb.rendered.at(-1).entity, "media_player.crestron");
  assert.equal(mb.rendered.at(-1).items.length, 1);
});

test("a Music chip row that is a bubble grid does not open the media browser", () => {
  const mb = loadMediaBrowser();
  mb.context.activeControls.push(MUSIC_CHIP_FOR_BROWSE);
  mb.openMusicBrowse(0, 0);
  mb.openMusicBrowse(0, 9);
  assert.equal(mb.sent.length, 0);
});

test("Back from inside a browse category returns to the category, never to the library root", () => {
  const mb = loadMediaBrowser();
  mb.context.activeControls.push(MUSIC_CHIP_FOR_BROWSE);
  mb.openMusicBrowse(0, 1);
  // The reply deliberately echoes back an empty id, as a root would: Back has
  // to re-request the id that was asked for, not the one that came back.
  mb.reply({ title: "Radio stations", media_content_id: "", media_content_type: "music_assistant", children: [] });

  mb._mbLoad("media_player.crestron", "library://radio/39", "radio", "Blues");
  mb.reply({ title: "Blues", media_content_id: "library://radio/39", media_content_type: "radio", children: [] });
  assert.equal(mb.el("mb-title").textContent, "Blues");
  assert.equal(mb.el("mb-back-btn").style.display, "");

  mb.mediaBrowserBack();

  assert.equal(mb.sent.at(-1).entity_id, "media_player.crestron");
  assert.equal(mb.sent.at(-1).media_content_id, "radio");
  assert.equal(mb.sent.at(-1).media_content_type, "music_assistant");
  mb.reply({ title: "Radio stations", media_content_id: "", media_content_type: "music_assistant", children: [] });
  assert.equal(mb.el("mb-title").textContent, "Radio Stations");
  assert.equal(mb.el("mb-back-btn").style.display, "none");
});

test("openMediaBrowser with no argument still browses the Now Playing source from the root", () => {
  const mb = loadMediaBrowser();
  mb.openMediaBrowser();
  assert.equal(mb.sent.length, 1);
  assert.equal(mb.sent[0].entity_id, "media_player.carol_2");
  assert.equal("media_content_id" in mb.sent[0], false);
  mb.reply({ title: "Music Assistant", children: [{ title: "Artists" }, { title: "Camera" }] });
  assert.equal(mb.el("mb-title").textContent, "Media Library");
  assert.equal(mb.rendered.at(-1).items.length, 2, "the Now Playing browser keeps its full root");
});

// loadAvPanel: the real A/V panel block against a fake DOM and a fake
// haService. Elements are created on first lookup, so a card's children exist
// as soon as the code asks for them.
function loadAvPanel() {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("let _avFreshTimer = null;");
  const end = source.indexOf("/* ─── MEDIA BROWSER ───", start);
  assert.ok(start > -1 && end > start, "the A/V panel block must be found");

  const els = {};
  const el = (id) => (els[id] ||= {
    textContent: "", innerHTML: "", style: {}, dataset: {}, value: "", disabled: false,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, on) { on ? this._set.add(c) : this._set.delete(c); },
    },
  });
  const calls = [];
  const stateCache = new Map();
  let release = null; // set `hold` to keep a service call open
  const api = { hold: false };
  const context = {
    activeControls: [{ label: "Lights" }, loadConfig().controls.find(c => c.action === "av")],
    document: { getElementById: el, activeElement: null },
    haptic: () => {},
    escapeHtml: (v) => String(v),
    HOMIE_CUSTOM: loadCustomizations(),
    haGetCached: (id) => stateCache.get(id) ?? null,
    haService: (domain, service, data) => {
      calls.push({ domain, service, data });
      return api.hold ? new Promise((r) => { release = r; }) : Promise.resolve();
    },
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
  };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)}\n` +
      `globalThis.__api = { openAvPanel, closeAvPanel, refreshOpenAvPanel, avTogglePower, avSelectSource, avVolumeInput, avSetVolume, avToggleMute, avRunAll };`,
    context,
  );
  return Object.assign(api, context.__api, {
    el, calls, context,
    release: () => release(),
    has: (id, cls) => el(id).classList._set.has(cls),
    set: (id, state, attributes = {}) => stateCache.set(id, { state, attributes }),
    // Zone 5 (Courtyard) on and read; every other zone as it is after a restart.
    seed() {
      for (const k of ["kitchen", "outdoor_kitchen", "master_bed", "master_bath", "studio", "courtyard"]) {
        const on = k === "courtyard";
        this.set(`switch.crestron_${k}_audio`, on ? "on" : "unknown");
        this.set(`select.crestron_${k}_source`, on ? "AirPlay" : "unknown", { options: ["iPod", "AirPlay", "Tuner 1"] });
        this.set(`number.crestron_${k}_volume`, on ? "85.0" : "unavailable", { min: 70, max: 100, step: 5 });
        this.set(`switch.crestron_${k}_mute`, on ? "off" : "unavailable");
      }
      this.set("binary_sensor.crestron_link_aads", "on");
      this.set("button.crestron_audio_refresh", "x", { oldest_read: null });
    },
  });
}

test("the A/V chip names the six audio zones and the Speakers dashboard's three actions", () => {
  const av = loadConfig().controls.find(c => c.action === "av").av;
  assert.deepEqual(
    Array.from(av.zones, z => z.label),
    ["Kitchen", "Outdoor Kitchen", "Master Bed", "Master Bath", "Studio", "Courtyard"],
  );
  for (const z of av.zones) {
    assert.match(z.power, /^switch\.crestron_\w+_audio$/);
    assert.match(z.source, /^select\.crestron_\w+_source$/);
    assert.match(z.volume, /^number\.crestron_\w+_volume$/);
    assert.match(z.mute, /^switch\.crestron_\w+_mute$/);
  }
  assert.equal(av.allOn, "script.all_rooms_airplay");
  assert.equal(av.allOff, "script.all_av_off");
  assert.equal(av.refresh, "button.crestron_audio_refresh");
  assert.equal(av.link, "binary_sensor.crestron_link_aads");
});

test("the A/V freshness line matches the Speakers dashboard's wording and thresholds", () => {
  const { avFreshnessText } = loadCustomizations();
  const now = Date.parse("2026-10-02T12:00:00Z");
  assert.equal(avFreshnessText(null, now), "Not all rooms have been read yet.");
  assert.equal(avFreshnessText("garbage", now), "Not all rooms have been read yet.");
  assert.equal(avFreshnessText("2026-10-02T11:59:00+00:00", now), "Read just now.");
  assert.equal(avFreshnessText("2026-10-02T11:50:00+00:00", now), "Oldest room read 10 min ago.");
  assert.equal(avFreshnessText("2026-10-02T09:30:00+00:00", now), "Oldest room read 2.5 h ago.");
});

test("the A/V panel opens with six cards painted from live state", () => {
  const av = loadAvPanel();
  av.seed();
  av.openAvPanel();
  assert.ok(av.has("av-overlay", "open"));
  assert.equal((av.el("av-zones").innerHTML.match(/class="av-zone"/g) || []).length, 6);
  assert.match(av.el("av-zones").innerHTML, /Outdoor Kitchen/);
  assert.equal(av.calls.length, 0, "opening the panel must not call a service");
  assert.equal(av.el("av-link").textContent, "AADS connected");
  assert.match(av.el("av-fresh").textContent, /^Not all rooms have been read yet\./);

  // Courtyard: on, AirPlay, 85%, not muted.
  assert.ok(av.has("av-zone-5", "on"));
  assert.ok(av.has("av-power-5", "active"));
  assert.equal(av.el("av-source-5").value, "AirPlay");
  assert.match(av.el("av-source-5").innerHTML, /Tuner 1/);
  assert.equal(av.el("av-vol-5").value, 85);
  assert.equal(av.el("av-vol-5").min, 70);
  assert.equal(av.el("av-vol-fill-5").style.width, "50%");
  assert.equal(av.el("av-vol-label-5").textContent, "85%");
  assert.equal(av.el("av-vol-5").disabled, false);
  assert.equal(av.el("av-mute-5").disabled, false);

  // Kitchen: unread. Volume and mute are dead, power and source stay live.
  assert.ok(!av.has("av-zone-0", "on"));
  assert.equal(av.el("av-source-0").value, "");
  assert.equal(av.el("av-source-0").disabled, false);
  assert.equal(av.el("av-vol-0").disabled, true);
  assert.equal(av.el("av-mute-0").disabled, true);
});

test("the A/V panel reports a dropped AADS link", () => {
  const av = loadAvPanel();
  av.seed();
  av.set("binary_sensor.crestron_link_aads", "off");
  av.openAvPanel();
  assert.equal(av.el("av-link").textContent, "AADS disconnected");
  assert.ok(av.has("av-link", "down"));
});

test("a closed A/V panel is not repainted", () => {
  const av = loadAvPanel();
  av.seed();
  av.refreshOpenAvPanel();
  assert.equal(av.el("av-link").textContent, "");
});

test("A/V zone controls call the entity services the Speakers dashboard does", async () => {
  const av = loadAvPanel();
  av.seed();
  av.openAvPanel();
  await av.avTogglePower(5);
  await av.avTogglePower(0);
  await av.avSelectSource(0, "Tuner 1");
  await av.avSetVolume(5, "90");
  await av.avToggleMute(5);
  await av.avToggleMute(0); // unavailable: must send nothing
  assert.deepEqual(JSON.parse(JSON.stringify(av.calls)), [
    { domain: "switch", service: "turn_off", data: { entity_id: "switch.crestron_courtyard_audio" } },
    { domain: "switch", service: "turn_on", data: { entity_id: "switch.crestron_kitchen_audio" } },
    { domain: "select", service: "select_option", data: { entity_id: "select.crestron_kitchen_source", option: "Tuner 1" } },
    { domain: "number", service: "set_value", data: { entity_id: "number.crestron_courtyard_volume", value: 90 } },
    { domain: "switch", service: "turn_on", data: { entity_id: "switch.crestron_courtyard_mute" } },
  ]);
});

test("All AirPlay, All Off and Refresh wait for the work to finish", async () => {
  const av = loadAvPanel();
  av.seed();
  av.openAvPanel();
  av.hold = true;
  const running = av.avRunAll("allOn");
  assert.ok(av.has("av-btn-allOn", "busy"));
  av.avRunAll("allOn"); // a second tap while busy sends nothing
  assert.equal(av.calls.length, 1);
  av.release();
  await running;
  assert.ok(!av.has("av-btn-allOn", "busy"));
  av.hold = false;
  await av.avRunAll("allOff");
  await av.avRunAll("refresh");
  assert.deepEqual(JSON.parse(JSON.stringify(av.calls)), [
    { domain: "script", service: "all_rooms_airplay", data: {} },
    { domain: "script", service: "all_av_off", data: {} },
    { domain: "button", service: "press", data: { entity_id: "button.crestron_audio_refresh" } },
  ]);
});

test("a state update does not move a volume slider that is being dragged", async () => {
  const av = loadAvPanel();
  av.seed();
  av.openAvPanel();
  av.el("av-vol-5").value = 95;
  av.avVolumeInput(5, "95");
  assert.equal(av.el("av-vol-label-5").textContent, "95%");
  av.refreshOpenAvPanel(); // cache still says 85
  assert.equal(av.el("av-vol-5").value, 95);
  assert.equal(av.el("av-vol-label-5").textContent, "95%");
  await av.avSetVolume(5, "95");
  assert.equal(av.el("av-vol-5").value, 85, "after release the slider follows Home Assistant again");
});

test("playing from a Music chip browse row starts Harmony and the idle volume before it plays", async () => {
  const mb = loadMediaBrowser();
  mb.context.activeControls.push(MUSIC_CHIP_FOR_BROWSE);
  mb.setState("media_player.crestron", "idle");
  // A Jellyfin bubble played earlier: its marker must not survive an album.
  mb.playlistStarted.set("media_player.crestron", "library://playlist/10");
  mb.openMusicBrowse(0, 1);
  mb.order.length = 0;

  await mb._mbPlay("media_player.crestron", "library://album/7", "album");

  assert.deepEqual(mb.order, [
    "service:remote.turn_on",
    "service:media_player.volume_set",
    "service:media_player.shuffle_set",
    "ws:play_media",
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(mb.calls)), [
    { domain: "remote", service: "turn_on", data: { entity_id: "remote.harmony_hub", activity: "Airplay" } },
    { domain: "media_player", service: "volume_set", data: { entity_id: "media_player.crestron", volume_level: 0.4 } },
    { domain: "media_player", service: "shuffle_set", data: { entity_id: "media_player.crestron", shuffle: false } },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(mb.sent.at(-1).service_data)),
    { entity_id: "media_player.crestron", media_content_id: "library://album/7", media_content_type: "album" });
  assert.equal(mb.playlistStarted.has("media_player.crestron"), false);
  assert.equal(mb.el("media-browser-overlay").classList._set.has("open"), false);
});

test("playing from a browse row leaves the volume alone when the player is already playing", async () => {
  const mb = loadMediaBrowser();
  mb.context.activeControls.push(MUSIC_CHIP_FOR_BROWSE);
  mb.setState("media_player.crestron", "playing");
  mb.openMusicBrowse(0, 1);
  await mb._mbPlay("media_player.crestron", "library://album/7", "album");
  assert.deepEqual(mb.calls.map(c => c.service), ["turn_on", "shuffle_set"]);
});

test("playing from a browse row does nothing at all when the player is unavailable", async () => {
  for (const state of ["unavailable", null]) {
    const mb = loadMediaBrowser();
    mb.context.activeControls.push(MUSIC_CHIP_FOR_BROWSE);
    if (state) mb.setState("media_player.crestron", state);
    mb.openMusicBrowse(0, 1);
    const before = mb.sent.length;
    await mb._mbPlay("media_player.crestron", "library://album/7", "album");
    assert.equal(mb.calls.length, 0, "Harmony must not start for a play that cannot happen");
    assert.equal(mb.sent.length, before);
  }
});

test("playing from the Now Playing browser never touches Harmony, volume or shuffle", async () => {
  const mb = loadMediaBrowser();
  mb.context.activeControls.push(MUSIC_CHIP_FOR_BROWSE);
  // Open from the chip first, then from Now Playing: the flag must not stick.
  mb.openMusicBrowse(0, 1);
  mb.openMediaBrowser();
  await mb._mbPlay("media_player.carol_2", "library://album/7", "album");
  assert.equal(mb.calls.length, 0);
  assert.equal(mb.sent.at(-1).service, "play_media");
  assert.equal(mb.sent.at(-1).service_data.entity_id, "media_player.carol_2");
});

test("togglePopupMusic plays and resets volume to 40% when the player was idle", async () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "idle", {});
  await music.toggle("media_player.crestron", "library://radio/38", "pmb-0-4");
  assert.equal(music.calls.length, 4);
  assert.equal(music.calls[0].domain, "remote");
  assert.equal(music.calls[0].service, "turn_on");
  assert.equal(music.calls[0].data.entity_id, "remote.harmony_hub");
  assert.equal(music.calls[0].data.activity, "Airplay");
  assert.equal(music.calls[1].domain, "media_player");
  assert.equal(music.calls[1].service, "volume_set");
  assert.equal(music.calls[1].data.entity_id, "media_player.crestron");
  assert.equal(music.calls[1].data.volume_level, 0.4);
  assert.equal(music.calls[2].domain, "media_player");
  assert.equal(music.calls[2].service, "shuffle_set");
  assert.equal(music.calls[2].data.shuffle, false, "radio always plays unshuffled");
  assert.equal(music.calls[3].domain, "music_assistant");
  assert.equal(music.calls[3].service, "play_media");
  assert.equal(music.calls[3].data.entity_id, "media_player.crestron");
  assert.equal(music.calls[3].data.media_id, "library://radio/38");
  assert.equal(music.calls[3].data.media_type, "radio");
  assert.ok(music.classesOf("pmb-0-4").has("on"), "bubble should show on optimistically after playing");
});

test("togglePopupMusic sends the bubble's own mediaType through to play_media, defaulting to radio when omitted", async () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "idle", {});
  await music.toggle("media_player.crestron", "library://playlist/10", "pmb-1-0", "playlist");
  assert.equal(music.calls[3].domain, "music_assistant");
  assert.equal(music.calls[3].service, "play_media");
  assert.equal(music.calls[3].data.media_id, "library://playlist/10");
  assert.equal(music.calls[3].data.media_type, "playlist");
  assert.ok(music.classesOf("pmb-1-0").has("on"));
});

test("togglePopupMusic always shuffles a Playlists bubble and never a Stations bubble", async () => {
  // Verified live 2026-08-26: media_player.shuffle_set(true) called before
  // music_assistant.play_media survives into the new queue and changes which
  // track plays first, so it must run before play_media, not after.
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "idle", {});
  await music.toggle("media_player.crestron", "library://playlist/10", "pmb-1-0", "playlist");
  const shuffleCall = music.calls.find((c) => c.service === "shuffle_set");
  assert.equal(shuffleCall.data.shuffle, true);
  assert.ok(
    music.calls.indexOf(shuffleCall) < music.calls.findIndex((c) => c.service === "play_media"),
    "shuffle must be set before play_media, not after",
  );
});

test("togglePopupMusic tracks a playing playlist's on-state separately, since media_content_id becomes a track URI once it actually plays", async () => {
  // Real bug, caught live 2026-08-26 driving the deployed Alternative
  // bubble: MA rewrites media_content_id to the currently-playing track's
  // own URI (e.g. library://track/851) the instant a playlist starts, never
  // the playlist's own URI. A naive media_content_id === uri check (radio's
  // check, correct for radio) would never read a playing playlist as "on",
  // and worse, tapping the bubble again would restart it instead of
  // stopping it, since wasOn would always be false.
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "idle", {});
  await music.toggle("media_player.crestron", "library://playlist/10", "pmb-1-0", "playlist");
  assert.equal(music.calls.length, 4);
  assert.equal(music.calls[3].data.media_id, "library://playlist/10");
  assert.equal(music.calls[3].data.media_type, "playlist");
  assert.ok(music.classesOf("pmb-1-0").has("on"));

  // Simulate exactly what MA does live: media_content_id now names a track,
  // not the playlist.
  music.setState("media_player.crestron", "playing", { media_content_id: "library://track/851" });
  assert.equal(
    music.stationIsOn("media_player.crestron", "library://playlist/10"),
    true,
    "must still read on via the optimistic tracker; a media_content_id match can never succeed for a playing playlist",
  );

  // Tapping the same bubble again must stop it, not restart it.
  await music.toggle("media_player.crestron", "library://playlist/10", "pmb-1-0", "playlist");
  assert.equal(music.calls.length, 6);
  assert.equal(music.calls[4].domain, "media_player");
  assert.equal(music.calls[4].service, "media_stop");
  assert.equal(music.calls[5].domain, "remote");
  assert.equal(music.calls[5].service, "turn_off");
  assert.ok(!music.classesOf("pmb-1-0").has("on"));
  assert.equal(
    music.stationIsOn("media_player.crestron", "library://playlist/10"),
    false,
    "the optimistic tracker must clear on stop, not just the bubble's own CSS class",
  );
});

test("togglePopupMusic clears a stale playlist on-marker when a Stations bubble takes over the player", async () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "idle", {});
  await music.toggle("media_player.crestron", "library://playlist/10", "pmb-1-0", "playlist");
  music.setState("media_player.crestron", "playing", { media_content_id: "library://track/851" });
  assert.equal(music.stationIsOn("media_player.crestron", "library://playlist/10"), true);

  // Switching to a station bubble while the playlist is "on" must not leave
  // the playlist marked on too: only one bubble can be on at a time.
  await music.toggle("media_player.crestron", "library://radio/1", "pmb-0-0");
  music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/1" });
  assert.equal(music.stationIsOn("media_player.crestron", "library://playlist/10"), false);
  assert.equal(music.stationIsOn("media_player.crestron", "library://radio/1"), true);
});

test("togglePopupMusic hot-switches straight to a new station without touching volume when already playing", async () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/1" });
  await music.toggle("media_player.crestron", "library://radio/38", "pmb-0-4");
  assert.equal(music.calls.length, 3); // no volume_set call this time
  assert.equal(music.calls[0].domain, "remote");
  assert.equal(music.calls[0].service, "turn_on");
  assert.equal(music.calls[0].data.entity_id, "remote.harmony_hub");
  assert.equal(music.calls[0].data.activity, "Airplay");
  assert.equal(music.calls[1].domain, "media_player");
  assert.equal(music.calls[1].service, "shuffle_set");
  assert.equal(music.calls[1].data.shuffle, false);
  assert.equal(music.calls[2].domain, "music_assistant");
  assert.equal(music.calls[2].service, "play_media");
  assert.equal(music.calls[2].data.media_id, "library://radio/38");
});

test("togglePopupMusic stops playback and turns off Harmony when tapping the currently-active station's own bubble", () => {
  return (async () => {
    const music = loadMusicToggle();
    music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/38" });
    await music.toggle("media_player.crestron", "library://radio/38", "pmb-0-4");
    assert.equal(music.calls.length, 2);
    assert.equal(music.calls[0].domain, "media_player");
    assert.equal(music.calls[0].service, "media_stop");
    assert.equal(music.calls[0].data.entity_id, "media_player.crestron");
    assert.equal(music.calls[1].domain, "remote");
    assert.equal(music.calls[1].service, "turn_off");
    assert.equal(music.calls[1].data.entity_id, "remote.harmony_hub");
    assert.ok(!music.classesOf("pmb-0-4").has("on"), "bubble should show off optimistically after stopping");
  })();
});

test("togglePopupMusic does nothing and claims nothing when the target player is unavailable", async () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "unavailable", {});
  await music.toggle("media_player.crestron", "library://radio/1", "pmb-0-0");
  assert.equal(music.calls.length, 0, "no service call can do anything useful against an unreachable player");
  assert.ok(!music.classesOf("pmb-0-0").has("on"), "must not flash on for an action that had no chance of working");
});

test("togglePopupMusic treats a never-cached target the same as unavailable (no calls, no optimistic on)", async () => {
  const music = loadMusicToggle();
  // No music.setState() call at all — haGetCached() returns null, same as
  // an entity HA hasn't sent a state for yet.
  await music.toggle("media_player.crestron", "library://radio/1", "pmb-0-0");
  assert.equal(music.calls.length, 0);
  assert.ok(!music.classesOf("pmb-0-0").has("on"));
});

test("stopAllMusic stops playback and turns off Harmony, the same sequence tapping the active bubble runs", async () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "playing", { media_content_id: "library://radio/38" });
  await music.stopAll("media_player.crestron");
  assert.equal(music.calls.length, 2);
  assert.equal(music.calls[0].domain, "media_player");
  assert.equal(music.calls[0].service, "media_stop");
  assert.equal(music.calls[0].data.entity_id, "media_player.crestron");
  assert.equal(music.calls[1].domain, "remote");
  assert.equal(music.calls[1].service, "turn_off");
  assert.equal(music.calls[1].data.entity_id, "remote.harmony_hub");
});

test("stopAllMusic clears a playing playlist's on-marker too, not just a station's live state", async () => {
  // The whole point of "All Off" is not needing to know which bubble is
  // playing. A playlist's on-state lives only in _lastPlaylistStarted (see
  // musicStationIsOn's own comment), so stopAllMusic must clear that map
  // the same way stopPopupMusic already does for togglePopupMusic's own
  // off branch, or a stopped playlist would keep reading as on.
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "idle", {});
  await music.toggle("media_player.crestron", "library://playlist/10", "pmb-1-0", "playlist");
  music.setState("media_player.crestron", "playing", { media_content_id: "library://track/851" });
  assert.equal(music.stationIsOn("media_player.crestron", "library://playlist/10"), true);

  await music.stopAll("media_player.crestron");
  music.setState("media_player.crestron", "idle", {});
  assert.equal(music.stationIsOn("media_player.crestron", "library://playlist/10"), false);
});

test("stopAllMusic does nothing when the target player is unavailable", async () => {
  const music = loadMusicToggle();
  music.setState("media_player.crestron", "unavailable", {});
  await music.stopAll("media_player.crestron");
  assert.equal(music.calls.length, 0, "no service call can do anything useful against an unreachable player");
});

test("stopAllMusic treats a never-cached target the same as unavailable (no calls)", async () => {
  const music = loadMusicToggle();
  // No music.setState() call at all — haGetCached() returns null.
  await music.stopAll("media_player.crestron");
  assert.equal(music.calls.length, 0);
});

test("refreshOpenMusicPopup marks a station's bubble disabled, and never on, while its player is unavailable", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const ropStart = source.indexOf("function refreshOpenMusicPopup()");
  const ropEnd = source.indexOf("\n/**\n * isPopupOpen", ropStart);
  assert.ok(ropStart > -1 && ropEnd > ropStart, "refreshOpenMusicPopup must be found");
  const body = source.slice(ropStart, ropEnd);
  assert.match(body, /state\s*===\s*["']unavailable["']/, "must actually check for unavailable, not just re-derive on/off");
  assert.match(body, /classList\.toggle\(["']disabled["']/, "must surface it as a class, same idiom as _refreshOv3Garden's isDisabled");
});

test("the Music chip's initial bubble render also marks a station disabled at build time, not just on the next refresh tick", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  // Music bubbles render inside toggleRoomAccordion()'s isMusicControl branch
  // now (the accordion generalization), not a bespoke block in openPopup.
  const traStart = source.indexOf("async function toggleRoomAccordion(roomId, ctrlIdx, startIdx, count, gIdx)");
  const traEnd = source.indexOf("\n/**\n * togglePopupScene", traStart);
  assert.ok(traStart > -1 && traEnd > traStart, "toggleRoomAccordion must be found");
  const musicBlockStart = source.indexOf("isMusicControl) {", traStart);
  assert.ok(musicBlockStart > -1 && musicBlockStart < traEnd, "Music bubble render branch must be found inside toggleRoomAccordion");
  const musicBlock = source.slice(musicBlockStart, traEnd);
  assert.match(musicBlock, /state\s*===\s*["']unavailable["']/, "initial render must know about unavailable, not just musicStationIsOn's on/off");
  assert.match(musicBlock, /disabled/, "must actually emit the disabled class into the built HTML");
});

test("disabled Music bubble styling reuses the app's existing muted-red 'can't use this' language, not a new color", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.match(cssDeclarations(source, ".popup-scene-icon.disabled"), /255,\s*82,\s*82/, "same red as .popup-item.disabled / .ov3-garden-irr-btn.disabled");
});

test("openPopup's accordion appends an All Off row for the Music chip only, calling stopAllMusic", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const openStart = source.indexOf("async function openPopup(i)");
  const openEnd = source.indexOf("// ── Flat list or noRoomGrouping subGroups", openStart);
  assert.ok(openStart > -1 && openEnd > openStart, "openPopup's accordion block must be found");
  const accordionBlock = source.slice(openStart, openEnd);

  // Gated on isMusicControl, not emitted unconditionally into every
  // accordion chip's row list (Lights/Climate/Covers/Purifier have nothing
  // analogous to stop).
  const gateIndex = accordionBlock.indexOf("if (isMusicControl) {");
  assert.ok(gateIndex > -1, "All Off row must be gated behind isMusicControl");
  const rowBlock = accordionBlock.slice(gateIndex);
  assert.match(rowBlock, /popup-room-row--off/);
  assert.match(rowBlock, /onclick="stopAllMusic\('\$\{escapeHtml\(c\.entity\)\}'\)"/);
  assert.match(rowBlock, />All Off</);
});

test("music on-state (musicStationIsOn/musicChipIsOn) is shared by the popup bubble, refreshControls, the Overview C sidebar, and the live popup refresh", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Popup bubble render, now toggleRoomAccordion()'s isMusicControl branch.
  const traStart = source.indexOf("async function toggleRoomAccordion(roomId, ctrlIdx, startIdx, count, gIdx)");
  const traEnd = source.indexOf("\n/**\n * togglePopupScene", traStart);
  assert.ok(traStart > -1 && traEnd > traStart, "toggleRoomAccordion must be found");
  assert.match(source.slice(traStart, traEnd), /const on = !disabled && musicStationIsOn\(c\.entity, s\.uri\)/);

  // Bottom chip glow (no count badge, see the config comment).
  const rcStart = source.indexOf("function refreshControls()");
  const rcEnd = source.indexOf("\nfunction refreshNotifications()", rcStart);
  assert.ok(rcStart > -1 && rcEnd > rcStart, "refreshControls must be found");
  assert.match(source.slice(rcStart, rcEnd), /isOn = musicChipIsOn\(c\)/);

  // Overview C sidebar glow.
  const sbStart = source.indexOf("function _refreshOv3SidebarControls()");
  const sbEnd = source.indexOf("\n/* Build/rebuild the entire purifier card", sbStart);
  assert.ok(sbStart > -1 && sbEnd > sbStart, "_refreshOv3SidebarControls must be found");
  assert.match(source.slice(sbStart, sbEnd), /musicChipIsOn\(c\)/);

  // Live popup refresh (only surface that doesn't reuse refreshControls' loop).
  const ropStart = source.indexOf("function refreshOpenMusicPopup()");
  const ropEnd = source.indexOf("\n/**\n * isPopupOpen", ropStart);
  assert.ok(ropStart > -1 && ropEnd > ropStart, "refreshOpenMusicPopup must be found");
  assert.match(source.slice(ropStart, ropEnd), /musicStationIsOn\(c\.entity, st\.uri\)/);

  // Called from the popup-open branch of refreshAllUI, not just defined.
  const rauStart = source.indexOf("function refreshAllUI()");
  const rauEnd = source.indexOf("\n/**\n * refreshOpenAcCards", rauStart);
  assert.ok(rauStart > -1 && rauEnd > rauStart, "refreshAllUI must be found");
  assert.match(source.slice(rauStart, rauEnd), /refreshOpenScenePopup\(\);[\s\S]*refreshOpenMusicPopup\(\);/);
});

test("Overview C sidebar pins Settings, Modes, and Security; everything else is the dynamic list", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  for (const id of ["ov3-settings-btn", "ov3-mode-btn", "ov3-security-btn"]) {
    assert.ok(elements.has(id), `.ov3-sidebar must pin #${id}`);
    assert.equal(elements.get(id).className, "ov3-sb-btn");
  }
  assert.equal(elements.get("ov3-security-btn").onclick, elements.get("security-btn").onclick);

  // No pinned Pet Stats button (this house will never have smart pet
  // devices), and no pinned Lights button either — Lights comes from the
  // dynamic list now, same as Climate/A-V/Irrigation.
  assert.ok(!elements.has("ov3-pet-btn"));
  assert.ok(!elements.has("ov3-lights-btn"));

  // The dynamic per-CONFIG.controls list is back.
  assert.ok(elements.has("ov3-sb-controls"));
  assert.match(source, /function _buildOv3SidebarControls\(\)/);
  assert.match(source, /function _refreshOv3SidebarControls\(\)/);
  assert.match(source, /\n\s*_buildOv3SidebarControls\(\);/); // called from _ensureOv3Built
  assert.match(source, /\n\s*_refreshOv3SidebarControls\(\);/); // called from _refreshOv3

  // Chrome is untouched.
  assert.match(cssDeclarations(source, ".ov3-sb-btn"), /border-radius:\s*12px/);
});

test("Escape key's overlay-closing handler calls only functions that actually exist", () => {
  // Found live while verifying issue #24: the security-overlay branch called
  // closeSecurity(), which was never defined -- the real function is
  // closeSecurityOverlay(). Invisible while the button was disabled
  // (showAlarmNotConfigured() never opened the overlay to begin with), it
  // threw a ReferenceError the instant Escape was pressed with the popup
  // open, once openSecurity() started opening it for real. Fixed alongside
  // the rest of the Alarmo wiring; this test guards every branch of the
  // handler generically so the same class of typo can't recur unnoticed.
  // Upstream v4.3.0's full-screen Alarm page then defined closeSecurity()
  // for real and kept closeSecurityOverlay() as a wrapper, so the branch
  // calls closeSecurity() again, now that it exists.
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const handlerStart = source.indexOf("document.addEventListener('keydown', e => {");
  const handlerEnd = source.indexOf("\n});", handlerStart);
  assert.ok(handlerStart > -1 && handlerEnd > handlerStart, "the overlay-closing Escape handler must be found");
  const handlerBody = source.slice(handlerStart, handlerEnd);

  const calledFns = [...handlerBody.matchAll(/\b(close\w+)\(\)/g)].map((m) => m[1]);
  assert.ok(calledFns.length >= 10, "expected the handler to close many overlays, found too few to be the right block");
  for (const fn of calledFns) {
    // Definitions in this file take either shape: a plain declaration
    // (function closePopup() {...}) or a window.-scoped assignment
    // (window.closeClock = function() {...}, closeClock defined inline
    // inside the clock IIFE) -- accept either.
    assert.match(
      source,
      new RegExp(`function ${fn}\\(|(?:window\\.)?${fn}\\s*=\\s*function`),
      `${fn}() is called from the Escape handler but never defined`,
    );
  }
  assert.ok(calledFns.includes("closeSecurity"), "security-overlay branch must call closeSecurity()");
});

test("Security buttons open the real Alarmo popup, not the retired not-configured alert", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  // Both topbar entry points call the upstream openSecurity(), restored now
  // that Alarmo is wired up (issue #24). showAlarmNotConfigured() was this
  // fork's own override for when there was nothing to configure; it's gone.
  assert.equal(elements.get("security-btn").onclick, "openSecurity()");
  assert.equal(elements.get("ov3-security-btn").onclick, "openSecurity()");
  assert.doesNotMatch(source, /showAlarmNotConfigured/);
});

test("alarmAction() and the Overview C status sync resolve against the same configured entity", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // The buttons act on CONFIG.alarmEntity (ALARM_ENTITY in config.js).
  const alarmActionStart = source.indexOf("function alarmAction(service)");
  const alarmActionEnd = source.indexOf("\n/* ─── SECURITY ACTIONS", alarmActionStart);
  assert.ok(alarmActionStart > -1 && alarmActionEnd > alarmActionStart, "alarmAction must be found");
  assert.match(source.slice(alarmActionStart, alarmActionEnd), /entity_id:\s*CONFIG\.alarmEntity/);

  // _refreshOv3's status sync falls back to the same key rather than trusting
  // CONFIG.alarm.entity to be kept in sync by convention -- the fix this PRD
  // preferred over just setting both config keys (issue #24).
  const refreshStart = source.indexOf("function _refreshOv3()");
  const refreshEnd = source.indexOf("\n/* ─── FONT PICKER", refreshStart);
  assert.ok(refreshStart > -1 && refreshEnd > refreshStart, "_refreshOv3 must be found");
  const refreshBody = source.slice(refreshStart, refreshEnd);
  assert.match(
    refreshBody,
    /const alarmEntityId = \(CONFIG\.alarm && CONFIG\.alarm\.entity\) \|\| CONFIG\.alarmEntity;/,
  );
  assert.match(refreshBody, /haGetCached\(alarmEntityId\)/);
});

test("Overview C's dynamic sidebar controls are unfiltered: Climate and Irrigation get buttons too", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const fnStart = source.indexOf("function _buildOv3SidebarControls()");
  const fnEnd = source.indexOf("\n/* Refresh sidebar control button", fnStart);
  assert.ok(fnStart > -1 && fnEnd > fnStart, "_buildOv3SidebarControls must be found");
  const fnBody = source.slice(fnStart, fnEnd);

  // Deliberately no filter: an earlier version excluded Irrigation and the
  // climate/fan domains. Removed on purpose — accepted duplicate click paths
  // into Irrigation and Climate, which already have their own full cards.
  assert.doesNotMatch(fnBody, /c\.label !== ["']Irrigation["']/);
  assert.doesNotMatch(fnBody, /_sbDomain/);
  assert.match(fnBody, /activeControls\.map\(/);
});

test("climateIsActive() is a shared, module-scope check of hvac_action, not just state !== \"off\"", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const fnStart = source.indexOf("function climateIsActive(entity)");
  assert.ok(fnStart > -1, "climateIsActive must be found at module scope");
  const fnEnd = source.indexOf("\n}", fnStart);
  const fnBody = source.slice(fnStart, fnEnd);

  // Both real thermostats stay in heat_cool mode almost always, so a plain
  // entityIsOn() (state !== "off") would read "on" nearly permanently.
  // hvac_action reports whether the equipment is actually doing something.
  assert.match(fnBody, /hvac_action/);
  assert.match(fnBody, /["']heating["']/);
  assert.match(fnBody, /["']cooling["']/);

  // Only one definition — Overview C's sidebar glow and Overview A/B's chip
  // count/glow must agree on what "on" means, not keep separate copies.
  assert.equal(source.match(/function climateIsActive\(entity\)/g).length, 1);
});

test("Overview C's Climate sidebar glow, and Overview A/B's chip count and glow, all use climateIsActive()", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Overview C's sidebar glow.
  const sbStart = source.indexOf("function _refreshOv3SidebarControls()");
  const sbEnd = source.indexOf("\n/* Build/rebuild the entire purifier card", sbStart);
  assert.ok(sbStart > -1 && sbEnd > sbStart, "_refreshOv3SidebarControls must be found");
  assert.match(source.slice(sbStart, sbEnd), /climateIsActive\(entity\)/);

  // Overview A's chip count/glow (Overview B mirrors A's rendered text, not
  // a separate computation, so fixing this one place covers both).
  const rcStart = source.indexOf("function refreshControls()");
  const rcEnd = source.indexOf("\nfunction refreshNotifications()", rcStart);
  assert.ok(rcStart > -1 && rcEnd > rcStart, "refreshControls must be found");
  const rcBody = source.slice(rcStart, rcEnd);
  assert.match(rcBody, /activeCount = allSubs\.filter\(s => climateIsActive\(s\.entity\)\)\.length/);

  // The old mode-based, _acCardState-optimistic path for the count is gone:
  // activity can't be known optimistically, so there's nothing to be
  // instant about. _acCardState itself is untouched elsewhere (the AC
  // card's own enabled/disabled toggle is a different, correct concept).
  assert.doesNotMatch(rcBody, /_acCardState\.(get|has)/);
});

test("Solar is not offered or launched as a Startup view", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Not selectable in the Startup settings list.
  assert.doesNotMatch(source, /applySetting\('startupMode','solar'\)/);
  assert.doesNotMatch(source, /id="sm-solar"/);

  // Not dispatched on load, including for a stale value from before this change:
  // Solar's fullscreen overlay hides its close button and exits by gesture only
  // (see docs/pdehlke-customizations.md), so any startupMode of "solar" must fall
  // through to the default Overview 1 landing instead of trapping the user.
  const dispatchStart = source.indexOf("// Apply startup mode from settings");
  const dispatchEnd = source.indexOf("// Apply petName from CONFIG", dispatchStart);
  assert.ok(dispatchStart > -1 && dispatchEnd > dispatchStart, "startup dispatch block must be found");
  const dispatch = source.slice(dispatchStart, dispatchEnd);
  assert.doesNotMatch(dispatch, /"solar"/);
  assert.match(dispatch, /"overview3"/); // sibling modes remain intact
});

test("Overview C's main column scrolls instead of clipping if its host ever hands it a short canvas", () => {
  // .ov3-main is sized to fit a full 1280x800 canvas exactly when the host (Home Assistant's
  // Lovelace iframe) hides its own header, as configured via kiosk_mode for the Homie Dashboard
  // user. overflow-y: auto is a defensive fallback only, not the primary fix: if that host chrome
  // is ever un-hidden, content becomes reachable by scroll instead of silently clipping off-screen
  // with no visual signal, the failure mode that made the original overflow hard to notice.
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf(".ov3-main {");
  const rule = source.slice(start, source.indexOf("}", start));
  assert.match(rule, /overflow-y:\s*auto/);
  assert.match(rule, /overflow-x:\s*hidden/);
  assert.doesNotMatch(rule, /overflow:\s*hidden/);
});

test("solar chart history status distinguishes failures from empty history", () => {
  const custom = loadCustomizations();
  assert.equal(custom.chartHistoryMessage(null, null, true), "History unavailable");
  assert.equal(custom.chartHistoryMessage(null, null, false), "No history yet");
  assert.equal(custom.chartHistoryMessage([1], null, true), null);
});

test("control row and popup mappings match the approved design", () => {
  const config = loadConfig();
  assert.deepEqual(
    Array.from(config.controls, (entry) => entry.label),
    ["Lights", "Climate", "A/V", "Music", "TV", "Irrigation", "Scenes", "NAS"],
  );
  assert.equal(config.controls[1].action, "thermostat");
  assert.deepEqual(Object.keys(config.controls[2]).sort(), ["action", "av", "label"]);
  assert.equal(config.controls[2].action, "av");
  assert.equal(config.controls[4].action, "harmony");
  assert.equal(config.controls[5].confirmStart, true);
  assert.equal(config.controls[7].action, "nas");
  assert.equal(config.controls[7].isNasChip, true);
  assert.equal(config.controls[7].entity, "sensor.nas_health");
  assert.deepEqual(
    Array.from(config.controls[1].subEntities, (entry) => [entry.label, entry.entity]),
    [
      ["Main House", "climate.casasolar_south_zone_1"],
      ["Office Wing", "climate.casasolar_north_zone_1"],
    ],
  );
  assert.deepEqual(
    Array.from(config.controls[1].subEntities, (entry) => entry.alertEntity),
    [
      "sensor.basement_casasolar_south_casasolar_south_alert",
      "sensor.basement_casasolar_north_casasolar_north_alert",
    ],
  );
  // Lights: refilled 2026-09-02 with the real Crestron loads, grouped by Home
  // Assistant area rather than by Crestron zone page (the eight panel pages are
  // groupings of what one panel reaches and don't line up with rooms).
  assert.equal(config.controls[0].showCount, true);
  assert.deepEqual(
    Array.from(config.controls[0].subGroups, (group) => group.label),
    [
      "Courtyard", "Dining Room", "Entry", "Guest Suite", "Kitchen",
      "Living Room", "Office", "Outdoor Kitchen", "Outside", "Primary Suite",
    ],
  );

  const lightEntities = config.controls[0].subGroups.flatMap((g) =>
    Array.from(g.subEntities, (s) => s.entity),
  );
  // 39, not 33, since 2026-09-10: six Patio-page scene buttons (Path, Night,
  // Fiesta, Patio All On, Club, Pool) added to Courtyard. Each is one opaque
  // macro Load in crestron_cip's const.py, not an individually addressable
  // fixture -- pde confirmed by direct observation that they're real and
  // combine several fixtures apiece, some of which (the courtyard's four
  // corners, the patio sconces, the south pathway) never surface on any join
  // a CIP-only trace can see at all. Outdoor Kitchen (the Patio page's one
  // ordinary load, d206) was deliberately left out: it's already its own
  // entity in the Outdoor Kitchen room, and duplicating it into Courtyard
  // would violate the very invariant this test asserts next.
  // 41 since 2026-12-01: the Living Room's Clock Corner Lamp and Console
  // Lamp, both Zigbee plugs.
  assert.equal(lightEntities.length, 41);
  assert.equal(new Set(lightEntities).size, 41, "a load must not appear in two rooms");
  assert.ok(lightEntities.every((e) => e.startsWith("light.")));

  assert.deepEqual(
    Array.from(
      config.controls[0].subGroups.find((g) => g.label === "Courtyard").subEntities,
      (entry) => entry.entity,
    ),
    [
      "light.courtyard_patio_north",
      "light.courtyard_patio_south",
      "light.courtyard_path",
      "light.courtyard_night",
      "light.courtyard_fiesta",
      "light.courtyard_patio_all_on",
      "light.courtyard_club",
      "light.courtyard_pool",
    ],
  );

  // The four Kitchen loads reached through the MC2E were unmapped and omitted
  // until the identification pass (issue #18, 2026-09-03) found which MC2E
  // join drives each one. Now that they're live-verified, they belong in the
  // Kitchen group. Perimeter dropped 2026-09-05: it turned out to be the same
  // physical fixture as Pathway (d103, "Perimeter" on the Dining page, was
  // never a load of its own), not a second Kitchen light.
  assert.deepEqual(
    Array.from(
      config.controls[0].subGroups.find((g) => g.label === "Kitchen").subEntities,
      (entry) => entry.entity,
    ),
    [
      "light.kitchen_cabinet",
      "light.kitchen_kitchen_counter_lamp",
      "light.kitchen_island",
      "light.kitchen_pathway",
      "light.kitchen_range",
    ],
  );
  // Holiday added 2026-09-06 (d221, the Modes page's "Holiday" button):
  // categorized as a scene in the original panel worksheet, but pde traced it
  // physically and found it switches the outdoor eave receptacles, an
  // ordinary load like any other. Deliberately excluded from Visitors below.
  // Home Perimeter removed 2026-09-08: it was never a distinct fixture (its
  // joins are aliases of light.entry_door), and the real Home Perimeter
  // fixture lives entirely outside the join space Home Assistant can reach.
  // See the pdehlke/homeassistant repo's crestron-ha-bridge.md and issue #23.
  assert.deepEqual(
    Array.from(
      config.controls[0].subGroups.find((g) => g.label === "Outside").subEntities,
      (entry) => entry.entity,
    ),
    [
      "light.outside_garage_sconces",
      "light.outside_holiday",
    ],
  );
  // Four Zigbee smart plugs (switch_as_x), not Crestron loads, added
  // 2026-09-04 to fill gaps the Crestron wiring never reached. Same
  // subEntities shape as every Crestron entry above.
  assert.deepEqual(
    Array.from(
      config.controls[0].subGroups.find((g) => g.label === "Living Room").subEntities,
      (entry) => entry.entity,
    ),
    [
      "light.living_room_ambient",
      "light.living_room_living_room_cabinet",
      "light.living_room_clock_corner_lamp",
      "light.living_room_console_lamp",
      "light.living_room_east_seating",
      "light.living_room_globe_lamp",
      "light.living_room_pathway",
      "light.living_room_perimeter",
      "light.living_room_reading_nook",
      "light.living_room_west_seating",
    ],
  );
  assert.deepEqual(
    Array.from(config.controls[5].subEntities, (entry) => entry.entity),
    [
      "switch.main_irrigation_east_of_garage",
      "switch.main_irrigation_east_triangle",
      "switch.main_irrigation_emmas_yard",
      "switch.main_irrigation_south_of_driveway",
      "switch.main_irrigation_north",
      "switch.back_yard_irrigation",
    ],
  );
  // Music: isMusicChip / subGroups[].stations[], the Scenes chip's shape
  // adapted for radio presets and library playlists. Every bubble shares the
  // one chip-level `entity` (there's only one physical player), unlike
  // Scenes where each bubble carries its own entities — see
  // docs/homie-dashboard/homie-music-chip.md in the pdehlke/homeassistant
  // repo. Deliberately no showCount (see the config comment). Two labeled
  // subGroups render as an accordion: "Stations" (radio, mediaType omitted,
  // togglePopupMusic defaults to "radio") and "Playlists" (MA library
  // playlists sourced from Jellyfin). Playlists.stations starts empty here —
  // syncDynamicPlaylistsFromHA() populates it at runtime from
  // sensor.homie_dynamic_playlists instead of config.js hand-maintaining it;
  // see docs/homie-dashboard/homie-dynamic-playlists.md and the
  // syncDynamicPlaylistsFromHA tests above for that behavior.
  assert.equal(config.controls[3].isMusicChip, true);
  assert.equal(config.controls[3].entity, "media_player.crestron");
  assert.equal(config.controls[3].showCount, undefined);
  // Seven rows since 2026-10-02, in pde's order. Favorites ("Stations"
  // before) and Jellyfin ("Playlists" before) are bubble grids; the other
  // five are Music Assistant library categories moved from the A/V chip,
  // each carrying the browse_media id its row opens the media browser on.
  assert.deepEqual(
    Array.from(config.controls[3].subGroups, (group) => [group.label, group.browse]),
    [
      ["Favorites", undefined],
      ["Playlists", "playlists"],
      ["Radio Stations", "radio"],
      ["Jellyfin", undefined],
      ["Artists", "artists"],
      ["Albums", "albums"],
      ["Tracks", "tracks"],
    ],
  );
  for (const group of config.controls[3].subGroups) {
    assert.equal(!!group.browse, group.stations === undefined,
      `${group.label} is either a browse row or a bubble grid, never both`);
  }
  assert.deepEqual(
    Array.from(config.controls[3].subGroups[0].stations, (station) => [station.uri, station.label]),
    [
      ["library://radio/1", "Jazz: Hiromi"],
      ["library://radio/2", "80s/90s"],
      ["library://radio/4", "Dinner Party"],
      ["library://radio/5", "The Jam"],
      ["library://radio/38", "1st Wave"],
      ["library://radio/39", "Blues"],
      ["library://radio/40", "AltNation"],
    ],
  );
  for (const station of config.controls[3].subGroups[0].stations) {
    assert.match(station.uri, /^library:\/\/radio\/\d+$/);
    assert.equal(station.mediaType, undefined, "Stations entries omit mediaType; togglePopupMusic defaults to radio");
  }
  assert.equal(config.controls[3].subGroups[3].stations.length, 0);
  // Scenes: emptied 2026-09-03 (issue #16), refilled the same day with the
  // first real scene, "Dinner" — script-backed (script.scene_dinner), not a
  // scene.* snapshot, since it needs a conditional plus a service-call
  // sequence a scene can't express. "Visitors" (script.scene_visitors)
  // followed the same day: same mechanism, every light.* in the house
  // instead of just Kitchen/Dining/Pathway. See
  // docs/homie-dashboard/homie-scenes-chip.md in the pdehlke/homeassistant
  // repo.
  assert.equal(config.controls[6].isSceneChip, true);
  assert.equal(config.controls[6].showCount, true);
  assert.deepEqual(Array.from(config.controls[6].subGroups, (group) => group.label), ["Scenes"]);
  const [dinner, visitors] = config.controls[6].subGroups[0].scenes;
  assert.equal(dinner.label, "Dinner");
  assert.equal(dinner.activate, "script.scene_dinner");
  // 2026-09-04: the ten individual lights were replaced with the
  // light.dinner_lights group pde created in HA, so membership changes are
  // made to the group, not this config.
  assert.deepEqual(Array.from(dinner.entities), ["light.dinner_lights"]);
  // Dinner keeps the any-on default — it doesn't claim to speak for the
  // whole house the way Visitors does, so any-on is still the right read.
  assert.ok(!dinner.allMustBeOn);
  assert.equal(visitors.label, "Visitors");
  assert.equal(visitors.activate, "script.scene_visitors");
  // Visitors means every light in the house, not "a light is on somewhere" —
  // see the "Ninth pass" fix for why any-on was wrong for this bubble.
  assert.equal(visitors.allMustBeOn, true);
  // 34, not the original 30: the four Zigbee lights added to the Lights
  // chip 2026-09-04 (Globe Lamp, Reading Nook, Living Room Cabinet,
  // Kitchen Counter Lamp) were missed here at the time, which left them
  // permanently on after a Visitors off-tap — see homie-scenes-chip.md's
  // "Ninth pass". Down to 33 as of 2026-09-05: light.kitchen_perimeter
  // dropped, same fixture as light.kitchen_pathway, never a light of its own.
  // Still 33 as of 2026-09-06: light.outside_holiday joined the Lights chip
  // (34 total there now) but was deliberately left out of Visitors, pde's
  // call — the eave holiday-light receptacles are seasonal decoration, not
  // room lighting, so "every light in the house" is no longer literally every
  // light.* entity, just every one that reads as a room light.
  // Down to 32 as of 2026-09-08: light.outside_home_perimeter removed. It was
  // never a distinct fixture (folded into light.entry_door as an alias), and
  // the real Home Perimeter circuit has no Home Assistant entity to turn on.
  // Up to 34 as of 2026-12-01: light.living_room_clock_corner_lamp and
  // light.living_room_console_lamp, a fifth and sixth Zigbee plug lamp.
  assert.equal(visitors.entities.length, 34, "every room light, but not the seasonal Holiday circuit");
  assert.ok(visitors.entities.every((e) => e.startsWith("light.")));
  assert.equal(new Set(visitors.entities).size, 34, "no duplicate entities");
  assert.ok(!visitors.entities.includes("light.outside_holiday"), "Holiday is Lights-chip only, not part of Visitors");
  assert.ok(!visitors.entities.includes("light.outside_home_perimeter"), "Home Perimeter has no HA entity to include");
  for (const outdoor of [
    "light.courtyard_patio_north", "light.courtyard_patio_south",
    "light.outside_garage_sconces",
  ]) {
    assert.ok(visitors.entities.includes(outdoor), `Visitors must include ${outdoor}`);
  }
  for (const zigbee of [
    "light.living_room_globe_lamp", "light.living_room_reading_nook",
    "light.living_room_living_room_cabinet", "light.kitchen_kitchen_counter_lamp",
    "light.living_room_clock_corner_lamp", "light.living_room_console_lamp",
  ]) {
    assert.ok(visitors.entities.includes(zigbee), `Visitors must include ${zigbee}`);
  }
});

test("TV overlay has a second action row for volume/mute, styled like the activity row", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  const volDown = elements.get("tv-action-vol_down");
  const mute = elements.get("tv-action-mute");
  const volUp = elements.get("tv-action-vol_up");
  assert.ok(volDown && mute && volUp, "volume/mute buttons must exist");

  // Same row/button classes as the activity buttons above them — no new
  // visual language, just a second tv-action-row.
  for (const btn of [volDown, mute, volUp]) {
    assert.equal(btn.tagName, "button");
    assert.equal(btn.className, "tv-action-btn");
    assert.equal(btn.parent?.className, "tv-action-row");
  }
  // The volume row is a distinct row element from the activity row, not the same one.
  assert.notEqual(volDown.parent, elements.get("tv-action-watch_tv").parent);

  assert.equal(volDown.onclick, "tvVolumeAction('VolumeDown')");
  assert.equal(mute.onclick, "tvVolumeAction('Mute')");
  assert.equal(volUp.onclick, "tvVolumeAction('VolumeUp')");
});

test("tvVolumeAction relays a raw button press to the Integra receiver via remote.send_command", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  assert.match(source, /const TV_VOLUME_DEVICE = "Integra AV Receiver";/);

  const fnStart = source.indexOf("async function tvVolumeAction(command)");
  const fnEnd = source.indexOf("\n}", fnStart) + 2;
  assert.ok(fnStart > -1, "tvVolumeAction must be found");
  const body = source.slice(fnStart, fnEnd);

  assert.match(body, /haptic\("light"\)/); // repeatable nudge, not a mode switch
  assert.match(
    body,
    /haService\("remote",\s*"send_command",\s*\{\s*entity_id:\s*CONFIG\.harmonyEntity,\s*device:\s*TV_VOLUME_DEVICE,\s*command,\s*\}\)/,
  );
});

test("refreshTVControlUI disables volume/mute at PowerOff and re-enables once an activity is running", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  // Slice from TV_ACTIVITY_LABELS so refreshTVControlUI's own dependencies
  // (the labels map, tvActionIdFor) come along with it, self-contained.
  const start = source.indexOf("const TV_ACTIVITY_LABELS = {");
  const end = source.indexOf("\nasync function openTVControl", start);
  assert.ok(start > -1 && end > start, "refreshTVControlUI and its helpers must be found");
  const body = source.slice(start, end);

  const tracked = { vol_down: { disabled: false }, mute: { disabled: false }, vol_up: { disabled: false } };
  const context = {
    document: {
      getElementById: (id) => {
        if (id === "tv-status-badge") return { classList: { add() {}, remove() {} } };
        const key = id.replace("tv-action-", "");
        return tracked[key] ? tracked[key] : { classList: { add() {}, remove() {} } };
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(`${body}\nglobalThis.__refresh = refreshTVControlUI;`, context);

  context.__refresh("PowerOff");
  assert.deepEqual(Object.values(tracked).map((b) => b.disabled), [true, true, true]);

  context.__refresh("Watch TV");
  assert.deepEqual(Object.values(tracked).map((b) => b.disabled), [false, false, false]);

  context.__refresh(undefined);
  assert.deepEqual(Object.values(tracked).map((b) => b.disabled), [true, true, true]);
});

test("shared UI defaults select Screen A, Steel Blue, and 12-hour time", () => {
  const config = loadConfig();
  assert.deepEqual(
    JSON.parse(JSON.stringify(config.uiDefaults)),
    { startupMode: "overview1", clockFormat: "12h", theme: "blue", backgroundMode: "vivid" },
  );
  assert.equal(config.brandName, "HOME");
  // v5 finds background photos by scanning /config/homie_dashboard/photos/
  // background/, so config.js no longer lists them.
  assert.equal("backgroundImages" in config, false);
});

test("the house config holds no token or server address; v5 derives both from the HA session", () => {
  // Through v4 config.js carried a long-lived token placeholder and a
  // hand-maintained WS_URL (wss://hass.ehlke.net, after the mDNS name, a
  // literal IP and :8123 had each broken the tablet). v5 signs in with the
  // panel's session token and builds WS_URL from the page's own origin, so
  // neither can drift or leak from this file again.
  const source = fs.readFileSync(configPath, "utf8");
  for (const name of ["HA_TOKEN", "WS_URL", "BASE"]) {
    assert.doesNotMatch(source, new RegExp(`^\\s*(?:const|let|var)\\s+${name}\\b`, "m"), `${name} must not be defined in config.js`);
  }
  assert.doesNotMatch(source, /wsUrl\s*:/);
  const runtime = fs.readFileSync(path.join(workDir, "config-runtime.js"), "utf8");
  assert.match(runtime, /const WS_URL = location\.origin\.replace\(\/\^http\/, "ws"\) \+ "\/api\/websocket";/);
  assert.match(runtime, /let HA_TOKEN = _homieBridge \? \(_homieBridge\.token \|\| ""\) : "";/);
});

test("custom actions route Climate and A/V without generic toggles", () => {
  const custom = loadCustomizations();
  assert.equal(custom.controlOnClick({ action: "thermostat" }, 1), "openThermostat()");
  assert.equal(custom.controlOnClick({ action: "media_browser" }, 2), "openMediaBrowser()");
  assert.equal(custom.controlOnClick({ action: "av" }, 2), "openAvPanel()");
  assert.equal(custom.controlOnClick({ subEntities: [{}] }, 1), "openPopup(1)");
  assert.equal(custom.controlIndex([{ label: "Climate" }, { label: "Lights" }], "Lights"), 1);
});

test("thermostat filtering keeps all entries by default and selects an exact entity", () => {
  const custom = loadCustomizations();
  const entities = [
    { label: "Main House", entity: "climate.casasolar_south_zone_1" },
    { label: "Office Wing", entity: "climate.casasolar_north_zone_1" },
  ];

  assert.deepEqual(custom.filterThermostats(entities), entities);
  assert.deepEqual(
    custom.filterThermostats(entities, "climate.casasolar_south_zone_1"),
    [entities[0]],
  );
  assert.deepEqual(custom.filterThermostats(entities, "climate.invalid"), []);
});

test("thermostat view normalizes Fahrenheit display and range setpoints", () => {
  const custom = loadCustomizations();

  assert.deepEqual(
    custom.thermostatTemperatureView({
      attributes: { temperature_unit: "°C", current_temperature: 20, temperature: 21.5 },
    }),
    {
      currentTemperature: "68 °F",
      targetTemperature: "71 °F",
      currentTemperatureValue: 68,
      targetTemperatureValue: 70.7,
      hasRange: false,
      nativeUnit: "°C",
    },
  );
  // No hvac_action reported (unavailable/unreported), so the nearest-bound fallback applies:
  // 78.4 sits 2.5° from the 75.9 high bound and 9.3° from the 69.1 low bound.
  assert.deepEqual(
    custom.thermostatTemperatureView({
      state: "heat_cool",
      attributes: {
        temperature_unit: "°F",
        current_temperature: 78.4,
        target_temp_low: 69.1,
        target_temp_high: 75.9,
      },
    }),
    {
      currentTemperature: "78 °F",
      targetTemperature: "76 °F",
      currentTemperatureValue: 78.4,
      targetTemperatureValue: 75.9,
      hasRange: true,
      nativeUnit: "°F",
    },
  );
});

test("thermostat range setpoint follows the active hvac_action bound, not a midpoint average", () => {
  const custom = loadCustomizations();

  // Real live fixture: climate.casasolar_south_zone_1 while actively cooling. A midpoint
  // average of 70 would look wrong next to "Cooling" when the unit is really working
  // toward 78.
  assert.deepEqual(
    custom.thermostatTemperatureView({
      state: "heat_cool",
      attributes: {
        current_temperature: 78,
        target_temp_high: 78,
        target_temp_low: 62,
        hvac_action: "cooling",
      },
    }),
    {
      currentTemperature: "78 °F",
      targetTemperature: "78 °F",
      currentTemperatureValue: 78,
      targetTemperatureValue: 78,
      hasRange: true,
      nativeUnit: "°F",
    },
  );

  // Same band, actively heating: the low bound is the one in play.
  assert.deepEqual(
    custom.thermostatTemperatureView({
      state: "heat_cool",
      attributes: {
        current_temperature: 60,
        target_temp_high: 78,
        target_temp_low: 62,
        hvac_action: "heating",
      },
    }).targetTemperature,
    "62 °F",
  );

  // Idle or unreported hvac_action: no single bound is "active", so show whichever setpoint
  // current_temperature is actually closer to, not the band midpoint. Real live fixture:
  // climate.casasolar_south_zone_1 idling at 76 in a 62/78 band -- the midpoint (70) matches
  // neither setpoint and reads as wrong next to the Lennox Home dashboard's native thermostat
  // card, which never collapses the band and shows 78 for the same state.
  assert.deepEqual(
    custom.thermostatTemperatureView({
      state: "heat_cool",
      attributes: { current_temperature: 76, target_temp_high: 78, target_temp_low: 62, hvac_action: "idle" },
    }).targetTemperature,
    "78 °F",
  );
  // Idling nearer the low bound picks the low bound instead.
  assert.deepEqual(
    custom.thermostatTemperatureView({
      state: "heat_cool",
      attributes: { current_temperature: 64, target_temp_high: 78, target_temp_low: 62, hvac_action: "idle" },
    }).targetTemperature,
    "62 °F",
  );
  // Exactly equidistant, or current_temperature missing entirely: defaults to the high
  // (cooling) bound rather than averaging.
  assert.deepEqual(
    custom.thermostatTemperatureView({
      state: "heat_cool",
      attributes: { current_temperature: 70, target_temp_high: 78, target_temp_low: 62, hvac_action: "idle" },
    }).targetTemperature,
    "78 °F",
  );
  assert.deepEqual(
    custom.thermostatTemperatureView({
      state: "heat_cool",
      attributes: { target_temp_high: 78, target_temp_low: 62, hvac_action: "fan" },
    }).targetTemperature,
    "78 °F",
  );
});

test("floorThermostatEntity resolves the visible floor's climate entity", () => {
  const custom = loadCustomizations();
  const floors = [
    { label: "Main House", entity: "climate.casasolar_south_zone_1", sensors: [] },
    { label: "Office Wing", entity: "climate.casasolar_north_zone_1", sensors: [] },
  ];

  assert.equal(custom.floorThermostatEntity(floors, 0), "climate.casasolar_south_zone_1");
  assert.equal(custom.floorThermostatEntity(floors, 1), "climate.casasolar_north_zone_1");
  assert.equal(custom.floorThermostatEntity(floors, 2), null);
  assert.equal(custom.floorThermostatEntity(floors, -1), null);
  assert.equal(custom.floorThermostatEntity([{ label: "Solar", sensors: [] }], 0), null);
  assert.equal(custom.floorThermostatEntity(null, 0), null);
});

test("configured floors resolve to the real thermostat entities", () => {
  const custom = loadCustomizations();
  const SENSOR_TYPES = ["temp", "humidity", "pm25"];
  const floors = loadConfig().floorSensors
    .filter(f => f.label !== "Solar" && (f.sensors || []).some(s => SENSOR_TYPES.includes(s.type)));
  assert.equal(custom.floorThermostatEntity(floors, 0), "climate.casasolar_south_zone_1");
  assert.equal(custom.floorThermostatEntity(floors, 1), "climate.casasolar_north_zone_1");
});

test("floorTargetText formats a floor's target the same terse way as its Temp cell", () => {
  const custom = loadCustomizations();

  assert.equal(custom.floorTargetText(null, null), "n/a");
  assert.equal(custom.floorTargetText(undefined, null), "n/a");

  // Real live fixture: climate.casasolar_south_zone_1 while actively cooling.
  assert.equal(
    custom.floorTargetText("climate.casasolar_south_zone_1", {
      state: "heat_cool",
      attributes: { current_temperature: 78, target_temp_high: 78, target_temp_low: 62, hvac_action: "cooling" },
    }),
    "78°",
  );

  // Entity configured, but no cached state yet (or a state with no resolvable target).
  assert.equal(custom.floorTargetText("climate.casasolar_south_zone_1", null), "—");
  assert.equal(
    custom.floorTargetText("climate.casasolar_south_zone_1", { state: "unavailable", attributes: {} }),
    "—",
  );
});

test("Overview C places Garden in the center and Floors in the right column", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  assert.match(elements.get("ov3-garden-card").parent.className, /\bov3-grid\b/);
  assert.match(elements.get("ov3-floors-card").parent.className, /\bov3-col3\b/);
});

test("Overview C floors button opens the real dialog directly; Overview A's chip shows a picker for both", async () => {
  const { overlayClasses, dispatchedEvents, thermostat, floors } = loadThermostatOverlay();
  const floorsList = [
    { label: "Main House", entity: "climate.casasolar_south_zone_1" },
    { label: "Office Wing", entity: "climate.casasolar_north_zone_1" },
  ];

  // A floors-card face is already filtered to exactly one entity, so it skips Homie's own
  // picker overlay entirely and dispatches straight to HA's real native dialog.
  floors.setState(floorsList, 0);
  floors.open();
  await flush();
  assert.equal(overlayClasses.has("open"), false);
  assert.deepEqual(
    dispatchedEvents.map((evt) => evt.detail.entityId),
    ["climate.casasolar_south_zone_1"],
  );

  // Overview A/B's unfiltered Climate chip still has two entities to choose between, and the
  // real dialog is single-entity, so the small room picker shows instead -- nothing dispatched
  // until a room is actually picked (see the picker-selection test below).
  thermostat.openThermostat();
  assert.equal(overlayClasses.has("open"), true);
  assert.deepEqual(
    Array.from(thermostat.entities(), (entry) => entry.entity),
    ["climate.casasolar_south_zone_1", "climate.casasolar_north_zone_1"],
  );
  assert.equal(dispatchedEvents.length, 1);
});

test("picking a room from the unfiltered chip's picker closes it and opens that room's real dialog", async () => {
  const { overlayClasses, dispatchedEvents, thermostat, selectRoom } = loadThermostatOverlay();
  thermostat.openThermostat(); // unfiltered -> both entities, picker shows
  assert.equal(overlayClasses.has("open"), true);

  selectRoom(1); // Office Wing
  await flush();
  assert.equal(overlayClasses.has("open"), false);
  assert.deepEqual(
    dispatchedEvents.map((evt) => evt.detail.entityId),
    ["climate.casasolar_north_zone_1"],
  );
});

test("openThermostatNative dispatches the real hass-more-info event HA's own cards use", async () => {
  const { dispatchedEvents, openThermostatNative } = loadThermostatOverlay();

  await openThermostatNative("climate.casasolar_north_zone_1");
  assert.equal(dispatchedEvents.length, 1);
  assert.equal(dispatchedEvents[0].type, "hass-more-info");
  // detail is a plain object literal built inside the vm sandbox, so it carries that
  // context's own Object.prototype rather than this file's -- deepEqual against a literal
  // here would fail on cross-realm prototype identity despite matching structure, so compare
  // the field directly instead.
  assert.equal(dispatchedEvents[0].detail.entityId, "climate.casasolar_north_zone_1");
  assert.equal(dispatchedEvents[0].bubbles, true);
  assert.equal(dispatchedEvents[0].composed, true);

  // No entity to open -- nothing dispatched, no throw.
  await openThermostatNative(null);
  assert.equal(dispatchedEvents.length, 1);
});

test("openThermostatNative fails silently when it can't reach the parent frame", async () => {
  // window.parent absent -- e.g. a future HA change to iframe sandboxing, or this page
  // loaded directly with no parent frame at all. Must not throw inside what's ultimately a
  // click handler, and must not dispatch anything.
  const { dispatchedEvents, calls, openThermostatNative } = loadThermostatOverlay({ withParentFrame: false });

  await assert.doesNotReject(() => openThermostatNative("climate.casasolar_north_zone_1"));
  assert.equal(dispatchedEvents.length, 0);
  // No dialog is ever going to open, so the chrome-hiding helper must not get turned on either
  // -- nothing would ever turn it back off.
  assert.equal(calls.length, 0);
});

test("openThermostatNative turns on the chrome-hiding helper before dispatching, and off when HA's own dialog reports closed", async () => {
  const { calls, order, nativeDialogHelper, fireDialogClosed, openThermostatNative } = loadThermostatOverlay();

  await openThermostatNative("climate.casasolar_north_zone_1");
  assert.deepEqual(calls, [
    { domain: "input_boolean", service: "turn_on", data: nativeDialogHelper },
  ]);
  // The helper must be turned on *before* the dialog is asked to open, not after -- otherwise
  // kiosk_mode's own template (which reacts to this helper's state) would have nothing to react
  // to yet at the moment the dialog appears.
  assert.deepEqual(order, ["turn_on", "dispatch"]);

  // HA's real ha-more-info-dialog fires `dialog-closed` (bubbled, composed) when it closes,
  // whether that's the X button, Escape, or the scrim -- this is how the helper gets flipped
  // back off without Homie needing its own close affordance for a dialog it doesn't render.
  fireDialogClosed("ha-more-info-dialog");
  await flush();
  assert.deepEqual(calls, [
    { domain: "input_boolean", service: "turn_on", data: nativeDialogHelper },
    { domain: "input_boolean", service: "turn_off", data: nativeDialogHelper },
  ]);
});

test("a different dialog closing while the thermostat dialog is still open does not restore chrome", async () => {
  // e.g. an admin opens entity settings from inside the open thermostat dialog, then closes
  // just that nested dialog -- ha-more-info-dialog is still open underneath. dialog-closed's
  // own payload carries only the closing dialog's tag name, not an entity id, so the listener
  // has to filter on that name rather than treating every dialog-closed as "the" dialog closing.
  const { calls, fireDialogClosed, openThermostatNative } = loadThermostatOverlay();

  await openThermostatNative("climate.casasolar_north_zone_1");
  fireDialogClosed("dialog-entity-registry-detail");
  assert.equal(calls.filter((c) => c.service === "turn_off").length, 0);

  // The real dialog closing afterward still works normally.
  fireDialogClosed("ha-more-info-dialog");
  assert.equal(calls.filter((c) => c.service === "turn_off").length, 1);
});

test("an invalid thermostat filter closes an already-open overlay", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const thermostatSource = source.slice(
    source.indexOf("let _thermEntities"),
    source.indexOf("/** _buildThermTabs"),
  );
  const overlayClasses = new Set(["open"]);
  const context = {
    CONFIG: {
      controls: [{
        subEntities: [{ label: "Main House", entity: "climate.casasolar_south_zone_1" }],
      }],
    },
    HOMIE_CUSTOM: loadCustomizations(),
    document: {
      getElementById: (id) => id === "thermostat-overlay"
        ? {
            classList: {
              add: (name) => overlayClasses.add(name),
              remove: (name) => overlayClasses.delete(name),
            },
          }
        : null,
    },
    haptic: () => {},
    _closeLauncher: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${thermostatSource}\nglobalThis.__openThermostat = openThermostat;`,
    context,
  );

  context.__openThermostat("climate.invalid");

  assert.equal(overlayClasses.has("open"), false);
});

test("Overview C floors card has an expand button wired to the visible floor's thermostat", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const cardStart = source.indexOf('class="ov3-floors-card"');
  const cardMarkup = source.slice(cardStart, source.indexOf("<!-- Purifier card", cardStart));

  assert.match(cardMarkup, /ov3-floors-launch-btn/);
  assert.match(cardMarkup, /onclick="_openFloorsThermostat\(\)"/);
  assert.match(source, /function _openFloorsThermostat\(\)/);
});

test("floors card stat row is a 2x2 grid with Temp/Target on top and Humid/PM2.5 below", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.match(cssDeclarations(source, ".ov3-floors-stat-row"), /display:\s*grid/);
  assert.match(cssDeclarations(source, ".ov3-floors-stat-row"), /grid-template-columns:\s*1fr 1fr/);

  const cardStart = source.indexOf('class="ov3-floors-card"');
  const buildFnStart = source.indexOf("function _buildOv3FloorsCard");
  const buildFnBody = source.slice(buildFnStart, source.indexOf("\nfunction _ov3FloorsScrollTo", buildFnStart));
  assert.match(buildFnBody, /\["temp",\s*"target",\s*"humidity",\s*"pm25"\]/);
});

test("custom safety behavior confirms starts but never stops", () => {
  const custom = loadCustomizations();
  assert.equal(custom.requiresStartConfirmation({ confirmStart: true }, false), true);
  assert.equal(custom.requiresStartConfirmation({ confirmStart: true }, true), false);
  assert.equal(custom.requiresStartConfirmation({ confirmStart: false }, false), false);
  assert.match(custom.startConfirmationMessage({ label: "East Triangle" }), /East Triangle/);
});

test("custom layout helpers", () => {
  const custom = loadCustomizations();
  assert.equal(custom.statColumns(8), 4);
  assert.equal(custom.statColumns(10), 5);
  assert.equal(custom.sensorPanelInteractive({ label: "Solar", interactive: false }), false);
  // securityMessage() and its "Alarm Not Configured" placeholder were removed
  // with the rest of showAlarmNotConfigured() once Alarmo was wired up
  // (issue #24) -- there's no longer a "not configured" state to render.
  assert.equal(custom.securityMessage, undefined);
});

test("custom defaults migrate each browser once without clobbering later choices", () => {
  const custom = loadCustomizations();
  const values = new Map([
    ["homie_dashboard_settings", JSON.stringify({ clockFormat: "24h", startupMode: "overview3" })],
    ["homie-theme", "cyan"],
  ]);
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const defaults = { startupMode: "overview1", clockFormat: "12h", theme: "blue", backgroundMode: "vivid" };

  assert.equal(custom.installDefaults(storage, defaults, "screen-a-v1"), true);
  assert.deepEqual(JSON.parse(values.get("homie_dashboard_settings")), {
    clockFormat: "12h",
    startupMode: "overview1",
    bgMode: "vivid",
  });
  assert.equal(values.get("homie-theme"), "blue");

  values.set("homie-theme", "emerald");
  assert.equal(custom.installDefaults(storage, defaults, "screen-a-v1"), false);
  assert.equal(values.get("homie-theme"), "emerald");
});

test("Alert indicator surfaces HA persistent_notification via WS subscribe, not the unrelated CONFIG.notifications bar", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  // Both surfaces exist: Overview A/B's floating corner button and Overview
  // C's pinned sidebar button.
  assert.ok(elements.has("alert-indicator-corner"));
  assert.ok(elements.has("ov3-alert-btn"));
  assert.equal(elements.get("ov3-alert-btn").className, "ov3-sb-btn ov3-alert-btn");
  assert.equal(elements.get("alert-indicator-corner").onclick, "openAlertOverlay()");
  assert.equal(elements.get("ov3-alert-btn").onclick, "openAlertOverlay()");
  assert.ok(elements.has("alert-overlay"));
  assert.ok(elements.has("alert-popup-list"));

  // Sourced from persistent_notification/subscribe, which pushes a full
  // {type:"current",...} snapshot on connect plus {type:"added"|"removed",...}
  // afterward — not a one-shot persistent_notification/get, and not the
  // pre-existing CONFIG.notifications/notification-bar entity-watcher, which
  // is a different, unrelated feature despite the similar name.
  assert.match(source, /type:\s*"persistent_notification\/subscribe"/);
  assert.match(source, /pnSubscribeId/);
  assert.match(source, /type === "current"/);
  assert.match(source, /type === "added"/);
  assert.match(source, /type === "removed"/);
  assert.match(source, /let pnCache = new Map\(\)/);

  assert.match(source, /function refreshAlertIndicator\(\)/);
  assert.match(source, /function openAlertOverlay\(\)/);
  assert.match(source, /function closeAlertOverlay\(e\)/);
  assert.match(source, /function dismissAlertNotification\(id\)/);
});

test("Alert triangle's color is hardcoded against theming, and both indicators stay hidden until a notification is active", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  // Literal hex fill on the icon itself, not currentColor or a --accent var
  // a theme could redefine. Checked against the raw source since the SVG's
  // <path> isn't captured by dashboardElementsById.
  const iconMarkup = source.match(/id="alert-indicator-corner"[\s\S]*?<\/button>/)?.[0];
  assert.ok(iconMarkup, "alert-indicator-corner markup must be found");
  assert.match(iconMarkup, /fill="#FFC107"/);
  assert.doesNotMatch(iconMarkup, /fill="currentColor"/);
  assert.doesNotMatch(iconMarkup, /var\(--accent/);

  const sidebarIconMarkup = source.match(/id="ov3-alert-btn"[\s\S]*?<\/button>/)?.[0];
  assert.ok(sidebarIconMarkup, "ov3-alert-btn markup must be found");
  assert.match(sidebarIconMarkup, /fill="#FFC107"/);
  assert.doesNotMatch(sidebarIconMarkup, /var\(--accent/);

  // Hidden by default, shown only via .visible (toggled by refreshAlertIndicator
  // based on pnCache.size), same convention as .notification-bar/.connection-lost-bar.
  assert.match(cssDeclarations(source, ".alert-indicator-corner"), /display:\s*none/);
  assert.match(cssDeclarations(source, ".alert-indicator-corner.visible"), /display:\s*flex/);
  assert.match(cssDeclarations(source, ".ov3-alert-btn"), /display:\s*none/);
  assert.match(cssDeclarations(source, ".ov3-alert-btn.visible"), /display:\s*flex/);
  assert.match(source, /const has = pnCache\.size > 0/);

  // The corner button is force-hidden on Overview C — that screen uses its
  // own ov3-alert-btn inside .ov3-sidebar instead of the floating corner one.
  assert.match(
    cssDeclarations(source, "body.ov3-active .alert-indicator-corner"),
    /display:\s*none\s*!important/,
  );

  // ov3-alert-btn is declared after .ov3-sb-spacer, so it is pinned to the
  // bottom of the sidebar rather than sitting in the scrolling control list.
  assert.ok(source.indexOf('class="ov3-sb-spacer"') < source.indexOf('id="ov3-alert-btn"'));
});

test("Overview C's alert-triangle hidden rule out-specifies .ov3-sb-btn's display:flex, regardless of source order", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // .ov3-alert-btn shares the .ov3-sb-btn base class, whose own
  // display:flex is declared later in the stylesheet (the shared
  // sidebar-button block). A single-class ".ov3-alert-btn { display: none; }"
  // carries the exact same specificity as ".ov3-sb-btn { display: flex; }",
  // so the later rule won regardless of the .visible toggle -- the triangle
  // rendered unconditionally on Overview C even with an empty pnCache. The
  // hidden-by-default rule must carry both classes to out-specify the base
  // rule no matter which comes first in the file.
  assert.match(cssDeclarations(source, ".ov3-sb-btn.ov3-alert-btn"), /display:\s*none/);
});

test("Alert overlay lists notifications newest first, dismisses via persistent_notification.dismiss, and closes on Escape", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  const fnStart = source.indexOf("function _renderAlertOverlayList()");
  const fnEnd = source.indexOf("\nfunction openAlertOverlay()", fnStart);
  assert.ok(fnStart > -1 && fnEnd > fnStart, "_renderAlertOverlayList must be found");
  const renderBody = source.slice(fnStart, fnEnd);
  assert.match(renderBody, /No active alerts/); // empty state, since the indicator can still be tapped
  assert.match(renderBody, /sort\(\(a,\s*b\)\s*=>\s*new Date\(b\.created_at\)\s*-\s*new Date\(a\.created_at\)\)/);
  assert.match(renderBody, /dismissAlertNotification\(/);

  const dismissStart = source.indexOf("function dismissAlertNotification(id)");
  const dismissEnd = source.indexOf("\n/* ─── ECHO TIMER BUBBLE", dismissStart);
  assert.ok(dismissStart > -1 && dismissEnd > dismissStart, "dismissAlertNotification must be found");
  const dismissBody = source.slice(dismissStart, dismissEnd);
  assert.match(dismissBody, /pnCache\.delete\(id\)/); // optimistic, matches dismissNotification()'s pattern
  assert.match(dismissBody, /haService\("persistent_notification",\s*"dismiss",\s*\{\s*notification_id:\s*id\s*\}\)/);

  assert.match(source, /alert-overlay.*classList\.contains\("open"\).*closeAlertOverlay\(\)/);
});

test("A disabled Rachio zone rewrites its Irrigation popup card in place, since .popup-item has no icon/status slot to toggle", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Scoped to Irrigation specifically — an unrelated switch going unavailable
  // (e.g. a device offline) is not "disabled" in the Rachio sense.
  assert.match(source, /const isIrrigationControl = c\.label === "Irrigation"/);
  assert.match(
    source,
    /isIrrigationControl && \(domain === "switch" \|\| domain === "input_boolean" \|\| domain === "fan"\)/,
  );
  assert.match(source, /updateIrrigationZoneCard\(i, j, isOn, state === "unavailable", s\)/);

  const fnStart = source.indexOf("function updateIrrigationZoneCard(");
  const fnEnd = source.indexOf("\n\n", fnStart);
  assert.ok(fnStart > -1 && fnEnd > fnStart, "updateIrrigationZoneCard must be found");
  const fnBody = source.slice(fnStart, fnEnd);
  assert.match(fnBody, /popup-item-icon/);
  assert.match(fnBody, /popup-item-status/);
  assert.match(fnBody, />Disabled</);
  assert.match(fnBody, /WATER_OFF_ICON/);
  // Restores the plain label+toggle markup on recovery, so the toggle works again.
  assert.match(fnBody, /popup-toggle/);
  assert.match(fnBody, /dataset\.zoneDisabled/);

  // A disabled card is inert — no service call against an entity that isn't there.
  const toggleStart = source.indexOf("async function toggleSubEntity(");
  const toggleGuardEnd = source.indexOf("\n", source.indexOf('classList.contains("disabled")', toggleStart));
  const toggleGuard = source.slice(toggleStart, toggleGuardEnd);
  assert.match(toggleGuard, /if \(el\.classList\.contains\("disabled"\)\) return;/);
});

test("Disabled-zone red is hardcoded against theming, distinct from the alert triangle's amber", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // .popup-item.disabled uses the same red as rgba() (border/background wash);
  // the icon and status text use the literal hex. Neither ever a theme var.
  const cardDecl = cssDeclarations(source, ".popup-item.disabled");
  assert.match(cardDecl, /rgba\(255,\s*82,\s*82/, ".popup-item.disabled must use the hardcoded red");
  assert.doesNotMatch(cardDecl, /var\(--accent/, ".popup-item.disabled must not use a theme var");

  for (const selector of [".popup-item-icon svg", ".popup-item-status"]) {
    const decl = cssDeclarations(source, selector);
    assert.match(decl, /#FF5252/, `${selector} must use the hardcoded red`);
    assert.doesNotMatch(decl, /var\(--accent/, `${selector} must not use a theme var`);
  }

  // Struck-through water drop, not the plain SWITCH_ICON used elsewhere.
  assert.match(source, /const WATER_OFF_ICON = /);
});

test("Entry-point badges (Overview A chip, Overview B sidebar list, Overview C sidebar icon) surface a disabled zone without opening the popup", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  // Shared source of truth so every entry point agrees on what "disabled" means.
  assert.match(source, /function irrigationDisabledZones\(\)/);
  assert.match(source, /CONFIG\.controls \|\| \[\]\)\.find\(c => c\.label === "Irrigation"\)/);
  assert.match(source, /d\.state === "unavailable"/);

  // Overview A's bottom pill row.
  assert.ok(elements.has("chip-alert-0") === false); // not every chip gets one hardcoded in markup...
  assert.match(source, /chip-alert-\$\{i\}/); // ...it's templated per control index
  assert.match(cssDeclarations(source, ".chip-alert-dot"), /#FF5252/);
  assert.match(cssDeclarations(source, ".chip-alert-dot"), /display:\s*none/);
  assert.match(cssDeclarations(source, ".chip-alert-dot.visible"), /display:\s*inline-block/);
  assert.match(
    source,
    /if \(c\.label === "Irrigation"\) \{\s*const alertEl = document\.getElementById\(`chip-alert-\$\{i\}`\)/,
  );

  // Overview B does NOT share Overview A's chip DOM — its left sidebar list
  // (_buildOv2Controls/_refreshOv2) is a separate set of elements that mirrors
  // the chip badges rather than reusing them, the same way it already mirrors
  // the on-count badge (#ov2-count-i from #chip-count-i). Caught live: the red
  // dot showed on Overview A and the popup but not Overview B until this
  // mirror was added.
  assert.match(source, /ov2-alert-\$\{i\}/);
  assert.match(cssDeclarations(source, ".ov2-ctrl-alert-dot"), /#FF5252/);
  assert.match(cssDeclarations(source, ".ov2-ctrl-alert-dot"), /display:\s*none/);
  assert.match(cssDeclarations(source, ".ov2-ctrl-alert-dot.visible"), /display:\s*inline-block/);
  const refreshOv2Start = source.indexOf("function _refreshOv2()");
  const refreshOv2End = source.indexOf("\n}", source.indexOf("Disabled-zone badge", refreshOv2Start));
  assert.ok(refreshOv2Start > -1 && refreshOv2End > refreshOv2Start, "_refreshOv2 must be found");
  assert.match(source.slice(refreshOv2Start, refreshOv2End), /irrigationDisabledZones\(\)\.length > 0/);

  // Overview C's pinned sidebar icon.
  assert.match(source, /ov3-sb-alert-\$\{i\}/);
  assert.match(cssDeclarations(source, ".ov3-sb-alert-dot"), /#FF5252/);
  assert.match(cssDeclarations(source, ".ov3-sb-alert-dot"), /display:\s*none/);
  assert.match(cssDeclarations(source, ".ov3-sb-alert-dot.visible"), /display:\s*block/);
  // Opposite corner from .ov3-sb-dot (the on-state glow) so both can show at once.
  assert.match(cssDeclarations(source, ".ov3-sb-dot"), /right:\s*7px/);
  assert.match(cssDeclarations(source, ".ov3-sb-alert-dot"), /left:\s*7px/);
});

test("Climate entry-point badges reuse the same three dots for a Lennox alert, keyed off alertEntity", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Shared source of truth, mirroring irrigationDisabledZones().
  assert.match(source, /function lennoxAlertActive\(\)/);
  assert.match(source, /CONFIG\.controls \|\| \[\]\)\.find\(c => c\.label === "Climate"\)/);
  assert.match(source, /d\.state === "critical"/);

  // Overview A's chip reuses #chip-alert-i, not a new element.
  assert.match(
    source,
    /if \(c\.label === "Irrigation"\) \{[\s\S]*?\} else if \(c\.label === "Climate"\) \{\s*const alertEl = document\.getElementById\(`chip-alert-\$\{i\}`\)/,
  );

  // Overview B's mirror reuses #ov2-alert-i.
  const refreshOv2Start = source.indexOf("function _refreshOv2()");
  const refreshOv2End = source.indexOf("\n}", source.indexOf("Disabled-zone badge", refreshOv2Start));
  assert.match(
    source.slice(refreshOv2Start, refreshOv2End),
    /\} else if \(c\.label === "Climate"\) \{\s*const alertEl = document\.getElementById\(`ov2-alert-\$\{i\}`\)[\s\S]*?lennoxAlertActive\(\)\.length > 0/,
  );

  // Overview C's sidebar dot reuses #ov3-sb-alert-i.
  assert.match(
    source,
    /\} else if \(c\.label === "Climate"\) \{\s*const alertDot = document\.getElementById\(`ov3-sb-alert-\$\{i\}`\)\s*;?\s*if \(alertDot\) alertDot\.classList\.toggle\("visible", lennoxAlertActive\(\)\.length > 0\)/,
  );
});

test("lennoxAlertActive lights only for moderate/critical severities, matching the phone-notification threshold, not info or minor", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const fnStart = source.indexOf("function lennoxAlertActive()");
  assert.ok(fnStart > -1, "lennoxAlertActive must be found");
  const fnEnd = source.indexOf("\n}", fnStart);
  const fnBody = source.slice(fnStart, fnEnd);

  // The dashboard badge originally lit for any state other than
  // none/unavailable/unknown, deliberately including info and minor -- a
  // more permissive bar than the phone/persistent_notification threshold
  // (see lennox-thermostat-alerts.md). Revised on pde's call to match that
  // threshold instead: only moderate or critical light the dot.
  assert.match(fnBody, /d\.state === "critical"/);
  assert.match(fnBody, /d\.state === "moderate"/);
  assert.doesNotMatch(fnBody, /d\.state !== "none"/);
});

test("Overview C Garden card's irrigation row is a non-scrolling 2x3 grid, and marks disabled zones inert", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Regression check: a single scrolling row was rejected outright (six
  // buttons' natural width summed to ~855px against ~561px available, more
  // than min-width tuning could close). The fix is a 2-column x 3-row grid
  // that fits all six without scrolling in either direction.
  const rowDecl = cssDeclarations(source, ".ov3-garden-irrigation-row");
  assert.match(rowDecl, /display:\s*grid/);
  assert.match(rowDecl, /grid-template-columns:\s*1fr 1fr/);
  assert.doesNotMatch(rowDecl, /overflow-x:\s*auto/, "no horizontal scroll expected once six zones fit on-grid");
  assert.doesNotMatch(rowDecl, /justify-content:\s*center/);

  const disabledDecl = cssDeclarations(source, ".ov3-garden-irr-btn.disabled .ov3-garden-irr-label");
  assert.match(disabledDecl, /#FF5252/);

  assert.match(source, /function _ov3ToggleGardenIrr\(entity, btn\)/);
  assert.match(source, /if \(btn\.classList\.contains\("disabled"\)\) return;/);
  assert.match(source, /onclick="_ov3ToggleGardenIrr\(/);

  const refreshStart = source.indexOf("// Sync irrigation toggle on/off state only");
  const refreshEnd = source.indexOf("\n}", refreshStart);
  const refreshBody = source.slice(refreshStart, refreshEnd);
  assert.match(refreshBody, /d\.state === "unavailable"/);
  assert.match(refreshBody, /classList\.toggle\("disabled", isDisabled\)/);
});

test("Garden card's irrigation grid has a static 'Irrigation' heading, not tied to any entity", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Static content, not built by any _buildOv3*/_refreshOv3* function — must
  // appear verbatim in the markup, ahead of the irrigation row it labels.
  const cardStart = source.indexOf('id="ov3-garden-card"');
  const headingIdx = source.indexOf('class="ov3-garden-irr-heading"', cardStart);
  const rowIdx = source.indexOf('id="ov3-garden-irrigation-row"', cardStart);
  assert.ok(headingIdx > -1 && headingIdx < rowIdx, "heading must exist and precede the irrigation row");
  assert.match(source.slice(headingIdx, rowIdx), />Irrigation</);

  const headingDecl = cssDeclarations(source, ".ov3-garden-irr-heading");
  assert.match(headingDecl, /text-transform:\s*uppercase/);
  assert.match(headingDecl, /text-align:\s*center/);
});

// loadNasHelpers: isAdminViewer/nasHealthState/nasChipNeedsAttention/nasHeroTintClass/
// nasDsmLinkVisible/nasFormatTemp/nasFormatPercent/nasFormatTB/nasSafetyText/
// nasUptimeText/nasOpenMoreInfo against a fake stateCache and a fake parent frame, the
// same slice-real-source approach as loadThermostatOverlay above. The mock
// <home-assistant> element carries both a `hass` property (for isAdminViewer) and a
// dispatchEvent method (for nasOpenMoreInfo) so one loader serves every NAS helper.
function loadNasHelpers({ withParentFrame = true, hass = { user: { is_admin: true } } } = {}) {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("function isAdminViewer() {");
  const end = source.indexOf("/**\n * refreshControls", start);
  assert.ok(start > -1 && end > start, "NAS helper functions must be found");
  const helpersSource = source.slice(start, end);

  const stateCache = new Map();
  const dispatchedEvents = [];
  const mockHomeAssistantEl = {
    hass: hass === null ? undefined : hass,
    dispatchEvent: (evt) => dispatchedEvents.push(evt),
  };
  const mockParentDocument = {
    querySelector: (sel) => (sel === "home-assistant" ? mockHomeAssistantEl : null),
  };
  const context = {
    haGetCached: (id) => stateCache.get(id) ?? null,
    haptic: () => {},
    window: withParentFrame ? { parent: { document: mockParentDocument } } : {},
    CustomEvent: FakeCustomEvent,
  };
  vm.createContext(context);
  vm.runInContext(
    `${helpersSource}\n` +
      `globalThis.__isAdminViewer = isAdminViewer;\n` +
      `globalThis.__healthState = nasHealthState;\n` +
      `globalThis.__needsAttention = nasChipNeedsAttention;\n` +
      `globalThis.__heroTintClass = nasHeroTintClass;\n` +
      `globalThis.__dsmLinkVisible = nasDsmLinkVisible;\n` +
      `globalThis.__formatTemp = nasFormatTemp;\n` +
      `globalThis.__formatPercent = nasFormatPercent;\n` +
      `globalThis.__formatTB = nasFormatTB;\n` +
      `globalThis.__safetyText = nasSafetyText;\n` +
      `globalThis.__uptimeText = nasUptimeText;\n` +
      `globalThis.__openMoreInfo = nasOpenMoreInfo;`,
    context,
  );
  return {
    isAdminViewer: context.__isAdminViewer,
    healthState: context.__healthState,
    needsAttention: context.__needsAttention,
    heroTintClass: context.__heroTintClass,
    dsmLinkVisible: context.__dsmLinkVisible,
    formatTemp: context.__formatTemp,
    formatPercent: context.__formatPercent,
    formatTB: context.__formatTB,
    safetyText: context.__safetyText,
    uptimeText: context.__uptimeText,
    openMoreInfo: context.__openMoreInfo,
    setState: (id, state, attributes = {}) => stateCache.set(id, { state, attributes }),
    dispatchedEvents,
  };
}

test("isAdminViewer reads the real parent frame's hass.user.is_admin, and fails closed on any uncertainty", () => {
  assert.equal(loadNasHelpers({ hass: { user: { is_admin: true } } }).isAdminViewer(), true);
  assert.equal(loadNasHelpers({ hass: { user: { is_admin: false } } }).isAdminViewer(), false);
  assert.equal(loadNasHelpers({ hass: { user: {} } }).isAdminViewer(), false); // is_admin missing
  assert.equal(loadNasHelpers({ hass: {} }).isAdminViewer(), false); // .user missing
  // null, not undefined -- passing `hass: undefined` would hit the destructuring default
  // above instead of actually testing an absent .hass.
  assert.equal(loadNasHelpers({ hass: null }).isAdminViewer(), false); // .hass missing entirely
  assert.equal(loadNasHelpers({ withParentFrame: false }).isAdminViewer(), false); // no parent frame at all
  // is_admin present but not strictly boolean true -- must not pass a loose truthy check.
  assert.equal(loadNasHelpers({ hass: { user: { is_admin: "yes" } } }).isAdminViewer(), false);
});

test("nasHealthState normalises to the four-state contract, null for anything else", () => {
  const nas = loadNasHelpers();
  assert.equal(nas.healthState(), null); // no cached state at all
  for (const state of ["Healthy", "Attention", "Critical", "Unknown"]) {
    nas.setState("sensor.nas_health", state);
    assert.equal(nas.healthState(), state);
  }
  nas.setState("sensor.nas_health", "unavailable");
  assert.equal(nas.healthState(), null);
});

test("nasChipNeedsAttention is on only for Attention/Critical, never Healthy or Unknown", () => {
  const nas = loadNasHelpers();
  for (const [state, expected] of [["Healthy", false], ["Attention", true], ["Critical", true], ["Unknown", false]]) {
    nas.setState("sensor.nas_health", state);
    assert.equal(nas.needsAttention(), expected, state);
  }
});

test("nasHeroTintClass covers all four states, falling back to Unknown for anything unrecognised", () => {
  const nas = loadNasHelpers();
  assert.equal(nas.heroTintClass("Healthy"), "nas-hero--healthy");
  assert.equal(nas.heroTintClass("Attention"), "nas-hero--attention");
  assert.equal(nas.heroTintClass("Critical"), "nas-hero--critical");
  assert.equal(nas.heroTintClass("Unknown"), "nas-hero--unknown");
  assert.equal(nas.heroTintClass(null), "nas-hero--unknown");
  assert.equal(nas.heroTintClass("garbage"), "nas-hero--unknown");
});

test("nasDsmLinkVisible matches the native dashboard's three-state rule, wider than the chip glow's two-state rule", () => {
  const nas = loadNasHelpers();
  assert.equal(nas.dsmLinkVisible("Healthy"), false);
  assert.equal(nas.dsmLinkVisible("Attention"), true);
  assert.equal(nas.dsmLinkVisible("Critical"), true);
  assert.equal(nas.dsmLinkVisible("Unknown"), true);
});

test("NAS formatters render live values and all fall back to '—' when unavailable", () => {
  const nas = loadNasHelpers();

  assert.equal(nas.formatTemp("sensor.x"), "—");
  nas.setState("sensor.x", "98.6", { unit_of_measurement: "°F" });
  assert.equal(nas.formatTemp("sensor.x"), "99°F");

  assert.equal(nas.formatPercent("sensor.y"), "—");
  nas.setState("sensor.y", "30.3", { unit_of_measurement: "%" });
  assert.equal(nas.formatPercent("sensor.y"), "30.3%");

  assert.equal(nas.formatTB("sensor.z"), "—");
  nas.setState("sensor.z", "1.159775350784", { unit_of_measurement: "TB" });
  assert.equal(nas.formatTB("sensor.z"), "1.16 TB");

  assert.equal(nas.safetyText("binary_sensor.w"), "—");
  nas.setState("binary_sensor.w", "off");
  assert.equal(nas.safetyText("binary_sensor.w"), "OK");
  nas.setState("binary_sensor.w", "on");
  assert.equal(nas.safetyText("binary_sensor.w"), "Alert");

  assert.equal(nas.uptimeText("sensor.u"), "—");
  nas.setState("sensor.u", new Date(Date.now() - 2 * 86400 * 1000).toISOString());
  assert.equal(nas.uptimeText("sensor.u"), "Up 2d");
});

test("nasOpenMoreInfo dispatches the real hass-more-info event for a NAS sensor row, and fails silently with no parent frame", () => {
  const nas = loadNasHelpers();
  nas.openMoreInfo("sensor.nas01_uptime");
  assert.equal(nas.dispatchedEvents.length, 1);
  assert.equal(nas.dispatchedEvents[0].type, "hass-more-info");
  assert.equal(nas.dispatchedEvents[0].detail.entityId, "sensor.nas01_uptime");
  assert.equal(nas.dispatchedEvents[0].bubbles, true);
  assert.equal(nas.dispatchedEvents[0].composed, true);

  const noParent = loadNasHelpers({ withParentFrame: false });
  assert.doesNotThrow(() => noParent.openMoreInfo("sensor.nas01_uptime"));
  assert.equal(noParent.dispatchedEvents.length, 0);
});

test("controlOnClick routes a NAS-action chip to openNasOverlay(), not the generic popup", () => {
  const custom = loadCustomizations();
  assert.equal(custom.controlOnClick({ action: "nas" }, 7), "openNasOverlay()");
});

test("Overview C sidebar's NAS icon uses the explicit action-based override, not the generic domain fallback", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const fnStart = source.indexOf("function _sbIcon(ctrl)");
  const fnEnd = source.indexOf("\n  const hasPopup", fnStart);
  assert.ok(fnStart > -1 && fnEnd > fnStart, "_sbIcon must be found");
  assert.match(source.slice(fnStart, fnEnd), /if \(ctrl\.action === "nas"\)/);
});

test("NAS chip visibility is gated by isAdminViewer() in every render path, re-checked by both refresh paths, and its glow by nasChipNeedsAttention()", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  // Initial paint (all three chip lists), so the chip never even flashes visible for a
  // non-admin viewer before the first refresh cycle could hide it.
  assert.equal(
    (source.match(/c\.isNasChip && !isAdminViewer\(\)/g) || []).length,
    3,
    "buildControls(), _buildOv2Controls(), and _buildOv3SidebarControls() must each check this at render time",
  );
  // Re-checked every refresh cycle, not just at initial render -- self-corrects if the
  // parent frame hadn't finished hydrating its own hass object yet at first paint.
  assert.match(source, /el\.classList\.toggle\("chip-hidden", !isAdminViewer\(\)\)/);
  assert.match(source, /btn\.classList\.toggle\("chip-hidden", !isAdminViewer\(\)\)/);
  // Glow condition, both refresh paths.
  assert.match(source, /isOn = nasChipNeedsAttention\(\);/); // refreshControls()
  assert.match(source, /\? nasChipNeedsAttention\(\)/); // _refreshOv3SidebarControls()
});

test("Escape key closes the NAS overlay, same as every other popup", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.match(source, /if \(document\.getElementById\("nas-overlay"\)\?\.classList\.contains\("open"\)\)\s+closeNasOverlay\(\);/);
});

test("openNasOverlay refreshes the overlay before opening it; closeNasOverlay only closes on a genuine backdrop tap", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const openStart = source.indexOf("function openNasOverlay()");
  const openBody = source.slice(openStart, source.indexOf("\n}", openStart) + 2);
  assert.match(openBody, /refreshNasOverlay\(\);/);
  assert.match(openBody, /getElementById\("nas-overlay"\)\.classList\.add\("open"\)/);

  const closeStart = source.indexOf("function closeNasOverlay(e)");
  const closeBody = source.slice(closeStart, source.indexOf("\n}", closeStart) + 2);
  assert.match(closeBody, /e\.target !== document\.getElementById\("nas-overlay"\)/);
});

test("NAS overlay's DSM link opens the exact configured DSM URL in a new browsing context, for the native dashboard's three-state rule", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.match(
    source,
    /id="nas-dsm-btn" onclick="window\.open\('https:\/\/192\.168\.4\.106:5001', '_blank'\)"/,
  );
});

test("NAS overlay's hero, DSM-update tile, and fan-mode tile stay inert -- no onclick, no more-info dispatch", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const heroStart = source.indexOf('<div class="nas-hero" id="nas-hero">');
  const heroEnd = source.indexOf("</div>", source.indexOf('id="nas-hero-label"', heroStart));
  assert.ok(heroStart > -1 && heroEnd > heroStart, "NAS hero markup must be found");
  assert.doesNotMatch(source.slice(heroStart, heroEnd), /onclick=/);

  const refreshStart = source.indexOf("function refreshNasOverlay()");
  const refreshEnd = source.indexOf("\n/**\n * openNasOverlay", refreshStart);
  assert.ok(refreshStart > -1 && refreshEnd > refreshStart, "refreshNasOverlay must be found");
  const refreshBody = source.slice(refreshStart, refreshEnd);
  assert.match(refreshBody, /tile\("DSM Update", .*?, null\)/);
  assert.match(refreshBody, /tile\("Fan Mode", .*?, null\)/);
});

test("NAS chip's needs-attention glow is hardcoded against theming, distinct from every other chip's accent-based .on state", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const decl = cssDeclarations(source, ".chip.chip-nas.on");
  assert.match(decl, /#ff5252/i);
  assert.doesNotMatch(decl, /var\(--accent/i);
});

test("NAS overlay scrolls internally rather than overflowing a vertically centered popup -- found live: every row renders expanded at once, unlike the accordion-style popups", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const decl = cssDeclarations(source, ".popup--nas");
  assert.match(decl, /overflow-y:\s*auto/);
  assert.match(decl, /max-height:\s*\d+(\.\d+)?vh/);
});

test("toggleSubEntity's optimistic label respects a light with no brightness", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // The generic toggle used to write a hardcoded "100%" when switching a light
  // on, which was harmless while every light in the Lights chip was a template
  // light with a brightness channel. The 26 Crestron panel-slot loads are
  // on/off only, so that literal would claim a dim level that cannot exist.
  const toggle = source.slice(
    source.indexOf("async function toggleSubEntity"),
    source.indexOf("async function toggleSubEntity") + 3000,
  );
  assert.doesNotMatch(
    toggle,
    /pctEl\.textContent = isOn \? fmtOff\(\) : "100%"/,
    "optimistic label must not hardcode a percentage",
  );
  assert.match(toggle, /getLightCaps\(haGetCached\(s\.entity\)\)\.hasBrightness/);
});

test("Area Off is offered on Lights accordion rows only, and stops the tap from expanding the room", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const openStart = source.indexOf("async function openPopup(i)");
  const openEnd = source.indexOf("// ── Flat list or noRoomGrouping subGroups", openStart);
  assert.ok(openStart > -1 && openEnd > openStart, "openPopup's accordion block must be found");
  const accordionBlock = source.slice(openStart, openEnd);

  // Gated the same way the Music chip's All Off row is: Climate, Covers and
  // Purifier share this accordion and have no single "off" that means the same
  // thing, so the button must not be emitted into their rows.
  assert.match(accordionBlock, /const areaOffBtn = \(rid, startIdx, count\) => !isLightControl \? '' :/);
  assert.match(accordionBlock, /onclick="event\.stopPropagation\(\);areaOff\(/,
    "the tap must not also toggle the accordion open");
  assert.match(accordionBlock, />Area Off</);
});

test("Area Off sends turn_off only to the lights in that room that are on", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("async function areaOff(i, roomId, startIdx, count)");
  assert.ok(start > -1, "areaOff must be found");
  const body = source.slice(start, source.indexOf("\n}\n", start));

  // Scoped to this room's slice of _flatSubs, not the whole chip.
  assert.match(body, /c\._flatSubs\[j\]/);
  assert.match(body, /for \(let k = 0; k < count; k\+\+\)/);
  assert.match(body, /const j = startIdx \+ k/);

  // A rendered card's class is the better answer than the cache when both are
  // available, because it carries an optimistic tap HA has not confirmed yet.
  assert.match(body, /card\s*\n?\s*\? card\.classList\.contains\("on"\)/);
  assert.match(body, /haGetCached\(s\.entity\)\?\.state/);

  // Only the on ones are sent, and the service is turn_off — never a toggle,
  // which on a Crestron load would switch a light the user can already see is
  // off back on.
  assert.match(body, /if \(isOn\) targets\.push/);
  assert.match(body, /haService\("light", "turn_off", \{ entity_id: targets\.map\(t => t\.entity\) \}\)/);
  assert.doesNotMatch(body, /"toggle"/);
});

test("Area Off repaints its cards and its own row before waiting on HA", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("async function areaOff(i, roomId, startIdx, count)");
  const body = source.slice(start, source.indexOf("\n}\n", start));

  // Every press behind these entities is serialized on the Crestron side and
  // waits for feedback, so a room of five takes seconds. Both repaints must
  // come before the await or the button looks like it missed.
  const paint = body.indexOf("updateMushroomCard(i, t.j, false");
  const row = body.indexOf("setRoomRowActive(roomId, 0)");
  const call = body.indexOf("await haService");
  assert.ok(paint > -1 && row > -1 && call > -1, "all three steps must be present");
  assert.ok(paint < call, "cards must be repainted before the service call");
  assert.ok(row < call, "the row must be repainted before the service call");
});

test("the 'N on' badge and the Area Off button are written by one function, at every site that updates either", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");

  // Two views of one number. A visible Area Off on a room the badge says is
  // dark is worse than no button at all, so no call site is allowed to write
  // the badge directly and leave the button behind.
  assert.match(source, /function setRoomRowActive\(roomId, activeCount\)/);
  const helper = source.slice(
    source.indexOf("function setRoomRowActive(roomId, activeCount)"),
    source.indexOf("\n}\n", source.indexOf("function setRoomRowActive(roomId, activeCount)")),
  );
  assert.match(helper, /room-badge-\$\{roomId\}/);
  assert.match(helper, /room-off-\$\{roomId\}/);

  const direct = source.match(/document\.getElementById\(`room-badge-\$\{[^}]+\}`\)/g) || [];
  assert.equal(direct.length, 1, "only setRoomRowActive may look up an accordion row badge");
});

test("Screensaver's blank mode has its own overlay and is closed unconditionally on dismiss", () => {
  // The upstream screensaver engine's other modes (overview1, nowplaying,
  // weather, ...) each launch an existing view/overlay; _ssDismiss() only
  // ever calls switchOverview(0) to leave them, which happens to cover
  // overview1/2/3 but not the rest -- a pre-existing gap in modes this fork
  // didn't add. "blank" has no existing view to reuse, so it gets a
  // dedicated overlay and _ssDismiss() must close it explicitly, the same
  // class of "handler calls a function that doesn't do what's needed" bug
  // the Escape-handler test above guards against.
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);

  assert.ok(elements.has("screensaver-blank-overlay"), "the blank-mode overlay element must exist");
  assert.match(
    cssDeclarations(source, "#screensaver-blank-overlay"),
    /position:\s*fixed/,
  );
  assert.match(
    cssDeclarations(source, "#screensaver-blank-overlay.open"),
    /opacity:\s*1/,
  );

  assert.match(source, /blank:\s*\(\)\s*=>\s*\{\s*_ssShowBlank\(\);\s*\},/, "_SS_LAUNCHERS.blank must call _ssShowBlank()");
  assert.match(source, /function _ssShowBlank\(\)/);
  assert.match(source, /function _ssHideBlank\(\)/);

  const dismissStart = source.indexOf("function _ssDismiss()");
  const dismissEnd = source.indexOf("\n}", dismissStart);
  assert.ok(dismissStart > -1 && dismissEnd > dismissStart, "_ssDismiss must be found");
  assert.match(source.slice(dismissStart, dismissEnd), /_ssHideBlank\(\);/, "_ssDismiss() must close the blank overlay unconditionally");

  // Settings-panel entry: reachable and wired to the real mode key.
  assert.match(source, /toggleScreensaverMode\('blank'\); event\.preventDefault\(\)/);
  assert.match(source, /<input type="radio" value="blank" id="ssm-blank">/);
});

test("Screensaver defaults to on, 5 minutes, blank-only for any device with no saved settings", () => {
  // Only takes effect for a fresh localStorage -- an existing device that
  // already has homie_dashboard_settings saved keeps whatever it was set to,
  // since loadSettings() spreads stored values over these defaults.
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("const SETTINGS_DEFAULTS = {");
  const end = source.indexOf("\n};", start);
  assert.ok(start > -1 && end > start, "SETTINGS_DEFAULTS must be found");
  const block = source.slice(start, end);

  assert.match(block, /screensaverEnabled:\s*true,/);
  assert.match(block, /screensaverDelay:\s*5,/);
  assert.match(block, /screensaverModes:\s*\["blank"\],/);
});

/* ── Render scheduling ──────────────────────────────────────────────────────
 * These execute the real block out of homie-dashboard.html rather than
 * asserting on its source text, because the thing worth protecting is the
 * behaviour: a state_changed event for an entity nothing displays must not
 * cost a render, and a burst must cost exactly one.
 */

function loadRenderScheduling(config) {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("/* ─── RENDER SCHEDULING");
  const endMarker = "let stateCache = new StateCache();";
  const end = source.indexOf(endMarker);
  assert.ok(start !== -1, "render-scheduling block must exist");
  assert.ok(end > start, "stateCache must be constructed after the block");
  const block = source.slice(start, end + endMarker.length);

  const frames = [];
  let obscured = false;
  const context = {
    console,
    CONFIG: config,
    requestAnimationFrame: (fn) => frames.push(fn),
    document: {
      getElementById: (id) =>
        id === "screensaver-blank-overlay"
          ? { classList: { contains: () => obscured } }
          : null,
    },
    refreshAllUI: () => { context.__renders = (context.__renders || 0) + 1; },
  };
  vm.createContext(context);
  vm.runInContext(`${block}
    globalThis.__api = {
      entityAffectsUI, scheduleUIRefresh, stateCache,
      configEntities: _configEntities,
      setRendered: (s) => { _renderedEntities = s; },
    };`, context);

  return {
    api: context.__api,
    renders: () => context.__renders || 0,
    flush: () => { const f = frames.splice(0); f.forEach((fn) => fn()); },
    pendingFrames: () => frames.length,
    setObscured: (v) => { obscured = v; },
  };
}

test("render filter admits configured entities and rejects unrelated ones", () => {
  const config = loadConfig();
  const { api } = loadRenderScheduling(config);

  // Sampled from the live instance on 2026-09-22: these four accounted for
  // 62 of 96 state_changed events in two minutes and appear nowhere in the UI.
  for (const noisy of [
    "lennoxs30.state",
    "lennoxs30.conn_192_168_4_126",
    "sensor.third_reality_inc_3rsp02064z_voltage",
    "sensor.third_reality_inc_3rsp02064z_voltage_2",
  ]) {
    assert.equal(api.entityAffectsUI(noisy), false, `${noisy} must not trigger a render`);
  }

  assert.ok(api.configEntities.size > 50, "CONFIG sweep must find the displayed entities");
  assert.equal(api.entityAffectsUI(config.alarmEntity), true, "alarm entity must trigger a render");
});

test("entities read during the last render are admitted even if CONFIG never names them", () => {
  const { api } = loadRenderScheduling(loadConfig());
  const adHoc = "sensor.not_in_config_at_all";

  assert.equal(api.entityAffectsUI(adHoc), false);
  // A render pass reads it → it joins the observed set on the next swap.
  api.setRendered(new Set([adHoc]));
  assert.equal(api.entityAffectsUI(adHoc), true,
    "observed-read set must cover entities CONFIG does not name by literal id");
});

test("stateCache records every read, including direct .get() callers", () => {
  const { api } = loadRenderScheduling(loadConfig());
  api.stateCache.set("light.kitchen_cabinet", { state: "on" });
  api.stateCache.get("light.kitchen_cabinet");   // the 16 direct call sites
  api.setRendered(new Set());
  // The read landed in the in-flight pass; prove get() still returns the value.
  assert.deepEqual(api.stateCache.get("light.kitchen_cabinet"), { state: "on" });
  // Not instanceof: the block runs in its own vm realm, so its Map intrinsic
  // is a different object than this file's. The contract that matters is that
  // the 108 existing call sites keep working, so exercise them directly.
  assert.equal(api.stateCache.has("light.kitchen_cabinet"), true);
  assert.equal(api.stateCache.size, 1);
  api.stateCache.forEach((v, k) => assert.equal(k, "light.kitchen_cabinet"));
  api.stateCache.delete("light.kitchen_cabinet");
  assert.equal(api.stateCache.get("light.kitchen_cabinet"), undefined);
});

test("a burst of events coalesces into exactly one render", () => {
  const h = loadRenderScheduling(loadConfig());
  for (let i = 0; i < 13; i++) h.api.scheduleUIRefresh();  // measured peak burst
  assert.equal(h.pendingFrames(), 1, "13 requests must queue one animation frame");
  h.flush();
  assert.equal(h.renders(), 1, "13 requests must produce one render");
});

test("renders are dropped while the blank screensaver covers the screen", () => {
  const h = loadRenderScheduling(loadConfig());
  h.setObscured(true);
  h.api.scheduleUIRefresh();
  h.flush();
  assert.equal(h.renders(), 0, "nothing should paint behind an opaque screensaver");

  // Coming out of the screensaver catches up in a single render.
  h.setObscured(false);
  h.api.scheduleUIRefresh();
  h.flush();
  assert.equal(h.renders(), 1);
});

/* ── Always-running work ────────────────────────────────────────────────────
 * Every overlay on this dashboard hides itself with opacity, not display:none,
 * and CSS animations keep running on an opacity:0 element. On a wall panel
 * that never reboots, anything infinite and ungated runs for the life of the
 * device. These three guards are easy to regress by accident.
 */

test("closing the weather screen tears its particles down", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const body = source.match(/function closeWeatherFS\(\)\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(body, "closeWeatherFS must exist");

  for (const id of ["wfs-rain-wrap", "wfs-snow-wrap", "wfs-fog-wrap", "wfs-stars-wrap",
                    "wfs-dust-wrap", "wfs-lightning-wrap", "wfs-bg-clouds"]) {
    assert.match(body, new RegExp(id),
      `closeWeatherFS must clear #${id} or its particles animate forever`);
    assert.match(source, new RegExp(`id="${id}"`), `#${id} must exist in the markup`);
  }
  assert.match(body, /innerHTML\s*=\s*""/, "the wrappers must actually be emptied");
});

test("solar flow dots do not animate while the solar screen is closed", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  // stroke-dashoffset cannot be composited, so each frame costs main-thread
  // SVG geometry plus a re-raster. The markup is static and always present.
  assert.match(source, /@keyframes sfs-flow-dot[\s\S]*?stroke-dashoffset/,
    "guard assumes sfs-flow-dot animates stroke-dashoffset");
  assert.match(source, /#solar-fs-overlay:not\(\.open\)\s+\.sfs-flow-dot\s*\{\s*animation:\s*none/,
    "closed solar overlay must switch its flow dots off");
  assert.doesNotMatch(source, /\.sfs-dot-battery/,
    "dead battery-dot rules match no markup and should stay deleted");
});

test("no full-viewport backdrop-filter hides behind near-opaque black", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  // Strip comments first: both rules carry a note saying why the property is
  // absent, and the note names the property.
  const declarationsOnly = (sel) => cssDeclarations(source, sel).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(declarationsOnly(".popup-overlay"), /backdrop-filter/,
    ".popup-overlay is 0.85 black over the blur; 8 of them exist at once");
  assert.doesNotMatch(declarationsOnly(".daily-header"), /backdrop-filter/,
    ".daily-header blurs #daily-overlay's flat opaque background, a visual no-op");
});

/* ── Compressed state wire format ───────────────────────────────────────────
 * subscribe_entities pushes deltas, not full state objects. Every other call
 * site in the dashboard expects a full state object, so these two helpers are
 * the seam. Getting them wrong shows up as a silently wrong dashboard rather
 * than an error, which is exactly why they are pinned here.
 *
 * Verified once against the live instance on 2026-09-22: 764 snapshot
 * entities expanded with zero mismatches against /api/states, and 55 real
 * delta merges with no dropped attributes. These fixtures reproduce that
 * shape offline so the suite stays hermetic.
 */

function loadWireHelpers(cache) {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("/* ─── COMPRESSED STATE WIRE FORMAT");
  const endMarker = "function _applyCompressedDiff(entityId, diff) {";
  assert.ok(start !== -1, "wire-format block must exist");
  const end = source.indexOf("\n}", source.indexOf(endMarker)) + 2;

  const context = { console, stateCache: { peek: (id) => cache.get(id) } };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)}
     globalThis.__api = { _expandCompressedState, _applyCompressedDiff };`,
    context,
  );
  return context.__api;
}

test("compressed snapshot expands to a full state object", () => {
  const { _expandCompressedState } = loadWireHelpers(new Map());
  const state = _expandCompressedState("light.kitchen_cabinet", {
    s: "on",
    a: { brightness: 200, friendly_name: "Cabinet" },
    lc: 1790133813.7136395,
    c: "01M364MGEHZT9BHPWYJX4MJP9T",
  });

  assert.equal(state.entity_id, "light.kitchen_cabinet");
  assert.equal(state.state, "on");
  assert.equal(state.attributes.brightness, 200);
  assert.equal(state.attributes.friendly_name, "Cabinet");
  // _camMotionPoll() feeds last_changed straight to new Date(). The wire sends
  // float unix SECONDS; passing that through unconverted dates motion to 1970.
  assert.ok(!Number.isNaN(new Date(state.last_changed).getTime()),
    "last_changed must be something new Date() accepts");
  assert.equal(new Date(state.last_changed).getUTCFullYear(), 2026);
  // last_updated is omitted on the wire when it equals last_changed.
  assert.equal(state.last_updated, state.last_changed);
});

test("an absent attributes map expands to an empty object, never undefined", () => {
  const { _expandCompressedState } = loadWireHelpers(new Map());
  const state = _expandCompressedState("sensor.bare", { s: "42" });
  // Compared by keys, not deepEqual: the block runs in its own vm realm, so
  // its Object.prototype differs and deepStrictEqual rejects on that alone.
  assert.ok(state.attributes && typeof state.attributes === "object",
    "call sites read .attributes?.x without guarding the map");
  assert.equal(Object.keys(state.attributes).length, 0);
  assert.equal(state.last_changed, undefined);
});

test("a delta merges onto cached state instead of replacing it", () => {
  const cache = new Map([["climate.office", {
    entity_id: "climate.office",
    state: "heat",
    attributes: { temperature: 68, fan_mode: "auto", friendly_name: "Office" },
    last_changed: "2026-09-22T10:00:00.000Z",
  }]]);
  const { _applyCompressedDiff } = loadWireHelpers(cache);

  const merged = _applyCompressedDiff("climate.office", {
    "+": { s: "cool", a: { temperature: 72 }, lc: 1790133813.7136395 },
  });

  assert.equal(merged.state, "cool");
  assert.equal(merged.attributes.temperature, 72, "changed attribute must update");
  // The wire carries only what changed; rebuilding from the delta alone would
  // silently drop every attribute that stayed the same.
  assert.equal(merged.attributes.fan_mode, "auto", "untouched attribute must survive");
  assert.equal(merged.attributes.friendly_name, "Office");
  assert.equal(new Date(merged.last_changed).getUTCFullYear(), 2026);
});

test("a delta can remove attributes and can omit the state", () => {
  const cache = new Map([["light.lamp", {
    entity_id: "light.lamp",
    state: "on",
    attributes: { brightness: 200, effect: "rainbow" },
    last_changed: "2026-09-22T10:00:00.000Z",
    last_updated: "2026-09-22T10:00:00.000Z",
  }]]);
  const { _applyCompressedDiff } = loadWireHelpers(cache);

  const merged = _applyCompressedDiff("light.lamp", { "-": { a: ["effect"] } });
  assert.equal(merged.state, "on", "omitted state must fall back to the cached one");
  assert.equal("effect" in merged.attributes, false, "removed attribute must be gone");
  assert.equal(merged.attributes.brightness, 200);
  assert.equal(merged.last_changed, "2026-09-22T10:00:00.000Z", "unchanged timestamp must survive");
});

test("a delta for an entity with no cached state returns null rather than guessing", () => {
  const { _applyCompressedDiff } = loadWireHelpers(new Map());
  assert.equal(_applyCompressedDiff("sensor.never_seen", { "+": { s: "1" } }), null);
});

test("the handshake subscribes to entities and no longer calls get_states", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.match(source, /type:\s*"subscribe_entities"/, "must use the entity subscription");
  assert.doesNotMatch(source, /type:\s*"get_states"/,
    "the subscription's first message is the snapshot; a get_states round trip is redundant");
  assert.doesNotMatch(source, /type:\s*"subscribe_events",\s*\n?\s*event_type:\s*"state_changed"/,
    "state_changed sends full state objects and was the thing being replaced");
  // The seed arrives AS an event and is what sets _wsReady, so a _wsReady
  // guard at the top of the event case would block the message it waits for.
  assert.doesNotMatch(source, /case "event":\s*\n\s*if \(!_wsReady\) break;/,
    "a _wsReady guard here deadlocks the seed snapshot");
});

test("closed overlays are skipped by the renderer", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  // The semicolon matters: the comment above the rule also says
  // "content-visibility: hidden", and matching that finds the prose, not the CSS.
  const at = source.indexOf("content-visibility: hidden;");
  assert.notEqual(at, -1, "a content-visibility rule for closed overlays must exist");
  // The selector list is everything back to the previous rule's closing brace.
  const block = source.slice(source.lastIndexOf("}", at) + 1, at);
  for (const sel of [".popup-overlay", ".settings-overlay", "#daily-overlay",
                     "#weather-fs-overlay", "#solar-fs-overlay", "#nowplaying-overlay"]) {
    assert.ok(block.includes(`${sel}:not(.open)`),
      `${sel} is laid out permanently unless it is in this rule`);
  }
  // Deliberately excluded: not .open-gated, and pre-built so the first swipe
  // is instant. Adding them here would trade a real cost for a visible one.
  for (const sel of ["#overview2", "#overview3"]) {
    // Selector form, not the bare id: the comment above the rule names both
    // of these while explaining why they are excluded.
    assert.ok(!block.includes(`${sel}:not(.open)`),
      `${sel} must stay out of the content-visibility rule`);
  }
});

// The two A/V bubbles gained real entities on 2026-09-29 (issue #30), which
// makes their configuration load-bearing rather than incidental: the flags below
// are the difference between a glow and a toggle that stops the Harmony hub.

test("the All AirPlay bubble glows from the six audio switches and never fires the off branch", () => {
  const config = loadConfig();
  const scenes = (config.controls || [])
    .filter(c => c.isSceneChip)
    .flatMap(c => (c.subGroups || []).flatMap(g => g.scenes || []));
  const airplay = scenes.find(s => s.activate === "script.all_rooms_airplay");
  assert.ok(airplay, "the All AirPlay bubble must still be configured");

  // Array.from because config.js is evaluated in its own vm realm, so its
  // arrays carry a different Array.prototype and deepEqual fails on prototype
  // identity alone even when every element matches.
  assert.deepEqual(Array.from(airplay.entities), [
    "switch.crestron_kitchen_audio",
    "switch.crestron_outdoor_kitchen_audio",
    "switch.crestron_master_bed_audio",
    "switch.crestron_master_bath_audio",
    "switch.crestron_studio_audio",
    "switch.crestron_courtyard_audio",
  ], "all six zones, or the glow speaks for rooms it cannot see");
  assert.equal(airplay.allMustBeOn, true, "any-on would light this the moment one room played");
  assert.equal(airplay.activateOnly, true, "without this, a tap while lit turns every room off and stops Harmony");
});

test("the AV Off bubble keeps an empty affected list on purpose", () => {
  // sceneIsOn() answers "is any of this on", or with allMustBeOn "is all of it
  // on". Neither is the question an off button wants, which is "is anything
  // left to turn off". Listing the six switches here would light this bubble
  // while the house was making noise, reading as "AV Off is active".
  const config = loadConfig();
  const scenes = (config.controls || [])
    .filter(c => c.isSceneChip)
    .flatMap(c => (c.subGroups || []).flatMap(g => g.scenes || []));
  const avOff = scenes.find(s => s.activate === "script.all_av_off");
  assert.ok(avOff, "the AV Off bubble must still be configured");
  assert.deepEqual(Array.from(avOff.entities), []);
});

// ── TV chip: Samsung section ────────────────────────────────────────────

test("the TV chip names the Samsung screen entities, not the Music Assistant speaker", () => {
  const chip = loadConfig().controls.find(c => c.action === "harmony");
  assert.equal(chip.entity, "remote.harmony_hub");
  assert.equal(chip.tv.player, "media_player.living_room_tv");
  assert.equal(chip.tv.remote, "remote.living_room_tv");
  assert.deepEqual(
    JSON.parse(JSON.stringify(chip.tv.pad)),
    {
      up: "KEY_UP", down: "KEY_DOWN", left: "KEY_LEFT", right: "KEY_RIGHT",
      ok: "KEY_ENTER", back: "KEY_RETURN", home: "KEY_HOME", menu: "KEY_MENU",
    },
  );
  assert.ok(Array.isArray(chip.tv.shortcuts));
  for (const s of chip.tv.shortcuts) {
    assert.ok(s.label && s.value);
    assert.ok(["key", "source", "app"].includes(s.kind));
  }
});

test("the TV state line tells on, off and unreachable apart, and never reads as an error", () => {
  const { tvStateLine, tvIsOn } = loadCustomizations();
  assert.equal(tvStateLine("on").text, "TV on");
  assert.equal(tvStateLine("on").on, true);
  assert.equal(tvStateLine("off").text, "TV off");
  assert.equal(tvStateLine("off").on, false);
  for (const s of ["unavailable", "unknown", undefined, null]) {
    assert.equal(tvStateLine(s).text, "TV off or unreachable");
    assert.equal(tvStateLine(s).on, false);
    assert.equal(tvIsOn(s), false);
  }
  assert.equal(tvIsOn("playing"), true);
  assert.equal(tvIsOn("off"), false);
});

test("the TV chip glows for a lit screen or a running Harmony Activity, and for nothing else", () => {
  const { tvChipIsOn } = loadCustomizations();
  assert.equal(tvChipIsOn("on", "off"), true, "screen on from its own remote, Harmony idle");
  assert.equal(tvChipIsOn("off", "on"), true, "Activity running, screen not yet reporting");
  assert.equal(tvChipIsOn("unavailable", "on"), true);
  assert.equal(tvChipIsOn("on", undefined), true);
  assert.equal(tvChipIsOn("off", "off"), false);
  assert.equal(tvChipIsOn("unavailable", "off"), false);
  assert.equal(tvChipIsOn(undefined, undefined), false);
});

test("a shortcut resolves to the service call for its kind", () => {
  const { tvShortcutCall } = loadCustomizations();
  const tv = { player: "media_player.x", remote: "remote.x" };
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(plain(tvShortcutCall({ label: "A", kind: "key", value: "KEY_HDMI1" }, tv)), {
    domain: "remote", service: "send_command", data: { entity_id: "remote.x", command: "KEY_HDMI1" },
  });
  assert.deepEqual(plain(tvShortcutCall({ label: "B", kind: "source", value: "HDMI" }, tv)), {
    domain: "media_player", service: "select_source", data: { entity_id: "media_player.x", source: "HDMI" },
  });
  assert.deepEqual(plain(tvShortcutCall({ label: "C", kind: "app", value: "abc" }, tv)), {
    domain: "media_player", service: "play_media",
    data: { entity_id: "media_player.x", media_content_type: "app", media_content_id: "abc" },
  });
  assert.equal(tvShortcutCall({ label: "D", kind: "nonsense", value: "x" }, tv), null);
  assert.equal(tvShortcutCall({ label: "E", kind: "key" }, tv), null);
  assert.equal(tvShortcutCall(null, tv), null);
});

// loadTvPanel: the real Samsung block against a fake DOM, a fake state cache
// and a recording haService, the way loadAvPanel does it.
function loadTvPanel({ shortcuts } = {}) {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("const TV_POWER_TIMEOUT_MS");
  const end = source.indexOf("/* ─── END TV CONTROL (Samsung) ─── */", start);
  assert.ok(start > -1 && end > start, "the Samsung TV block must be found");

  const els = {};
  const el = (id) => (els[id] ||= {
    textContent: "", innerHTML: "", disabled: false, hidden: false, className: "",
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, on) { on ? this._set.add(c) : this._set.delete(c); },
    },
  });
  const chip = JSON.parse(JSON.stringify(loadConfig().controls.find(c => c.action === "harmony")));
  if (shortcuts) chip.tv.shortcuts = shortcuts;
  const calls = [];
  const feedback = [];
  const timers = [];
  const stateCache = new Map();
  let release = null;
  const api = { hold: false, result: true };
  const context = {
    activeControls: [{ label: "Lights" }, chip],
    document: { getElementById: el },
    haptic: () => {},
    escapeHtml: (v) => String(v),
    HOMIE_CUSTOM: loadCustomizations(),
    haGetCached: (id) => stateCache.get(id) ?? null,
    haService: (domain, service, data) => {
      calls.push({ domain, service, data });
      return api.hold ? new Promise((r) => { release = () => r(api.result); }) : Promise.resolve(api.result);
    },
    setTVFeedback: (msg, cls) => feedback.push({ msg, cls }),
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id) => { if (id) timers[id - 1].cleared = true; },
  };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)}\n` +
      `globalThis.__api = { tvChipIsOn, refreshOpenTVControl, tvPadPress, tvShortcut, tvPowerToggle, _tvBuildShortcuts, _tvClearPowerPending };`,
    context,
  );
  return Object.assign(api, context.__api, {
    el, calls, feedback, timers, chip,
    release: () => release(),
    has: (id, cls) => el(id).classList._set.has(cls),
    set: (id, state) => stateCache.set(id, { state, attributes: {} }),
    open() { el("tv-control-overlay").classList.add("open"); this._tvBuildShortcuts(); this.refreshOpenTVControl(); },
  });
}

const TV_PAD_IDS = ["up", "down", "left", "right", "ok", "back", "home", "menu"];

test("the TV overlay has a pad button for every configured key, in the existing button style", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const elements = dashboardElementsById(source);
  const pad = loadConfig().controls.find(c => c.action === "harmony").tv.pad;
  assert.deepEqual(Object.keys(pad).sort(), [...TV_PAD_IDS].sort());
  for (const id of TV_PAD_IDS) {
    const btn = elements.get(`tv-pad-${id}`);
    assert.ok(btn, `pad button ${id} must exist`);
    assert.equal(btn.className, "tv-action-btn");
    assert.equal(btn.onclick, `tvPadPress('${id}')`);
  }
  assert.equal(elements.get("tv-action-power").onclick, "tvPowerToggle()");
});

test("the Samsung section paints real state, and disables the pad while the TV is off or unreachable", () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "off");
  tv.open();
  assert.equal(tv.el("tv-state").textContent, "TV off");
  assert.equal(tv.has("tv-action-power", "active"), false);
  assert.equal(tv.el("tv-power-label").textContent, "TV ON");
  for (const id of TV_PAD_IDS) assert.equal(tv.el(`tv-pad-${id}`).disabled, true, id);

  tv.set("media_player.living_room_tv", "on");
  tv.refreshOpenTVControl();
  assert.equal(tv.el("tv-state").textContent, "TV on");
  assert.equal(tv.has("tv-state", "on"), true);
  assert.equal(tv.has("tv-action-power", "active"), true);
  assert.equal(tv.el("tv-power-label").textContent, "TV OFF");
  for (const id of TV_PAD_IDS) assert.equal(tv.el(`tv-pad-${id}`).disabled, false, id);

  tv.set("media_player.living_room_tv", "unavailable");
  tv.refreshOpenTVControl();
  assert.equal(tv.el("tv-state").textContent, "TV off or unreachable");
  for (const id of TV_PAD_IDS) assert.equal(tv.el(`tv-pad-${id}`).disabled, true, id);
});

test("the Samsung section does not paint while the overlay is closed", () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "on");
  tv.refreshOpenTVControl();
  assert.equal(tv.el("tv-state").textContent, "");
});

test("each pad press sends exactly one key to the Samsung remote entity", async () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "on");
  tv.open();
  const expected = {
    up: "KEY_UP", down: "KEY_DOWN", left: "KEY_LEFT", right: "KEY_RIGHT",
    ok: "KEY_ENTER", back: "KEY_RETURN", home: "KEY_HOME", menu: "KEY_MENU",
  };
  for (const id of TV_PAD_IDS) await tv.tvPadPress(id);
  assert.equal(tv.calls.length, TV_PAD_IDS.length);
  TV_PAD_IDS.forEach((id, n) => {
    assert.equal(tv.calls[n].domain, "remote");
    assert.equal(tv.calls[n].service, "send_command");
    assert.equal(tv.calls[n].data.entity_id, "remote.living_room_tv");
    assert.equal(tv.calls[n].data.command, expected[id]);
  });
  assert.equal(tv.feedback.length, 0, "a press that worked says nothing");
});

test("a second pad press goes out while the first is still in flight, and the pad stays enabled", () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "on");
  tv.open();
  tv.hold = true;
  tv.tvPadPress("down");
  tv.tvPadPress("down");
  tv.refreshOpenTVControl();
  assert.equal(tv.calls.length, 2);
  assert.equal(tv.el("tv-pad-down").disabled, false);
});

test("a pad press does nothing while the TV is off, and an unknown pad id sends nothing", async () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "off");
  tv.open();
  await tv.tvPadPress("up");
  tv.set("media_player.living_room_tv", "on");
  await tv.tvPadPress("volume");
  assert.equal(tv.calls.length, 0);
});

test("a pad press whose call failed says so", async () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "on");
  tv.open();
  tv.result = false;
  await tv.tvPadPress("up");
  assert.equal(tv.feedback.at(-1).cls, "error");
});

test("an empty shortcut list renders no shortcut area", () => {
  const tv = loadTvPanel({ shortcuts: [] });
  tv.set("media_player.living_room_tv", "on");
  tv.open();
  assert.equal(tv.el("tv-shortcuts").hidden, true);
  assert.equal(tv.el("tv-shortcuts").innerHTML, "");
});

test("shortcuts render from config, call their service, and report a failure", async () => {
  const tv = loadTvPanel({ shortcuts: [
    { label: "Cable", kind: "key", value: "KEY_HDMI1" },
    { label: "Films", kind: "app", value: "app-id" },
    { label: "Broken", kind: "nonsense", value: "x" },
  ] });
  tv.set("media_player.living_room_tv", "on");
  tv.open();
  assert.equal(tv.el("tv-shortcuts").hidden, false);
  assert.match(tv.el("tv-shortcuts").innerHTML, /tvShortcut\(0\).*Cable.*tvShortcut\(1\).*Films/s);
  assert.equal(tv.el("tv-shortcut-0").disabled, false);

  await tv.tvShortcut(0);
  assert.equal(tv.calls[0].service, "send_command");
  assert.equal(tv.calls[0].data.command, "KEY_HDMI1");
  assert.equal(tv.feedback.at(-1).cls, "success");

  tv.result = false;
  await tv.tvShortcut(1);
  assert.equal(tv.calls[1].service, "play_media");
  assert.equal(tv.calls[1].data.media_content_id, "app-id");
  assert.equal(tv.feedback.at(-1).msg, "Films failed");
  assert.equal(tv.feedback.at(-1).cls, "error");

  await tv.tvShortcut(2);
  assert.equal(tv.calls.length, 2, "a shortcut of an unknown kind calls nothing");
  assert.equal(tv.feedback.at(-1).cls, "error");

  tv.set("media_player.living_room_tv", "off");
  tv.refreshOpenTVControl();
  assert.equal(tv.el("tv-shortcut-0").disabled, true);
  await tv.tvShortcut(0);
  assert.equal(tv.calls.length, 2, "shortcuts send nothing while the TV is off");
});

test("TV power turns the screen on alone and stays busy until the set reports on", async () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "off");
  tv.set("remote.harmony_hub", "off");
  tv.open();
  await tv.tvPowerToggle();
  assert.equal(tv.calls.length, 1);
  assert.equal(tv.calls[0].domain, "media_player");
  assert.equal(tv.calls[0].service, "turn_on");
  assert.equal(tv.calls[0].data.entity_id, "media_player.living_room_tv");
  assert.equal(tv.has("tv-action-power", "busy"), true, "not optimistic: busy until real state arrives");
  assert.equal(tv.has("tv-action-power", "active"), false);
  assert.equal(tv.el("tv-state").textContent, "TV off");

  await tv.tvPowerToggle();
  assert.equal(tv.calls.length, 1, "a second tap while pending sends nothing");

  tv.set("media_player.living_room_tv", "on");
  tv.refreshOpenTVControl();
  assert.equal(tv.has("tv-action-power", "busy"), false);
  assert.equal(tv.has("tv-action-power", "active"), true);
  assert.equal(tv.timers[0].cleared, true);
});

test("TV power turns the screen off through the media player, not Harmony", async () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "on");
  tv.open();
  await tv.tvPowerToggle();
  assert.equal(tv.calls.length, 1);
  assert.equal(tv.calls[0].domain, "media_player");
  assert.equal(tv.calls[0].service, "turn_off");
  assert.equal(tv.calls[0].data.entity_id, "media_player.living_room_tv");
});

test("TV power gives the button back and says so when the set never reports the new state", async () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "off");
  tv.open();
  await tv.tvPowerToggle();
  assert.equal(tv.timers[0].ms, 30000);
  tv.timers[0].fn();
  assert.equal(tv.has("tv-action-power", "busy"), false);
  assert.equal(tv.feedback.at(-1).cls, "error");
});

test("TV power reports a failed call at once instead of waiting out the timeout", async () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "off");
  tv.open();
  tv.result = false;
  await tv.tvPowerToggle();
  assert.equal(tv.has("tv-action-power", "busy"), false);
  assert.equal(tv.feedback.at(-1).cls, "error");
  assert.equal(tv.timers[0].cleared, true);
});

test("the TV chip's glow reads the Samsung screen as well as Harmony", () => {
  const tv = loadTvPanel();
  tv.set("media_player.living_room_tv", "on");
  tv.set("remote.harmony_hub", "off");
  assert.equal(tv.tvChipIsOn(tv.chip), true);
  tv.set("media_player.living_room_tv", "off");
  assert.equal(tv.tvChipIsOn(tv.chip), false);
  tv.set("remote.harmony_hub", "on");
  assert.equal(tv.tvChipIsOn(tv.chip), true);

  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const chips = source.slice(source.indexOf("function refreshControls()"), source.indexOf("function refreshNotifications()"));
  assert.match(chips, /else if \(c\.tv\) \{\s*isOn = tvChipIsOn\(c\);/);
});

test("both Samsung entities are reachable by the relevance filter's static CONFIG sweep", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("const _configEntities = (() => {");
  const end = source.indexOf("/**", start);
  assert.ok(start > -1 && end > start);
  const context = { CONFIG: loadConfig() };
  vm.createContext(context);
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.__ids = _configEntities;`, context);
  assert.equal(context.__ids.has("media_player.living_room_tv"), true);
  assert.equal(context.__ids.has("remote.living_room_tv"), true);
  assert.equal(context.__ids.has("remote.harmony_hub"), true);
});

function loadAlarmAction({ codeStored = false, attrs = {} } = {}) {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("/* Public entry point for all arm/disarm buttons.");
  const end = source.indexOf("const _ALARM_PIN_LABELS", start);
  assert.ok(start > -1 && end > start, "alarmAction() and _alarmNeedsCode() must be found");
  const context = {
    ALARM_CODE_STORED: codeStored,
    CONFIG: loadConfig(),
    haGetCached: () => ({ state: "disarmed", attributes: attrs }),
    sent: [], keypad: [],
  };
  context._alarmSend = (service, code, useStoredCode) =>
    context.sent.push(useStoredCode ? [service, "stored"] : [service, code]);
  context.alarmPinOpen = (service) => context.keypad.push(service);
  vm.createContext(context);
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.__alarmAction = alarmAction;`, context);
  return context;
}

test("arm/disarm skips the keypad when the panel needs no code, as Alarmo here does", () => {
  // Upstream opens the keypad whenever no usable code is stored, and the
  // keypad rejects an empty submit, so this house could not have armed at all.
  const ctx = loadAlarmAction({ attrs: { code_format: null, code_arm_required: false } });
  ctx.__alarmAction("arm_away");
  ctx.__alarmAction("disarm");
  assert.deepEqual(ctx.sent, [["arm_away", ""], ["disarm", ""]]);
  assert.deepEqual(ctx.keypad, []);
});

test("the keypad opens when the panel asks for a code, and arming honours code_arm_required", () => {
  const armFree = loadAlarmAction({ attrs: { code_format: "number", code_arm_required: false } });
  armFree.__alarmAction("arm_home");
  armFree.__alarmAction("disarm");
  assert.deepEqual(armFree.sent, [["arm_home", ""]]);
  assert.deepEqual(armFree.keypad, ["disarm"]);

  const armCoded = loadAlarmAction({ attrs: { code_format: "number", code_arm_required: true } });
  armCoded.__alarmAction("arm_home");
  assert.deepEqual(armCoded.keypad, ["arm_home"]);

  // v5.1.0: a stored code is added by Home Assistant on the server; the page only learns one exists.
  const configured = loadAlarmAction({ codeStored: true, attrs: { code_format: "number" } });
  configured.__alarmAction("disarm");
  assert.deepEqual(configured.sent, [["disarm", "stored"]]);
  assert.deepEqual(configured.keypad, []);
});

function loadAlarmScreen(alarmState) {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("/* ─── ALARM SCREEN");
  const end = source.indexOf("/* ── Siren (with confirmation", start);
  assert.ok(start > -1 && end > start, "the Alarm screen block must be found");
  const mkEl = () => ({
    style: { setProperty() {} }, textContent: "", innerHTML: "", className: "",
    classList: {
      _set: new Set(),
      toggle(c, on) { on ? this._set.add(c) : this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    append() {}, appendChild() {},
  });
  const els = {};
  const buttons = [mkEl(), mkEl(), mkEl(), mkEl()];
  const siren = mkEl();
  const config = loadConfig();
  const context = {
    CONFIG: config,
    haGetCached: (id) => (id === config.alarmEntity ? alarmState : null),
    document: {
      getElementById: (id) => (els[id] ||= mkEl()),
      querySelectorAll: (sel) => (sel === "#alm-seg .alm-seg-btn" ? buttons : []),
      querySelector: (sel) => (sel === "#security-overlay .alm-siren" ? siren : null),
      createElement: mkEl,
    },
    setTimeout, clearTimeout,
  };
  vm.createContext(context);
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.__almRender = almRender;`, context);
  context.__almRender();
  return { els, buttons, siren };
}

test("the Alarm screen hides modes the panel does not offer and keeps the highlight aligned", () => {
  // Alarmo reports TRIGGER plus each enabled mode; Night is disabled here.
  const { els, buttons } = loadAlarmScreen({
    state: "armed_away", last_changed: new Date().toISOString(),
    attributes: { supported_features: 8 | 1 | 2 },
  });
  assert.deepEqual(buttons.map((b) => b.style.display), ["", "", "", "none"]);
  assert.equal(els["alm-seg-hi"].style.width, "calc((100% - 8px) / 3)");
  assert.equal(els["alm-seg-hi"].style.left, "calc(4px + 2 * (100% - 8px) / 3)");
  assert.equal(buttons[2].classList.contains("active"), true);

  // No supported_features at all: fall back to upstream's four modes.
  const fallback = loadAlarmScreen({ state: "disarmed", last_changed: new Date().toISOString(), attributes: {} });
  assert.deepEqual(fallback.buttons.map((b) => b.style.display), ["", "", "", ""]);
});

test("the Alarm screen leaves the siren off screen when no siren is configured", () => {
  const { siren } = loadAlarmScreen({ state: "disarmed", last_changed: new Date().toISOString(), attributes: {} });
  assert.equal(siren.style.display, "none");
});

test("the full-screen Alarm page closes with the exit gesture like the other dashboards", () => {
  // Upstream v4.3.0 dropped the backdrop-tap close; without this entry the
  // page would have no way out on a tablet.
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  const start = source.indexOf("const MODE_OVERLAYS = [");
  const end = source.indexOf("];", start);
  assert.match(source.slice(start, end), /\{ id: "security-overlay",\s*close: \(\) => closeSecurity\(\)\s*\}/);
  assert.doesNotMatch(source, /id="security-overlay"[^>]*onclick=/);
});

function loadSetupWizardControls() {
  // The control picker from setup.html: KINDS through buildControls(). It runs
  // on every wizard save (collect() → buildControls()), so it decides what of
  // the stored controls survives a re-save.
  const source = fs.readFileSync(path.join(workDir, "setup.html"), "utf8");
  const start = source.indexOf("var KINDS = [");
  const end = source.indexOf("var PALETTE = [", start);
  assert.ok(start > -1 && end > start, "setup.html's control picker must be found");
  const context = { sceneStyle: () => ({ color: "#000", icon: "" }), nameOf: (id) => id };
  vm.createContext(context);
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.__api = { parseControls, buildControls, setModel: (m) => { model = m; } };`, context);
  return context.__api;
}

function wizardResave(controls) {
  const wizard = loadSetupWizardControls();
  wizard.setModel(wizard.parseControls(JSON.parse(JSON.stringify(controls))));
  return JSON.parse(JSON.stringify(wizard.buildControls()));
}

test("importing config.js into v5 keeps every value the dashboard reads", () => {
  // serialize() drops functions and getters and sanitize() drops YOUR_*
  // placeholders. Neither may touch real house data on the way into storage.
  const { __stored: stored, __imported: imported } = loadV5Config();
  const source = JSON.parse(JSON.stringify(imported.CONFIG));
  delete source.welcomeText; // a getter; config-runtime.js redefines it
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), source);
  assert.equal(imported.code, "");
  assert.equal(imported.interval, 20);
});

test("re-saving the setup wizard leaves the house's control chips intact", () => {
  const stored = loadV5Config().__stored;
  const resaved = wizardResave(stored.controls);
  // The wizard tags chips it rebuilt with _homie; apart from that, a save
  // must give back exactly what was imported, in the same order.
  const kinds = Object.fromEntries(resaved.map((c) => [c.label, c._homie]));
  for (const chip of resaved) delete chip._homie;
  assert.deepEqual(resaved, JSON.parse(JSON.stringify(stored.controls)));
  assert.equal(kinds.Lights, "lights", "Lights is plain enough for the picker to rebuild");
  assert.equal(kinds.Scenes, undefined, "Scenes must stay a custom chip");
});

test("the wizard keeps a scenes chip it cannot rebuild as a custom chip", () => {
  // Upstream's picker keyed every scene by sc.entity. This fork's scenes use
  // entities/activate, so all of them collapsed into one undefined-keyed item.
  const scenes = {
    label: "Scenes", isSceneChip: true,
    subGroups: [{ label: "Scenes", scenes: [
      { label: "Dinner", entities: ["light.dinner_lights"], activate: "script.scene_dinner", icon: "", color: "#f00" },
      { label: "Visitors", entities: ["light.a", "light.b"], allMustBeOn: true, icon: "", color: "#0f0" },
    ] }],
  };
  assert.deepEqual(wizardResave([scenes]), [scenes]);
  // Upstream-format scenes are still managed by the picker.
  const upstream = { label: "Scenes", subGroups: [{ label: "Living", scenes: [{ label: "Relax", entity: "scene.relax", icon: "", color: "#00f" }] }] };
  assert.equal(wizardResave([upstream])[0]._homie, "scenes");
});

test("the wizard keeps chips with duplicate entities or extra group keys as custom chips", () => {
  const dup = { label: "Lights", subGroups: [
    { label: "Kitchen", subEntities: [{ label: "Pendant", entity: "light.pendant" }] },
    { label: "Dining", subEntities: [{ label: "Pendant", entity: "light.pendant" }] },
  ] };
  assert.deepEqual(wizardResave([dup]), [dup]);
  const extra = { label: "Lights", subGroups: [
    { label: "Patio", areaOff: "script.patio_off", subEntities: [{ label: "Lanterns", entity: "light.lanterns" }] },
  ] };
  assert.deepEqual(wizardResave([extra]), [extra]);
});

test("Reload dashboard reloads the top window, and this page when the top is unreachable", () => {
  const source = fs.readFileSync(path.join(workDir, "index.html"), "utf8");
  assert.match(
    source,
    /<div class="settings-footer">\s*<button class="settings-reset" id="settings-hard-reload" onclick="hardReloadDashboard\(\)">Reload dashboard<\/button>/,
  );
  const fnStart = source.indexOf("function hardReloadDashboard()");
  assert.ok(fnStart > -1, "hardReloadDashboard must be found");
  const body = source.slice(fnStart, source.indexOf("\n}", fnStart) + 2);

  const reloads = [];
  const run = (top) => {
    const context = { window: { top, location: { reload: () => reloads.push("self") } } };
    vm.createContext(context);
    vm.runInContext(`${body}\nhardReloadDashboard();`, context);
  };

  run({ location: { reload: () => reloads.push("top") } });
  assert.deepEqual(reloads, ["top"]);

  reloads.length = 0;
  run({
    get location() {
      throw new Error("cross-origin");
    },
  });
  assert.deepEqual(reloads, ["self"]);
});
