/* Homie Dashboard configuration for pde's Home Assistant.
 * Derived from the installed Homie Dashboard v4.1.1 schema on 2026-08-07.
 *
 * Since v5 nothing reads this file at runtime. The dashboard's configuration
 * lives in Home Assistant (.storage/homie_dashboard.config) and is loaded
 * there by the integration's Setup wizard: Import from v4 → Choose
 * config.js… → this file → Save. The file stays here as the reviewed,
 * commented source of that configuration; re-import it after every change.
 *
 * It holds no token and no server address. v5 signs in with the logged-in
 * Home Assistant session and derives the WebSocket URL from the page's own
 * origin, so HA_TOKEN, WS_URL and BASE are gone. The wizard reads only
 * CONFIG, ALARM_CODE and PHOTO_FRAME_INTERVAL; the other constants exist so
 * CONFIG can refer to them.
 */

const ALARM_CODE = "";
// Alarmo (nielsfaber/alarmo via HACS), installed 2026-09-08. A virtual,
// HA-native alarm engine with no connection to the house's real Crestron/
// DSC/Apex hardware -- see docs/adr and issue #24 in the pdehlke/homeassistant
// repo. ALARM_CODE stays empty because Alarmo's own config currently has
// code_disarm_required: false; set both together if that changes.
const ALARM_ENTITY = "alarm_control_panel.alarmo";
// The three activities below (Watch TV, Watch a Movie, and Harmony's own
// built-in "PowerOff" all-off activity) are what's actually programmed into
// the physical hub right now. See docs/harmony-hub/harmony-hub-integration.md
// in the pdehlke/homeassistant repo for the full integration inventory.
const HARMONY_ENTITY = "remote.harmony_hub";
const PHOTO_FRAME_INTERVAL = 20;

