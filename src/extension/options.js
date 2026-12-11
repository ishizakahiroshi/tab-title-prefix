// The settings storage last accepted. The page builds every save on these, so
// they change only after a write succeeds.
let currentSettings = null;
let settingsLoaded = false;
let settingsLoading = false;
let statusTimer = null;
// Saves run one at a time, in the order they were made.
let saveQueue = Promise.resolve();
// The last save storage refused, offered again by the save-again button.
let failedSave = null;

function getApi() {
  if (typeof browser !== "undefined") return browser;
  if (typeof chrome !== "undefined") return chrome;
  return null;
}

function msg(name) {
  const api = getApi();
  return api && api.i18n ? api.i18n.getMessage(name) : name;
}

function localize() {
  document.title = msg("optionsTitle");
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = msg(el.getAttribute("data-i18n"));
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.placeholder = msg(el.getAttribute("data-i18n-placeholder"));
  });
}

function showStatus(messageName, { persistent = false, error = false } = {}) {
  clearTimeout(statusTimer);
  const status = document.getElementById("status");
  status.textContent = msg(messageName);
  status.dataset.kind = error ? "error" : "info";
  if (!persistent) {
    statusTimer = setTimeout(() => {
      status.textContent = "";
    }, 1800);
  }
}

function canEditSettings() {
  return settingsLoaded && !settingsLoading;
}

function renderTemplate(template, context) {
  return template
    .replaceAll("{domain}", context.domain || "")
    .replaceAll("{container}", context.container || "")
    .replaceAll("{name}", context.container || "");
}

function getPreview(match, template) {
  let domain = "example.com";
  const pattern = match && TTPSettings.validateMatchPattern(match) ? match : "https://example.com/*";
  try {
    const host = pattern.split("://")[1].split("/")[0].replace(/^\*\./, "");
    domain = host === "*" ? "example.com" : host;
  } catch (e) {
    domain = "example.com";
  }
  const prefix = renderTemplate(template || "", { domain, container: "Work" });
  return `${prefix}${msg("optionsPreviewTitle")}`;
}

function getValidationMessage(pattern, template) {
  if (!template) return msg("optionsTemplateRequiredError");
  const error = TTPSettings.getMatchPatternError(pattern);
  return error ? msg(`optionsMatchPatternError_${error}`) : "";
}

function setValidation(el, message) {
  el.textContent = message;
}

function requestPermission(request) {
  const api = getApi();
  if (!api || !api.permissions || !api.permissions.request) return Promise.resolve(true);
  if (typeof browser !== "undefined") {
    return api.permissions.request(request).catch(() => false);
  }
  return new Promise((resolve) => {
    api.permissions.request(request, (granted) => {
      resolve(Boolean(granted));
    });
  });
}

function requestHostPermission(pattern) {
  // Firefox defines `chrome` as well, so it cannot be used to tell the browsers apart.
  // Firefox declares <all_urls> in host_permissions and injects the static content script,
  // so no per-rule origin request is needed there; only Chrome uses optional_host_permissions.
  if (typeof browser !== "undefined") return Promise.resolve(true);
  if (typeof chrome === "undefined" || !chrome.permissions) return Promise.resolve(true);
  if (!TTPSettings.validateMatchPattern(pattern)) return Promise.resolve(false);
  return requestPermission({ origins: [pattern] });
}

function notifyRulesChanged() {
  const api = getApi();
  if (!api || !api.runtime || !api.runtime.sendMessage) return;
  const message = { type: "urlRulesChanged" };
  if (typeof browser !== "undefined") {
    api.runtime.sendMessage(message).catch(() => {});
    return;
  }
  api.runtime.sendMessage(message, () => {
    void api.runtime.lastError;
  });
}

function queryActiveTab() {
  const api = getApi();
  if (!api || !api.tabs || !api.tabs.query) return Promise.resolve(null);
  if (typeof browser !== "undefined") {
    return api.tabs.query({ active: true, currentWindow: true }).then((tabs) => tabs[0] || null).catch(() => null);
  }
  return new Promise((resolve) => {
    api.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(api.runtime.lastError ? null : tabs && tabs[0]);
    });
  });
}

async function getCurrentTabPattern() {
  const granted = await requestPermission({ permissions: ["tabs"] });
  if (!granted) return "";
  const tab = await queryActiveTab();
  return tab && tab.url ? TTPSettings.createPatternFromUrl(tab.url) : "";
}

function setFailedSave(save) {
  failedSave = save;
  document.getElementById("retrySave").hidden = !save;
}

