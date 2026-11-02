#!/usr/bin/env node
// Lightweight unit checks for settings match-pattern helpers (no browser APIs).
// Run: node scripts/test-settings.mjs

import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const settingsPath = join(__dirname, "..", "src", "extension", "settings.js");
// Browser extension scripts expect a browser-like global object; provide the
// constructors settings.js uses (URL / RegExp / etc.) inside the vm sandbox.
const sandbox = {
  console,
  URL,
  RegExp,
  String,
  Boolean,
  Array,
  Object,
  Math,
  Number,
  JSON,
  Error,
  Promise,
  Date,
  Map,
  Set,
};
const context = createContext(sandbox);
runInContext(readFileSync(settingsPath, "utf8"), context);
const TTPSettings = sandbox.TTPSettings;
if (!TTPSettings) {
  console.error("FAIL: TTPSettings not exported");
  process.exit(1);
}

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed += 1;
  } else {
    console.log("ok:", msg);
  }
}

// urlMatchesPattern — *.apex and ports
assert(
  TTPSettings.urlMatchesPattern("https://example.com/", "*://*.example.com/*"),
  "*.example.com matches apex",
);
assert(
  TTPSettings.urlMatchesPattern("https://www.example.com/x", "*://*.example.com/*"),
  "*.example.com matches subdomain",
);
assert(
  TTPSettings.urlMatchesPattern("https://a.b.example.com/x", "*://*.example.com/*"),
  "*.example.com matches nested subdomain",
);
assert(
  !TTPSettings.urlMatchesPattern("https://notexample.com/", "*://*.example.com/*"),
  "*.example.com does not match suffix host",
);
assert(
  TTPSettings.urlMatchesPattern("https://example.com:8080/foo", "https://example.com/*"),
  "port does not break host match",
);
assert(
  TTPSettings.urlMatchesPattern("https://github.com/org/repo", "https://github.com/*"),
  "github path wildcard",
);
assert(
  !TTPSettings.urlMatchesPattern("http://example.com/x", "https://example.com/*"),
  "scheme mismatch",
);
assert(
  TTPSettings.urlMatchesPattern("http://example.com/x", "*://example.com/*"),
  "scheme * matches http",
);

// validation
assert(TTPSettings.validateMatchPattern("https://github.com/*"), "valid pattern");
assert(!TTPSettings.validateMatchPattern("https://foo*bar.com/*"), "mid-host star invalid");
assert(!TTPSettings.validateMatchPattern("https://*.*.example.com/*"), "double star host invalid");
assert(TTPSettings.getMatchPatternError("") === "empty", "empty error");

// v1 migration
const migrated = TTPSettings.normalizeSettings({ enabled: true, format: "[{name}] " });
assert(migrated.schemaVersion === 2, "migrate schemaVersion");
assert(migrated.containerRule.template === "[{container}] ", "migrate {name} → {container}");
assert(Array.isArray(migrated.urlRules) && migrated.urlRules.length === 0, "migrate clears urlRules");

// schema version branching (F-14): a newer schema must not be run through the v1 migration
const futureRaw = {
  schemaVersion: 3,
  enabled: true,
  containerRule: { enabled: true, template: "[{container}] " },
  urlRulesEnabled: true,
  urlRules: [{ id: "r1", enabled: true, match: "https://example.com/*", template: "[X] " }],
};
const future = TTPSettings.normalizeSettings(futureRaw);
assert(future.urlRules.length === 1, "newer schema keeps urlRules");
assert(TTPSettings.getSchemaVersion(futureRaw) === 3, "newer schema version is read as-is");
assert(TTPSettings.getSchemaVersion({ enabled: true, format: "[{name}] " }) === 1, "missing schemaVersion is v1");
assert(TTPSettings.getSchemaVersion({ schemaVersion: "2" }) === 1, "non-numeric schemaVersion is v1");

// A failed read is not an empty store: never persist migration defaults over it.
function storageFixture(kind, raw, readFailure) {
  const stored = JSON.parse(JSON.stringify(raw));
  let writes = 0;
  const api = { runtime: {}, storage: { local: {} } };
  if (kind === "browser") {
    api.storage.local.get = async () => {
      if (readFailure) throw new Error("synthetic read failure");
      return JSON.parse(JSON.stringify(stored));
    };
    api.storage.local.set = async (value) => {
      writes += 1;
      Object.assign(stored, JSON.parse(JSON.stringify(value)));
    };
  } else {
    api.storage.local.get = (_keys, callback) => {
      if (readFailure) api.runtime.lastError = { message: "synthetic read failure" };
      try {
        callback(readFailure ? undefined : JSON.parse(JSON.stringify(stored)));
      } finally {
        delete api.runtime.lastError;
      }
    };
    api.storage.local.set = (value, callback) => {
      writes += 1;
      Object.assign(stored, JSON.parse(JSON.stringify(value)));
      callback();
    };
  }
  const fixture = { [kind]: api, URL, console };
  runInContext(readFileSync(settingsPath, "utf8"), createContext(fixture));
  return { settings: fixture.TTPSettings, stored, writes: () => writes };
}

for (const kind of ["browser", "chrome"]) {
  const existing = {
    schemaVersion: 2,
    enabled: false,
    containerRule: { enabled: false, template: "[Synthetic] " },
    urlRulesEnabled: false,
    urlRules: [{ id: "synthetic-rule", enabled: true, match: "https://example.test/*", template: "[Saved] " }],
  };
  const fixture = storageFixture(kind, existing, true);
  const fallback = await fixture.settings.loadSettings();
  assert(fallback.schemaVersion === 2, `${kind} read failure returns usable defaults`);
  assert(fixture.writes() === 0, `${kind} read failure never writes migration defaults`);
  assert(JSON.stringify(fixture.stored) === JSON.stringify(existing), `${kind} read failure preserves saved settings`);

  const empty = storageFixture(kind, {}, false);
  await empty.settings.loadSettings();
  assert(empty.writes() === 1 && empty.stored.schemaVersion === 2, `${kind} successful empty read still initializes storage`);

  const legacy = storageFixture(kind, { enabled: false, format: "[{name}] Synthetic " }, false);
  const migratedLegacy = await legacy.settings.loadSettings();
  assert(legacy.writes() === 1 && migratedLegacy.enabled === false && migratedLegacy.containerRule.template === "[{container}] Synthetic ", `${kind} successful v1 read still migrates preferences`);

  const current = storageFixture(kind, existing, false);
  await current.settings.loadSettings();
  assert(current.writes() === 0, `${kind} current schema read does not write`);

  const newer = storageFixture(kind, { ...existing, schemaVersion: 3, futureField: "preserve" }, false);
  await newer.settings.loadSettings();
  assert(newer.writes() === 0 && newer.stored.futureField === "preserve", `${kind} future schema read preserves unknown fields`);
}

if (failed) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll checks passed.");