const CONFIG = {
  brandName: "HOME",
  showPetButton: false,
  uiDefaults: {
    startupMode: "overview1",
    clockFormat: "12h",
    theme: "blue",
    backgroundMode: "vivid",
  },

  greetingSlots: [
    { slot: "morning", from: 5, label: "GOOD MORNING" },
    { slot: "afternoon", from: 12, label: "GOOD AFTERNOON" },
    { slot: "evening", from: 18, label: "GOOD EVENING" },
    { slot: "night", from: 22, label: "GOOD NIGHT" },
  ],
  get welcomeText() {
    const hour = new Date().getHours();
    for (let index = this.greetingSlots.length - 1; index >= 0; index--) {
      if (hour >= this.greetingSlots[index].from) {
        return this.greetingSlots[index].label;
      }
    }
    return this.greetingSlots[this.greetingSlots.length - 1].label;
  },

  alarmEntity: ALARM_ENTITY,
  alarm: { entity: "" },
  security: [],
  // Upstream v4.3.0's Alarm screen. Each alarmGroups entry is a group helper
  // (binary_sensor or cover) shown as one status icon. Empty for now: the
  // binary_sensor.alarm_zone_* entities all read `unknown` until a live DSC
  // feed exists, and no group helpers over them have been created. With no
  // siren configured the screen hides its siren toggle.
  alarmGroups: [],
  alarmUi: { sirenEntity: "" },
  harmonyEntity: HARMONY_ENTITY,

  weather: {
    entity: "weather.openweathermap",
    uvEntity: "sensor.openweathermap_uv_index",
    tempUnit: "°F",
  },
  sun: {
    entity: "sun.sun",
    sunrise: "",
    sunset: "",
    timezone: "America/Phoenix",
  },
  aqi: {
    entity: "sensor.geronimo_pima_county_usa_air_quality_index",
    pm25: "sensor.geronimo_pima_county_usa_pm2_5",
    pm10: "sensor.geronimo_pima_county_usa_pm10",
    co: "sensor.geronimo_pima_county_usa_carbon_monoxide",
    no2: "sensor.geronimo_pima_county_usa_nitrogen_dioxide",
    bands: [],
  },
  moon: { entity: "sensor.moon_phase" },
  homeStats: [
    { label: "Alarm", entity: "sensor.homie_alarm_status" },
    { label: "Lights", entity: "sensor.homie_lights_status" },
    {
      label: "Main House",
      entity: "sensor.casasolar_south_zone_1_casasolar_south_zone_1_temperature",
      unit: " °F",
    },
    {
      label: "Office Wing",
      entity: "sensor.casasolar_north_zone_1_casasolar_north_zone_1_temperature",
      unit: " °F",
    },
    { label: "Media", entity: "sensor.homie_media_status" },
    { label: "Irrigation", entity: "sensor.homie_irrigation_status" },
    { label: "Robot", entity: "sensor.homie_robot_status" },
    { label: "EV", entity: "sensor.homie_ev_status" },
  ],
  floorSensors: [
    {
      label: "Main House",
      entity: "climate.casasolar_south_zone_1",
      sensors: [
        {
          type: "temp",
          entity: "sensor.casasolar_south_zone_1_casasolar_south_zone_1_temperature",
          unit: "°F",
        },
        {
          type: "humidity",
          entity: "sensor.casasolar_south_zone_1_casasolar_south_zone_1_humidity",
          unit: "%",
        },
      ],
    },
    {
      label: "Office Wing",
      entity: "climate.casasolar_north_zone_1",
      sensors: [
        {
          type: "temp",
          entity: "sensor.casasolar_north_zone_1_casasolar_north_zone_1_temperature",
          unit: "°F",
        },
        {
          type: "humidity",
          entity: "sensor.casasolar_north_zone_1_casasolar_north_zone_1_humidity",
          unit: "%",
        },
      ],
    },
    {
      label: "Solar",
      interactive: false,
      sensors: [
        { type: "solar", entity: "sensor.homie_solar_generation", unit: "kW", decimal: true },
        { type: "power", entity: "sensor.homie_whole_house_load", unit: "kW", decimal: true },
        { type: "export", entity: "sensor.homie_grid_flow", unit: "kW", decimal: true },
      ],
    },
  ],
  solar: {
    sensorRow: [
      { type: "solar", entity: "sensor.homie_solar_generation", unit: "kW", decimal: true },
      { type: "power", entity: "sensor.homie_whole_house_load", unit: "kW", decimal: true },
      { type: "export", entity: "sensor.homie_grid_flow", unit: "kW", decimal: true },
    ],
    stats: [
      { type: "live-consumption", entity: "sensor.sense_287516_energy" },
      { type: "solar", entity: "sensor.sense_287516_production" },
      { type: "export", entity: "sensor.homie_grid_flow" },
      { type: "daily-consumption", entity: "sensor.sense_287516_daily_energy" },
      { type: "monthly-kwh", entity: "sensor.sense_287516_monthly_energy" },
      { type: "net-today", entity: "sensor.sense_287516_daily_net_production" },
      { type: "daily-production", entity: "sensor.sense_287516_daily_production" },
      { type: "daily-from-grid", entity: "sensor.sense_287516_daily_from_grid" },
      { type: "daily-to-grid", entity: "sensor.sense_287516_daily_to_grid" },
      { type: "fossil-percentage", entity: "sensor.electricity_maps_grid_fossil_fuel_percentage" },
      { type: "co2-intensity", entity: "sensor.electricity_maps_co2_intensity" },
      { type: "solar-temp", entity: "" },
    ],
  },

  musicPlayers: [
    { entity: "media_player.carol_2", label: "Carol" },
    { entity: "media_player.crestron", label: "Crestron" },
    { entity: "media_player.gym", label: "Gym" },
    { entity: "media_player.gymnasium", label: "Gymnasium" },
    { entity: "media_player.lsx_ii_045089_2", label: "LSX II" },
    { entity: "media_player.lg_webos_tv_um7300pua", label: "LG TV" },
    { entity: "media_player.samsung_qn90ba_85", label: "Samsung 85" },
    { entity: "media_player.samsung_tu7000_60_tv", label: "Samsung 60" },
  ],
  musicHideDelay: 10_000,

  calendarEntities: [
    "calendar.rachio_base_station_ca358975",
    "calendar.pde_rfc822_net",
    "calendar.birthdays",
    "calendar.holidays_in_united_states",
  ],
  mealCalendarEntity: "",
  mealSlots: [],
  notifications: [],
  echoTimers: [],
  wazeTravelTime: [],

  cameraRefreshSeconds: 1,
  cameras: [],
  doorbell: {
    buttonEntity: "",
    cameraEntity: "",
    label: "Doorbell",
  },

  petName: "",
  petStats: {
    litterCount: "",
    litterLast: "",
    litterCounter: "",
    litterResetAuto: "",
    litterCleanBoolean: "",
    foodCount: "",
    foodWeight: "",
    foodDes: "",
    waterVol: "",
    waterFilter: "",
    litterChart: {
      okMax: 5,
      warnMax: 10,
      colors: { ok: "#22a722", warn: "#f59e0b", high: "#ef4444" },
    },
  },
  habitsMoodHistoryEntities: { habits: "", mood: "" },
  moods: [],
  habits: [],

  controls: [
    {
      label: "Lights",
      showCount: true,
      // Refilled 2026-09-02 with the real Crestron loads, once the CIP bridge
      // was live and driving them. Grouped by Home Assistant area, not by
      // Crestron zone page: the eight panel pages are groupings of what one
      // panel can reach, and they do not line up with rooms anywhere. The
      // mapping is docs/crestron/crestron-load-room-worksheet.md in the
      // sibling homeassistant repo.
      //
      // All 30 of the house's Crestron loads, as of 2026-09-03. The last four,
      // Kitchen Range, Island, Pathway and Cabinet, were reached through the
      // MC2E rather than the AADS because their only joins sit inside the
      // range the DSC alarm keypad shares. They were unmapped and omitted
      // here until the identification pass (issue #18) found which MC2E join
      // drives each one.
      //
      // Four more, added 2026-09-04, aren't Crestron loads at all: Kitchen
      // Counter Lamp and Living Room's Cabinet/Globe Lamp/Reading Nook are
      // Zigbee smart plugs (switch_as_x over Third Reality plugs) filling
      // gaps the Crestron wiring never reached. They render the same as every
      // Crestron entry -- this popup has no notion of how a light is driven,
      // only that it's a light.* entity -- so they're placed straight into
      // their rooms' existing subGroups rather than a separate group.
      subGroups: [
        {
          label: "Courtyard",
          subEntities: [
            { label: "Patio North", entity: "light.courtyard_patio_north" },
            { label: "Patio South", entity: "light.courtyard_patio_south" },
            { label: "Path", entity: "light.courtyard_path" },
            { label: "Night", entity: "light.courtyard_night" },
            { label: "Fiesta", entity: "light.courtyard_fiesta" },
            { label: "Patio (All On)", entity: "light.courtyard_patio_all_on" },
            { label: "Club", entity: "light.courtyard_club" },
            { label: "Pool", entity: "light.courtyard_pool" },
          ],
        },
        {
          label: "Dining Room",
          subEntities: [
            { label: "North", entity: "light.dining_room_north" },
            { label: "Powder", entity: "light.dining_room_powder" },
            { label: "South", entity: "light.dining_room_south" },
            { label: "Table", entity: "light.dining_room_table" },
          ],
        },
        {
          label: "Entry",
          subEntities: [
            { label: "Center", entity: "light.entry_center" },
            { label: "Door", entity: "light.entry_door" },
            { label: "Perimeter", entity: "light.entry_perimeter" },
          ],
        },
        {
          label: "Guest Suite",
          subEntities: [
            { label: "East Hall", entity: "light.guest_suite_east_hall" },
          ],
        },
        {
          label: "Kitchen",
          subEntities: [
            { label: "Cabinet", entity: "light.kitchen_cabinet" },
            // Counter Lamp: a Zigbee smart plug (switch_as_x over a Third
            // Reality plug), not a Crestron load, added 2026-09-04 alongside
            // three more in Living Room. Same subEntities shape either way --
            // the popup doesn't distinguish how a light is actually driven.
            { label: "Counter Lamp", entity: "light.kitchen_kitchen_counter_lamp" },
            { label: "Island", entity: "light.kitchen_island" },
            { label: "Pathway", entity: "light.kitchen_pathway" },
            { label: "Range", entity: "light.kitchen_range" },
          ],
        },
        {
          label: "Living Room",
          subEntities: [
            { label: "Ambient", entity: "light.living_room_ambient" },
            // Cabinet, Globe Lamp, Reading Nook: the other three new Zigbee
            // lights (see Counter Lamp's comment above, Kitchen subGroup).
            { label: "Cabinet", entity: "light.living_room_living_room_cabinet" },
            // 2026-12-01: a fifth and sixth Zigbee plug lamp.
            { label: "Clock Corner Lamp", entity: "light.living_room_clock_corner_lamp" },
            { label: "Console Lamp", entity: "light.living_room_console_lamp" },
            { label: "East Seating", entity: "light.living_room_east_seating" },
            { label: "Globe Lamp", entity: "light.living_room_globe_lamp" },
            { label: "Pathway", entity: "light.living_room_pathway" },
            { label: "Perimeter", entity: "light.living_room_perimeter" },
            { label: "Reading Nook", entity: "light.living_room_reading_nook" },
            { label: "West Seating", entity: "light.living_room_west_seating" },
          ],
        },
        {
          label: "Office",
          subEntities: [
            { label: "North Sink", entity: "light.office_north_sink" },
            { label: "Pool Bath", entity: "light.office_pool_bath" },
          ],
        },
        {
          label: "Outdoor Kitchen",
          subEntities: [
            { label: "Outdoor Kitchen", entity: "light.outdoor_kitchen" },
          ],
        },
        {
          label: "Outside",
          subEntities: [
            { label: "Garage Sconces", entity: "light.outside_garage_sconces" },
            { label: "Holiday", entity: "light.outside_holiday" },
          ],
        },
        {
          label: "Primary Suite",
          subEntities: [
            { label: "Bath Diagonal", entity: "light.primary_suite_bath_diagonal" },
            { label: "Bath Perimeter", entity: "light.primary_suite_bath_perimeter" },
            { label: "Bed Diagonal", entity: "light.primary_suite_bed_diagonal" },
            { label: "Bed Perimeter", entity: "light.primary_suite_bed_perimeter" },
            { label: "Hallway", entity: "light.primary_suite_hallway" },
          ],
        },
      ],
    },
    {
      label: "Climate",
      action: "thermostat",
      showCount: true,
      subEntities: [
        {
          label: "Main House",
          entity: "climate.casasolar_south_zone_1",
          alertEntity: "sensor.basement_casasolar_south_casasolar_south_alert",
        },
        {
          label: "Office Wing",
          entity: "climate.casasolar_north_zone_1",
          alertEntity: "sensor.basement_casasolar_north_casasolar_north_alert",
        },
      ],
    },
    {
      // The six Crestron audio zones, the same controls as Home Assistant's
      // Speakers dashboard: per room a power switch, a source select, a
      // volume number and a mute switch, plus All AirPlay, All Off and
      // Refresh. `action: "av"` opens the A/V panel (openAvPanel()).
      //
      // This chip was the Music Assistant browser until 2026-10-02, when its
      // music categories moved to the Music chip below as `browse` rows.
      //
      // Zone labels are the Crestron names, not Home Assistant area names:
      // the wall panels are the competing interface for these six rooms and
      // the label should agree with the panel three feet away.
      //
      // Source options and the volume range are read from the entities at
      // render time rather than repeated here, so they cannot drift.
      label: "A/V",
      action: "av",
      av: {
        link: "binary_sensor.crestron_link_aads",
        refresh: "button.crestron_audio_refresh",
        allOn: "script.all_rooms_airplay",
        allOff: "script.all_av_off",
        zones: [
          {
            label: "Kitchen",
            power: "switch.crestron_kitchen_audio",
            source: "select.crestron_kitchen_source",
            volume: "number.crestron_kitchen_volume",
            mute: "switch.crestron_kitchen_mute",
          },
          {
            label: "Outdoor Kitchen",
            power: "switch.crestron_outdoor_kitchen_audio",
            source: "select.crestron_outdoor_kitchen_source",
            volume: "number.crestron_outdoor_kitchen_volume",
            mute: "switch.crestron_outdoor_kitchen_mute",
          },
          {
            label: "Master Bed",
            power: "switch.crestron_master_bed_audio",
            source: "select.crestron_master_bed_source",
            volume: "number.crestron_master_bed_volume",
            mute: "switch.crestron_master_bed_mute",
          },
          {
            label: "Master Bath",
            power: "switch.crestron_master_bath_audio",
            source: "select.crestron_master_bath_source",
            volume: "number.crestron_master_bath_volume",
            mute: "switch.crestron_master_bath_mute",
          },
          {
            label: "Studio",
            power: "switch.crestron_studio_audio",
            source: "select.crestron_studio_source",
            volume: "number.crestron_studio_volume",
            mute: "switch.crestron_studio_mute",
          },
          {
            label: "Courtyard",
            power: "switch.crestron_courtyard_audio",
            source: "select.crestron_courtyard_source",
            volume: "number.crestron_courtyard_volume",
            mute: "switch.crestron_courtyard_mute",
          },
        ],
      },
    },
    {
      // Bottom-row equivalent of the Scenes chip (isSceneChip / subGroups[].scenes[])
      // but for radio presets and library playlists: isMusicChip /
      // subGroups[].stations[]. Every bubble targets the one fixed `entity`
      // below rather than carrying its own, since there's only one physical
      // player these presets can play through. On-state is derived live from
      // that entity's own state/media_content_id (musicStationIsOn(),
      // homie-dashboard.html) rather than tracked separately, same reasoning
      // as sceneIsOn() — see docs/homie-dashboard/homie-music-chip.md in the
      // pdehlke/homeassistant repo for the full design writeup (parallels
      // homie-scenes-chip.md). Deliberately no showCount: at most one of
      // these can ever be "on" at once, so an "N on" badge would only ever
      // read 0 or 1.
      //
      // Labeled subGroups render as an accordion (the same
      // toggleRoomAccordion() mechanism the Lights chip uses, generalized in
      // homie-dashboard.html to build a bubble grid instead of Mushroom cards
      // when the group belongs to a Music chip): "Favorites" (called
      // "Stations" until 2026-10-02) is a hand-picked set of Music Assistant
      // radio presets (`library://radio/<n>`); "Jellyfin" (called "Playlists"
      // until 2026-10-02) is MA library playlists (`library://playlist/<n>`)
      // sourced from Jellyfin.
      // MA ingests a Jellyfin playlist into its regular library exactly like
      // any other playlist, so this needs no bridge to MA's native (non-HA)
      // API. A bubble's `mediaType` selects which `music_assistant.play_media`
      // media_type gets sent; omitted means "radio" (togglePopupMusic's
      // default), so every existing Favorites entry below is unchanged. Every
      // Jellyfin entry always plays shuffled (togglePopupMusic sets
      // media_player.shuffle_set accordingly before play_media); Favorites
      // explicitly turn shuffle back off, since it's meaningless for radio
      // and would otherwise carry over from a previous Jellyfin tap.
      //
      // The other five rows are not bubble grids. A subGroup carrying `browse`
      // instead of `stations` is a Music Assistant library category, moved
      // here from the A/V chip on 2026-10-02: tapping the row opens the media
      // browser already drilled into that category, playing through this
      // chip's `entity`. `browse` is the media_content_id Music Assistant's
      // browse_media root gives the category. A library of thousands of
      // artists and tracks cannot be a bubble grid, which is why these rows
      // open the list browser rather than expanding in place.
      label: "Music",
      isMusicChip: true,
      entity: "media_player.crestron",
      subGroups: [
        {
          label: "Favorites",
          stations: [
            {
              uri: "library://radio/1",
              label: "Jazz: Hiromi",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 4.93a10 10 0 0 0 0 14.14"/></svg>`,
            },
            {
              uri: "library://radio/2",
              label: "80s/90s",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 4.93a10 10 0 0 0 0 14.14"/></svg>`,
            },
            {
              uri: "library://radio/4",
              label: "Dinner Party",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 4.93a10 10 0 0 0 0 14.14"/></svg>`,
            },
            {
              uri: "library://radio/5",
              label: "The Jam",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 4.93a10 10 0 0 0 0 14.14"/></svg>`,
            },
            {
              uri: "library://radio/38",
              label: "1st Wave",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 4.93a10 10 0 0 0 0 14.14"/></svg>`,
            },
            {
              uri: "library://radio/39",
              label: "Blues",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 4.93a10 10 0 0 0 0 14.14"/></svg>`,
            },
            {
              uri: "library://radio/40",
              label: "AltNation",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 4.93a10 10 0 0 0 0 14.14"/></svg>`,
            },
          ],
        },
        { label: "Playlists", browse: "playlists" },
        { label: "Radio Stations", browse: "radio" },
        {
          // Populated at runtime, not here. This used to be a hand-maintained
          // list (one entry, "Alternative", library://playlist/10) that
          // needed a config.js edit and a redeploy every time a Jellyfin
          // playlist was added or removed. syncDynamicPlaylistsFromHA()
          // (homie-dashboard.html) now overwrites this array on page load
          // from sensor.homie_dynamic_playlists, which an external script
          // refreshes periodically. See
          // docs/homie-dashboard/homie-dynamic-playlists.md in the
          // pdehlke/homeassistant repo for the full design.
          // `dynamicPlaylists` is how that sync finds this group. It used to
          // match on the label, which is how renaming "Playlists" to
          // "Jellyfin" would have silently emptied the row.
          label: "Jellyfin",
          dynamicPlaylists: true,
          stations: [],
        },
        { label: "Artists", browse: "artists" },
        { label: "Albums", browse: "albums" },
        { label: "Tracks", browse: "tracks" },
      ],
    },
    {
      label: "TV",
      action: "harmony",
      // Drives the chip's on/off glow via the generic entityIsOn() path in
      // refreshControls() (remote domain: state "on" whenever any activity
      // other than PowerOff is running) — same shared .chip.on styling
      // Climate uses, no bespoke activity-detection needed the way Climate's
      // hvac_action check is, since this entity's own state is already
      // exactly the right signal.
      entity: HARMONY_ENTITY,
      // The Samsung section of the overlay. `player` is the Samsung Smart TV
      // integration's entity for the screen, not media_player.samsung_qn90ba_85,
      // which is the same set as a Music Assistant speaker and has no power,
      // source or key control. The chip now glows when the screen is on or a
      // Harmony Activity is running; see tvChipIsOn() in homie-custom.js.
      tv: {
        player: "media_player.living_room_tv",
        remote: "remote.living_room_tv",
        // Key names the Samsung integration takes through remote.send_command.
        pad: {
          up: "KEY_UP",
          down: "KEY_DOWN",
          left: "KEY_LEFT",
          right: "KEY_RIGHT",
          ok: "KEY_ENTER",
          back: "KEY_RETURN",
          home: "KEY_HOME",
          menu: "KEY_MENU",
        },
        // { label, kind, value }. kind is "key" (a KEY_ name), "source" (a
        // source_list entry) or "app" (a Tizen app id). An empty list renders
        // no shortcut area.
        shortcuts: [],
      },
    },
    {
      label: "Irrigation",
      showCount: true,
      noRoomGrouping: true,
      twoColumnGrid: true,
      confirmStart: true,
      subEntities: [
        { label: "East of Garage", entity: "switch.main_irrigation_east_of_garage" },
        { label: "East Triangle", entity: "switch.main_irrigation_east_triangle" },
        { label: "Emma's Yard", entity: "switch.main_irrigation_emmas_yard" },
        { label: "South of Driveway", entity: "switch.main_irrigation_south_of_driveway" },
        { label: "North", entity: "switch.main_irrigation_north" },
        { label: "Back Yard", entity: "switch.back_yard_irrigation" },
      ],
    },
    {
      // Emptied 2026-09-03 (issue #16), refilled 2026-09-03 with the first
      // real scene: "Dinner". Both scenes this chip originally pointed at,
      // scene.bedroom_evening and scene.bathroom_evening, were deleted
      // 2026-09-02 along with the rest of the placeholder Crestron-PoC
      // fleet, so every bubble looked normal and fired scene.turn_on at
      // nothing. The empty period is why isSceneChip's code paths
      // (refreshControls's count/glow branch, openPopup's scene-popup
      // early return, refreshOpenScenePopup, the Overview C sidebar icon
      // override) all tolerate an empty subGroups — they start from
      // `(c.subGroups || []).flatMap(...)` — and why openPopup renders an
      // explicit "No scenes configured" message rather than an empty grid.
      //
      // Dinner isn't a scene.* snapshot: it turns off the TV only if it's
      // on, then turns on lights, then starts a specific radio station
      // through Harmony — a conditional plus a service-call sequence, which
      // a scene (pure entity-state restore) can't express. It's backed by
      // the HA script script.scene_dinner instead. sceneAffectedEntities()
      // and togglePopupScene() were generalized to support that (see their
      // doc comments in homie-dashboard.html and
      // docs/homie-dashboard/homie-scenes-chip.md in the pdehlke/homeassistant
      // repo): `entities` below is what the bubble's on/off glow follows and
      // what a tap-while-on turns off (the lights Dinner sets), and
      // `activate` is what a tap-while-off actually runs (the script) —
      // tapping off does not stop the music or touch Harmony/TV state.
      //
      // The three hand-authored bubble icons this chip's emptying preserved
      // (crescent moon, bath, dresser) are still unused, waiting for
      // whichever future scene fits them.
      label: "Scenes",
      isSceneChip: true,
      showCount: true,
      subGroups: [
        {
          label: "Scenes",
          scenes: [
            {
              // 2026-09-04: was the ten lights spelled out individually; now
              // just the light.dinner_lights group pde created in HA, which
              // wraps those same fixtures (plus a couple more). One indirection
              // point instead of ten means the light list can be changed by
              // editing the group in HA, not this config: sceneIsOn() reads the
              // group's own on/off state, and a tap-while-on calls
              // homeassistant.turn_off on the group, which HA forwards to every
              // member. script.scene_dinner's light.turn_on step was updated the
              // same way, so both the on- and off-direction now go through the
              // group.
              entities: ["light.dinner_lights"],
              activate: "script.scene_dinner",
              // Reused verbatim from ICONS.scenes.candle in homie-dashboard.html
              // (not referenced live — every other subGroups.scenes icon in this
              // file is a self-contained inline SVG literal, so this follows the
              // same convention rather than depending on the HTML's global scope).
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="12" width="6" height="9" rx="1"/><path d="M12 12V9"/><path d="M12 9 C13.5 7 13.5 5 12 3.5 C10.5 5 10.5 7 12 9Z" fill="rgba(255,200,80,0.85)" stroke="rgba(255,160,40,0.9)" stroke-width="1"/><line x1="9" y1="15" x2="9" y2="17" stroke="rgba(255,255,255,0.35)" stroke-width="1"/></svg>`,
              label: "Dinner",
              color: "var(--accent)",
            },
            {
              // Same generalized mechanism as Dinner above, just a bigger
              // light list: every one of the house's light.* entities
              // (originally 30, confirmed live against /api/states,
              // including both courtyard fixtures and both "outside"
              // ones; 34 as of 2026-09-04 once the four Zigbee lights
              // below were added), backed by its own script,
              // script.scene_visitors — which needs the same four added to
              // its own light.turn_on step, since this array only drives
              // the bubble's on/off glow and off-tap, not what a tap-while-
              // off actually turns on. No dashboard code changed for this
              // bubble — sceneAffectedEntities(), togglePopupScene(), and
              // every isSceneChip render/refresh site already iterate
              // subGroups[].scenes generically, so a second bubble in the
              // same "Scenes" group needed nothing beyond this config
              // entry.
              entities: [
                "light.courtyard_patio_north",
                "light.courtyard_patio_south",
                "light.dining_room_north",
                "light.dining_room_powder",
                "light.dining_room_south",
                "light.dining_room_table",
                "light.entry_center",
                "light.entry_door",
                "light.entry_perimeter",
                "light.guest_suite_east_hall",
                "light.kitchen_cabinet",
                "light.kitchen_island",
                "light.kitchen_kitchen_counter_lamp",
                "light.kitchen_pathway",
                "light.kitchen_range",
                "light.living_room_ambient",
                "light.living_room_east_seating",
                "light.living_room_globe_lamp",
                "light.living_room_living_room_cabinet",
                "light.living_room_pathway",
                "light.living_room_perimeter",
                "light.living_room_reading_nook",
                "light.living_room_west_seating",
                "light.office_north_sink",
                "light.office_pool_bath",
                "light.outdoor_kitchen",
                "light.outside_garage_sconces",
                "light.primary_suite_bath_diagonal",
                "light.primary_suite_bath_perimeter",
                "light.primary_suite_bed_diagonal",
                "light.primary_suite_bed_perimeter",
                "light.primary_suite_hallway",
                // 2026-09-04: the four Zigbee lights added to the Lights
                // chip the same day (Globe Lamp, Reading Nook, Living Room
                // Cabinet, Kitchen Counter Lamp) were never added here, so
                // "every light in the house" silently excluded them from
                // both directions — found live when a Visitors off-tap left
                // them lit. See homie-scenes-chip.md's "Ninth pass".
                // 2026-12-01: a fifth and sixth Zigbee plug lamp, the Living
                // Room's Clock corner lamp and Console Lamp. See
                // homie-scenes-chip.md's "Fourteenth pass".
                "light.living_room_clock_corner_lamp",
                "light.living_room_console_lamp",
              ],
              // Visitors specifically means every light in the house is on,
              // not "a light is on somewhere" — the any-on convention every
              // other bubble here uses would light this indicator the
              // instant Dinner (or anyone) turns on a single overlapping
              // light. allMustBeOn (sceneIsOn(), homie-dashboard.html)
              // requires literally all of the above on before this bubble
              // reads "on". Found and fixed 2026-09-04.
              allMustBeOn: true,
              activate: "script.scene_visitors",
              // Hand-authored, not reused: none of the other five unused
              // ICONS.scenes entries (relax, romantic, movie, fireplace,
              // nightlight) or the three "still unused" ones named in the
              // comment above (crescent moon, bath, dresser) read as
              // "guests," so this is a plain two-person glyph in the same
              // stroke style as the rest of the set. Easy for pde to swap.
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
              label: "Visitors",
              color: "var(--accent)",
            },
            {
              // The on half of the A/V pair. The six audio zones got real
              // entities on 2026-09-29 (crestron_cip switch/select/number/
              // button, issue #30), so this finally glows from the house
              // rather than never: allMustBeOn means it lights only when every
              // one of the six rooms is actually on, which is what this bubble
              // claims to have done.
              //
              // activateOnly is load-bearing and not a style choice. Filling
              // `entities` in without it would have made sceneIsOn() read true
              // once every room was on, so the next tap would take
              // togglePopupScene()'s off branch: homeassistant.turn_off on all
              // six PLUS stopPopupMusic()'s media_stop and Harmony off. That
              // would silently convert this into a toggle and make the AV Off
              // bubble below redundant — a deliberate design decision reversed
              // by a side effect rather than by anyone deciding it.
              //
              // Pairing them as separate on and off bubbles rather than one
              // toggle was pde's call, and it suits the asymmetry: turning
              // every room on is a six-zone walk that takes seconds, while
              // turning everything off is one press of d40 on the processor.
              entities: [
                "switch.crestron_kitchen_audio",
                "switch.crestron_outdoor_kitchen_audio",
                "switch.crestron_master_bed_audio",
                "switch.crestron_master_bath_audio",
                "switch.crestron_studio_audio",
                "switch.crestron_courtyard_audio",
              ],
              allMustBeOn: true,
              activateOnly: true,
              activate: "script.all_rooms_airplay",
              // Hand-authored in the same stroke style as the rest of the
              // set: a speaker with cast waves. None of the unused
              // ICONS.scenes entries read as "audio everywhere".
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="10" height="16" rx="2"/><circle cx="8" cy="14" r="2.5"/><circle cx="8" cy="8" r="1"/><path d="M17 9a5 5 0 0 1 0 6"/><path d="M20 6.5a9 9 0 0 1 0 11"/></svg>`,
              label: "All AirPlay",
              color: "var(--accent)",
            },
            {
              // The off half of the pair above. One press of d40 powers every
              // zone off at once, so this is a single service call rather than
              // a walk, and it returns in about two seconds.
              //
              // Keeps `entities: []` even though the audio zones now have real
              // entities, and that is deliberate. sceneIsOn() answers "is any
              // of this on", or with allMustBeOn "is all of it on". Neither
              // question is the one an off button wants, which is "is anything
              // left to turn off": listing the six switches here would light
              // this bubble whenever a room was playing, reading as "AV Off is
              // active" while the house was making noise. An empty list reads
              // as off and takes the activate branch on every tap, which is
              // exactly right for a button whose whole job is to fire.
              //
              // Worth knowing before wondering why a room comes back silent:
              // powering a zone off clears its remembered source rather than
              // only muting it, and there is no join path back to "off but
              // remembering what it played". Tapping All AirPlay again is the
              // way back.
              entities: [],
              activate: "script.all_av_off",
              icon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,0.9)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="10" height="16" rx="2"/><circle cx="8" cy="14" r="2.5"/><circle cx="8" cy="8" r="1"/><line x1="16" y1="9" x2="21" y2="14"/><line x1="21" y1="9" x2="16" y2="14"/></svg>`,
              label: "AV Off",
              color: "var(--accent)",
            },
          ],
        },
      ],
    },
    {
      // Read-only Synology NAS health/capacity chip, admin-only (visibility
      // gated by isAdminViewer() at render time — the dedicated non-admin
      // `Homie Dashboard` kiosk account never sees this). isNasChip flags the
      // custom Attention/Critical-only glow logic in refreshControls() /
      // _refreshOv3SidebarControls() (nasChipNeedsAttention()), parallel to
      // isSceneChip/isMusicChip; action: "nas" routes taps to the dedicated
      // openNasOverlay() rather than the generic subEntities/subGroups popup,
      // parallel to the TV chip's action: "harmony". entity is the shared
      // sensor.nas_health contract this and the native dashboard-nas
      // dashboard both read — see docs/homie-dashboard/homie-nas-chip.md and
      // docs/synology-nas/synology-nas-dashboard.md in the pdehlke/homeassistant
      // repo for the full design writeup and the native four-state contract
      // this mirrors.
      label: "NAS",
      action: "nas",
      isNasChip: true,
      entity: "sensor.nas_health",
    },
  ],

  garden: {
    soilMoisture: [],
    thresholds: { dryBelow: 30, wetAbove: 80 },
  },
};