// Saves one change. `change` turns the saved settings into the next ones when
// this save's turn comes, so each save starts from what storage accepted: a
// refused write is not carried into a later save, and a write that finishes
// late cannot undo the one after it. A refused write leaves the saved
// settings, the background and the form as they are, and offers to save the
// change again. `onSaved` runs after the write succeeds.
function saveSettings(change, { onSaved } = {}) {
  if (!canEditSettings()) return Promise.resolve(false);
  const build = typeof change === "function" ? change : () => change;
  const run = async () => {
    if (!canEditSettings()) return false;
    const next = TTPSettings.normalizeSettings(build(currentSettings));
    try {
      await TTPSettings.storageSet(next);
    } catch (e) {
      setFailedSave({ change: build, onSaved });
      showStatus("optionsSaveError", { persistent: true, error: true });
      return false;
    }
    currentSettings = next;
    setFailedSave(null);
    notifyRulesChanged();
    render();
    if (onSaved) onSaved();
    showStatus("optionsSaved");
    return true;
  };
  const result = saveQueue.then(run);
  saveQueue = result.catch(() => false);
  return result;
}

function retrySave() {
  if (!failedSave) return Promise.resolve(false);
  return saveSettings(failedSave.change, { onSaved: failedSave.onSaved });
}

// The top-level options as the form shows them now.
function readBaseFieldsFromForm() {
  return {
    enabled: document.getElementById("enabled").checked,
    containerRule: {
      enabled: document.getElementById("containerEnabled").checked,
      template: document.getElementById("containerTemplate").value || TTPSettings.DEFAULT_CONTAINER_TEMPLATE,
    },
    urlRulesEnabled: document.getElementById("urlRulesEnabled").checked,
  };
}

async function saveBaseSettings() {
  if (!canEditSettings()) return;
  const fields = readBaseFieldsFromForm();
  await saveSettings((saved) => ({ ...saved, ...fields }));
}

function updateRulePreview(row) {
  const match = row.querySelector(".rule-match").value.trim();
  const template = row.querySelector(".rule-template").value;
  const message = getValidationMessage(match, template);
  setValidation(row.querySelector(".rule-match-error"), message);
  row.querySelector(".rule-preview").textContent = getPreview(match, template);
}

function renderRule(rule, index) {
  const template = document.getElementById("ruleTemplate");
  const row = template.content.firstElementChild.cloneNode(true);
  row.dataset.ruleId = rule.id;
  row.querySelector(".rule-enabled").checked = rule.enabled;
  row.querySelector(".rule-match").value = rule.match;
  row.querySelector(".rule-template").value = rule.template;
  row.querySelector(".rule-enabled-label").textContent = msg("optionsRuleEnabledLabel");
  row.querySelector(".rule-match-label").textContent = msg("optionsRuleMatchLabel");
  row.querySelector(".rule-template-label").textContent = msg("optionsRuleTemplateLabel");
  row.querySelector(".rule-preview-label").textContent = msg("optionsPreviewLabel");
  row.querySelector(".rule-up").textContent = msg("optionsRuleUpButton");
  row.querySelector(".rule-up").disabled = index === 0;
  row.querySelector(".rule-down").textContent = msg("optionsRuleDownButton");
  row.querySelector(".rule-down").disabled = index === currentSettings.urlRules.length - 1;
  row.querySelector(".rule-save").textContent = msg("optionsRuleSaveButton");
  row.querySelector(".rule-delete").textContent = msg("optionsRuleDeleteButton");
  updateRulePreview(row);
  return row;
}

function updateNewRulePreview() {
  const match = document.getElementById("newRuleMatch").value.trim();
  const template = document.getElementById("newRuleTemplate").value;
  setValidation(document.getElementById("newRuleMatchError"), getValidationMessage(match, template));
  document.getElementById("newRulePreview").textContent = getPreview(match, template);
}

function render() {
  document.getElementById("enabled").checked = currentSettings.enabled;
  document.getElementById("containerEnabled").checked = currentSettings.containerRule.enabled;
  document.getElementById("containerTemplate").value = currentSettings.containerRule.template;
  document.getElementById("urlRulesEnabled").checked = currentSettings.urlRulesEnabled !== false;

  const rules = document.getElementById("rules");
  rules.innerHTML = "";
  currentSettings.urlRules.forEach((rule, index) => {
    rules.appendChild(renderRule(rule, index));
  });
  document.getElementById("emptyRules").hidden = currentSettings.urlRules.length > 0;
  updateNewRulePreview();
}

function getRuleFromRow(row) {
  return {
    id: row.dataset.ruleId,
    enabled: row.querySelector(".rule-enabled").checked,
    match: row.querySelector(".rule-match").value.trim(),
    template: row.querySelector(".rule-template").value,
  };
}

async function saveRule(row) {
  if (!canEditSettings()) return;
  const nextRule = getRuleFromRow(row);
  const message = getValidationMessage(nextRule.match, nextRule.template);
  if (message) {
    setValidation(row.querySelector(".rule-match-error"), message);
    showStatus("optionsValidationError");
    return;
  }
  const granted = await requestHostPermission(nextRule.match);
  if (!canEditSettings()) return;
  if (!granted) {
    showStatus("optionsPermissionDenied");
    return;
  }
  const fields = readBaseFieldsFromForm();
  await saveSettings((saved) => ({
    ...saved,
    ...fields,
    urlRules: saved.urlRules.map((rule) => (rule.id === nextRule.id ? nextRule : rule)),
  }));
}

async function deleteRule(row) {
  if (!canEditSettings()) return;
  const id = row.dataset.ruleId;
  const fields = readBaseFieldsFromForm();
  await saveSettings((saved) => ({
    ...saved,
    ...fields,
    urlRules: saved.urlRules.filter((rule) => rule.id !== id),
  }));
}

function moveRuleIn(rules, id, offset) {
  const index = rules.findIndex((rule) => rule.id === id);
  const nextIndex = index + offset;
  if (index < 0 || nextIndex < 0 || nextIndex >= rules.length) return null;
  const nextRules = [...rules];
  const rule = nextRules[index];
  nextRules.splice(index, 1);
  nextRules.splice(nextIndex, 0, rule);
  return nextRules;
}

async function moveRule(row, offset) {
  if (!canEditSettings()) return;
  const id = row.dataset.ruleId;
  if (!moveRuleIn(currentSettings.urlRules, id, offset)) return;
  const fields = readBaseFieldsFromForm();
  await saveSettings((saved) => ({
    ...saved,
    ...fields,
    urlRules: moveRuleIn(saved.urlRules, id, offset) || saved.urlRules,
  }));
}

async function addRule() {
  if (!canEditSettings()) return;
  const match = document.getElementById("newRuleMatch").value.trim();
  const template = document.getElementById("newRuleTemplate").value;
  const message = getValidationMessage(match, template);
  if (message) {
    setValidation(document.getElementById("newRuleMatchError"), message);
    showStatus("optionsValidationError");
    return;
  }
  const granted = await requestHostPermission(match);
  if (!canEditSettings()) return;
  if (!granted) {
    showStatus("optionsPermissionDenied");
    return;
  }
  const rule = {
    id: TTPSettings.createRuleId(),
    enabled: true,
    match,
    template,
  };
  const fields = readBaseFieldsFromForm();
  await saveSettings((saved) => ({ ...saved, ...fields, urlRules: [...saved.urlRules, rule] }), {
    // Clear the inputs once the rule is stored, unless something else was
    // typed into them meanwhile.
    onSaved: () => {
      const matchInput = document.getElementById("newRuleMatch");
      const templateInput = document.getElementById("newRuleTemplate");
      if (matchInput.value.trim() !== match || templateInput.value !== template) return;
      matchInput.value = "";
      templateInput.value = "";
      updateNewRulePreview();
    },
  });
}

async function fillFromCurrentTab() {
  if (!canEditSettings()) return;
  const pattern = await getCurrentTabPattern();
  if (!canEditSettings()) return;
  if (!pattern) {
    showStatus("optionsCurrentTabUnavailable");
    return;
  }
  document.getElementById("newRuleMatch").value = pattern;
  updateNewRulePreview();
}

async function load() {
  if (settingsLoading) return;
  settingsLoading = true;
  settingsLoaded = false;
  currentSettings = null;
  // Loading again shows what is stored; an unsaved change is not offered again.
  setFailedSave(null);
  document.getElementById("settingsControls").disabled = true;
  const retry = document.getElementById("retrySettings");
  retry.hidden = true;
  retry.disabled = true;
  showStatus("optionsSettingsLoading", { persistent: true });
  try {
    currentSettings = await TTPSettings.loadSettings({ requireSuccessfulRead: true });
    render();
    settingsLoaded = true;
    document.getElementById("settingsControls").disabled = false;
    document.getElementById("status").textContent = "";
  } catch (e) {
    showStatus("optionsSettingsLoadError", { persistent: true, error: true });
    retry.hidden = false;
  } finally {
    settingsLoading = false;
    retry.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  localize();
  load();
  document.getElementById("retrySettings").addEventListener("click", load);
  document.getElementById("retrySave").addEventListener("click", retrySave);
  document.getElementById("enabled").addEventListener("change", saveBaseSettings);
  document.getElementById("containerEnabled").addEventListener("change", saveBaseSettings);
  document.getElementById("containerTemplate").addEventListener("change", saveBaseSettings);
  document.getElementById("urlRulesEnabled").addEventListener("change", saveBaseSettings);
  document.getElementById("addRule").addEventListener("click", addRule);
  document.getElementById("useCurrentTab").addEventListener("click", fillFromCurrentTab);
  document.getElementById("newRuleMatch").addEventListener("input", updateNewRulePreview);
  document.getElementById("newRuleTemplate").addEventListener("input", updateNewRulePreview);
  document.getElementById("rules").addEventListener("input", (event) => {
    const row = event.target.closest(".rule");
    if (row) updateRulePreview(row);
  });
  document.getElementById("rules").addEventListener("click", (event) => {
    const row = event.target.closest(".rule");
    if (!row) return;
    if (event.target.classList.contains("rule-up")) {
      moveRule(row, -1);
    }
    if (event.target.classList.contains("rule-down")) {
      moveRule(row, 1);
    }
    if (event.target.classList.contains("rule-save")) {
      saveRule(row);
    }
    if (event.target.classList.contains("rule-delete")) {
      deleteRule(row);
    }
  });
});
