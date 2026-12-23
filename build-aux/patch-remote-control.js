#!/usr/bin/env node
"use strict";

// Outbound control only, inspired by ilysenko/codex-desktop-linux (see README).
// Expose Connections, load the remote catalog, show the outbound tab, and
// substitute the TPM addon with our private software store.
// Keep authentication, backend availability/access checks, payload validation,
// pairing, host enablement and SSH execution unchanged. Every replacement has
// the same byte length; validate all changes before writing anything to ASAR.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const IDENT = "[A-Za-z_$][\\w$]*";
const MEMBER = `${IDENT}(?:\\.${IDENT})?`;
const CALL = `(?:${IDENT}|\\(0,${IDENT}\\.${IDENT}\\))`;
const ATOM_CALL = `(?:${MEMBER}|\\(0,${IDENT}\\.${IDENT}\\))`;
const CATALOG_BINDINGS = `\\blet (${IDENT})="1042620455",(${IDENT})="4114442250",`;
const ATOM_CATALOG_BINDINGS = `\\blet (${IDENT})="1042620455",(${IDENT})=(?=${ATOM_CALL}\\(${MEMBER},\\(\\{get:${IDENT}\\}\\)=>\\{)`;
const NAV_MARKER = "!0/*fp-nav*/";
const REMOTE_MARKER = "!0/*fp-rc*/";
const SHORT_REMOTE_MARKER = "!0/*r*/";
const OUTBOUND_TAB_MARKER = "!0/*tab*/";
const LOCAL_TAB_MARKER = "!1/*fp-local*/";

function fail(message) {
  throw new Error(message);
}

function padded(before, after) {
  if (Buffer.byteLength(after) > Buffer.byteLength(before)) fail("replacement grew");
  return after + " ".repeat(Buffer.byteLength(before) - Buffer.byteLength(after));
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rspackFactory(id = IDENT) {
  return `[,{](${id})(?::\\(function)?\\(${IDENT},${IDENT},(${IDENT})\\)\\{`;
}

function gate(source, id, marker, count) {
  const pattern = new RegExp(`${CALL}\\((?:${MEMBER},)?([\`\"])${id}\\1\\)`, "g");
  const matches = [...source.matchAll(pattern)];
  const patched = source.split(marker).length - 1;
  if (matches.length === 0 && patched === count) return source;
  if (matches.length !== count || patched !== 0) fail(`unexpected gate ${id}; review the upstream bundle`);
  return source.replace(pattern, before => padded(before, marker));
}

function scopedGate(source, prefix, expression, suffix, marker, count, name) {
  const pattern = new RegExp(`(${prefix})(${expression}|${escapeRegex(marker)} *)(?=${suffix})`, "g");
  const matches = [...source.matchAll(pattern)];
  const patched = matches.filter(match => match[2].startsWith(marker)).length;
  if (matches.length !== count || (patched !== 0 && patched !== count)) {
    fail(`unexpected ${name}; review the upstream bundle`);
  }
  return source.replace(pattern, (_, start, before) => start + padded(before, marker));
}

function patchSharedCatalog(source) {
  const bindings = [...source.matchAll(new RegExp(CATALOG_BINDINGS, "g"))];
  if (bindings.length !== 1) fail("expected exactly one shared remote catalog declaration");
  const [declaration, remote, nav] = bindings[0];
  const start = bindings[0].index + declaration.length;
  const end = source.indexOf("enabledRemoteHostIdSet:", start);
  if (end < 0 || end - start > 2000) fail("shared remote catalog contract changed");
  const owner = source.slice(start, end);
  if (!owner.includes('"features.remote_connections"')) {
    fail("shared remote catalog contract changed");
  }
  // Calls with minified aliases need shorter markers to preserve byte offsets.
  const getter = `${CALL}\\(${MEMBER},${escapeRegex(nav)}\\)`;
  const navigation = scopedGate(owner, `return ${IDENT}\\(${IDENT}\\??\\.config,`, getter, "\\)",
    "!0/*fn*/", 2, "shared catalog navigation gates");
  // The same module exports the gate ID to other callers. Patch only the hook.
  const hook = `${CALL}\\(${escapeRegex(remote)}\\)`;
  const patched = scopedGate(navigation, `,${IDENT}:function\\(\\)\\{return`, hook, "\\}",
    "!0/*fr*/", 1, "shared catalog rollout hook");
  return source.slice(0, start) + patched + source.slice(end);
}

function patchCatalogState(source) {
  return scopedGate(source, "if\\(", `${CALL}\\(${MEMBER},"4114442250"\\)`,
    `\\)return"enabled";if\\(${IDENT}\\.isLoading\\)return"loading"`,
    NAV_MARKER, 1, "catalog navigation state gate");
}

function catalogSettingsExport(source) {
  // 26.1201 inlines the hidden-tab ID in the shared catalog's exports.
  const factory = new RegExp(
    `[,{](${IDENT})(?::\\(function)?\\(${IDENT},${IDENT},${IDENT}\\)\\{var [^;{}]+;${CATALOG_BINDINGS}`);
  const match = factory.exec(source);
  if (!match) return;
  const start = match.index + match[0].length;
  const end = source.indexOf("enabledRemoteHostIdSet:", start);
  if (end < 0 || end - start > 2000) return;
  const owner = source.slice(start, end);
  const exported = [...owner.matchAll(new RegExp(
    `\\.d\\(${IDENT},\\{\\},\\{${IDENT}:function\\(\\)\\{return${CALL}\\(${IDENT}\\)\\},(${IDENT}):"782640499",`, "g"))];
  if (exported.length === 1) return [match[1], exported[0][1]];
}

function atomCatalogOwner(source) {
  const factory = new RegExp(
    `${rspackFactory()}var [^;{}]+;(?:\\2\\("${IDENT}"\\);var [^;{}]+;)?${ATOM_CATALOG_BINDINGS}`, "g");
  const matches = [...source.matchAll(factory)];
  if (matches.length !== 1) fail("expected one remote catalog atom module");
  const [declaration, id, , remote, state] = matches[0];
  const start = matches[0].index + declaration.length;
  const end = source.indexOf("enabledRemoteHostIdSet:", start);
  if (end < 0 || end - start > 2000) fail("remote catalog atom contract changed");
  const owner = source.slice(start, end);
  const prefix = `\\.d\\(${IDENT},\\{\\},\\{${IDENT}:function\\(\\)\\{return ?${ATOM_CALL}\\(${IDENT}\\)\\},(?<hiddenTab>${IDENT}):"782640499",`;
  const bindings = `${IDENT}:${IDENT},(?<catalogState>${IDENT}):${escapeRegex(state)},(?<rollout>${IDENT}):${escapeRegex(remote)},`;
  const rolloutHook = `(?<hook>${IDENT}):function\\(\\)\\{return`;
  // 26.1212 exports the rollout hook before the state bindings and uses
  // short member calls. Its hook needs a shorter marker to fit in place.
  const layouts = [
    [`${prefix}${bindings}${rolloutHook}`, REMOTE_MARKER],
    [`${prefix}${rolloutHook}[^{}]*\\},${bindings}`, SHORT_REMOTE_MARKER],
  ];
  const exported = layouts.flatMap(([pattern, marker]) =>
    [...owner.matchAll(new RegExp(pattern, "g"))].map(match => ({ ...match.groups, marker })));
  if (exported.length !== 1) fail("remote catalog atom exports changed");
  const { hiddenTab, catalogState, rollout, hook, marker } = exported[0];
  return { start, end, owner, remote, hook, marker, settingsExport: [id, hiddenTab, catalogState, rollout] };
}

function patchAtomCatalog(source) {
  const { start, end, owner, remote, hook, marker } = atomCatalogOwner(source);
  const config = `\\)\\{if\\(!0===\\k<config>\\?\\.\\["features\\.remote_connections"\\]\\)return!0;`;
  // 26.1215 also reads the nested config. Keep both reads and the loading
  // fallback intact by changing only the navigation gate passed to it.
  const nested = `let (?<features>${IDENT})=\\k<config>\\?\\.features;return null==\\k<features>\\|\\|` +
    `"object"!=typeof \\k<features>\\|\\|Array\\.isArray\\(\\k<features>\\)\\?\\k<enabled>:` +
    `Object\\.getOwnPropertyDescriptor\\(\\k<features>,"remote_connections"\\)\\?\\.value===!0\\|\\|\\k<enabled>`;
  const navigation = scopedGate(owner, `isPending:${IDENT}\\}=${IDENT}\\(${MEMBER},(?:${IDENT}|"local")\\),${IDENT}=`,
    `${IDENT}\\(${MEMBER},"4114442250"\\)`,
    `;return!function\\((?<config>${IDENT}),(?<enabled>${IDENT})${config}(?:return \\k<enabled>|${nested})\\}`,
    NAV_MARKER, 1, "remote catalog atom navigation gate");
  const patched = scopedGate(navigation, `,${escapeRegex(hook)}:function\\(\\)\\{return`,
    ` ?${ATOM_CALL}\\(${escapeRegex(remote)}\\)`, `\\},${IDENT}:`,
    marker, 1, "remote catalog atom rollout hook");
  return source.slice(0, start) + patched + source.slice(end);
}

function catalogTabsMatch(source, settingsExport) {
  const [id, hiddenTab, state, rollout] = settingsExport.map(escapeRegex);
  const imports = [...source.matchAll(new RegExp(`(${IDENT})=${IDENT}\\("${id}"\\)`, "g"))];
  const matches = imports.flatMap(([, imported]) => {
    const alias = escapeRegex(imported);
    const pattern = new RegExp(
      `(?<enabled>${IDENT})="enabled"===(?<get>${IDENT})\\((?<catalog>${alias})\\.${state}\\),(?<visible>${IDENT})=\\k<enabled>&&${ATOM_CALL}\\(\\{` +
      `remoteControlConnectionsState:\\k<get>\\(${MEMBER}\\),slingshotEnabled:(?<rollout>\\k<get>\\(${MEMBER},${alias}\\.${rollout}\\)|${escapeRegex(REMOTE_MARKER)} *|${escapeRegex(SHORT_REMOTE_MARKER)} *)\\}\\),` +
      `(?<flags>${IDENT})="page"===${IDENT}\\?${MEMBER}:${MEMBER},(?<tabs>${IDENT})=\\[\\];return ` +
      `(?<local>\\k<visible>&&\\k<tabs>\\.push\\("control-this-mac"\\)|${escapeRegex(LOCAL_TAB_MARKER)} *),` +
      `\\(\\k<visible>\\|\\|0\\)&&(?<hidden>!\\k<get>\\(\\k<flags>,${alias}\\.${hiddenTab}\\)|${escapeRegex(OUTBOUND_TAB_MARKER)} *)` +
      `&&\\k<tabs>\\.push\\("access-other-devices"\\),\\k<enabled>&&`, "g");
    return [...source.matchAll(pattern)];
  });
  if (matches.length !== 1) fail("remote catalog tab contract changed");
  return matches[0];
}

function catalogTabsModule(source, settingsExport) {
  const match = catalogTabsMatch(source, settingsExport);
  const factory = [...source.matchAll(new RegExp(rspackFactory(), "g"))]
    .findLast(candidate => candidate.index < match.index);
  if (!factory) return;
  const [declaration, id, load] = factory;
  const start = factory.index + declaration.length;
  const prelude = source.slice(start, match.index).match(/^var [^;{}]+;/)?.[0];
  const imported = new RegExp(`\\b${escapeRegex(match.groups.catalog)}=${escapeRegex(load)}\\("${escapeRegex(settingsExport[0])}"\\)`);
  if (!prelude || !imported.test(prelude)) fail("remote catalog tab module import changed");
  return id;
}

function patchCatalogTabs(source, settingsExport, tabsModule) {
  let start = 0;
  let end = source.length;
  if (tabsModule) {
    const factories = [...source.matchAll(new RegExp(rspackFactory(), "g"))];
    const owners = factories.filter(factory => factory[1] === tabsModule);
    if (owners.length !== 1) fail("expected one remote catalog tab module per bundle");
    start = owners[0].index;
    end = factories[factories.indexOf(owners[0]) + 1]?.index ?? end;
  }
  const owner = source.slice(start, end);
  const match = catalogTabsMatch(owner, settingsExport);
  const [before] = match;
  const { rollout: rolloutGate, local, hidden } = match.groups;
  const rolloutMarker = rolloutGate.length < REMOTE_MARKER.length ? SHORT_REMOTE_MARKER : REMOTE_MARKER;
  // The tabs share the visibility check. Keep its backend state in the
  // outbound path and suppress the unsupported local-host tab.
  const patched = before
    .replace(`slingshotEnabled:${rolloutGate}`, `slingshotEnabled:${padded(rolloutGate, rolloutMarker)}`)
    .replace(`return ${local},`, `return ${padded(local, LOCAL_TAB_MARKER)},`)
    .replace(`&&${hidden}&&`, `&&${padded(hidden, OUTBOUND_TAB_MARKER)}&&`);
  const position = start + match.index;
  return source.slice(0, position) + patched + source.slice(position + before.length);
}

function settingsGateOwners(source, sharedSettings, settingsExport) {
  if (settingsExport) {
    const [id, key] = settingsExport.map(escapeRegex);
    const imports = [...source.matchAll(new RegExp(`(${IDENT})=${IDENT}\\("${id}"\\)`, "g"))];
    return imports.flatMap(([, alias]) => [...source.matchAll(new RegExp(
      `(${IDENT})=${CALL}\\(${escapeRegex(alias)}\\.${key}\\)`, "g"))]);
  }
  if (!sharedSettings) {
    return [...source.matchAll(new RegExp(`(${IDENT})=${CALL}\\(([\`\"])782640499\\2\\)`, "g"))];
  }
  // The settings component imports the hidden-tab ID from the search module.
  const modules = [...source.matchAll(new RegExp(
    `[,{](${IDENT})\\(${IDENT},${IDENT},${IDENT}\\)\\{var [^;{}]+;let (${IDENT})="782640499",`, "g"))];
  if (modules.length !== 1) fail("expected exactly one settings gate declaration");
  const [declaration, id, binding] = modules[0];
  const start = modules[0].index + declaration.length;
  const owner = source.slice(start, start + 6000);
  const match = new RegExp(`\\.d\\(${IDENT},\\{\\},\\{(?:[^{}]*,)?(${IDENT}):${escapeRegex(binding)}(?=[,}])[^{}]*\\}\\)\\}`)
    .exec(owner);
  if (!match || !owner.slice(0, match.index).includes("settings.remoteConnections.tabs.accessOtherDevices")) {
    fail("settings gate export contract changed");
  }
  const imports = [...source.matchAll(new RegExp(`(${IDENT})=${IDENT}\\("${escapeRegex(id)}"\\)`, "g"))];
  if (imports.length !== 1) fail("expected exactly one settings gate import");
  return [...source.matchAll(new RegExp(`(${IDENT})=${CALL}\\(${escapeRegex(imports[0][1])}\\.${escapeRegex(match[1])}\\)`, "g"))];
}

function visibilityOwners(source) {
  return [...source.matchAll(/function [A-Za-z_$][\w$]*\(\{remoteControlConnectionsState:([A-Za-z_$][\w$]*),slingshotEnabled:([A-Za-z_$][\w$]*)\}\)\{([^{}]*)\}/g)];
}

function validateVisibility(source) {
  const owners = visibilityOwners(source);
  if (owners.length !== 1) fail("expected exactly one remote-control visibility function");
  const [, state, enabled, body] = owners[0];
  if (body !== `return ${enabled}&&(${state}?.available??!0)&&${state}?.accessRequired!==!0`) {
    fail("remote-control visibility contract changed");
  }
}

function patchSource(kind, source, { splitVisibility, splitBridge, settingsExport, tabsModule }) {
  if (kind === "main") {
    // Keep the wrapper's signedPayloadBase64 and canonical payload validation.
    if (!source.includes("Remote control device keys require resourcesPath") &&
        !source.includes("Device keys require resourcesPath")) {
      fail("device-key wrapper changed: resourcesPath guard");
    }
    for (const anchor of [
      "codex-device-key-sign-payload/v1",
      "Invalid remote-control device-key connection audience",
      "Invalid remote-control device-key enrollment audience",
      "this.getAddon().signDeviceKey(",
    ]) {
      if (!source.includes(anchor)) fail(`device-key wrapper changed: ${anchor}`);
    }
    // Vite uses template literals; rspack/SWC uses double-quoted strings.
    const nativeNames = [...source.matchAll(/([`"])remote-control-device-key\.node\1/g)];
    const softwareNames = [...source.matchAll(/([`"])flatpak-device-key\.cjs\1/g)];
    if (nativeNames.length === 0 && softwareNames.length === 1) return source;
    if (nativeNames.length !== 1 || softwareNames.length !== 0) {
      fail("expected exactly one native device-key filename");
    }
    const [before, quote] = nativeNames[0];
    return source.replace(before, padded(before, `${quote}flatpak-device-key.cjs${quote}`));
  }
  if (kind === "initial") {
    if (!splitBridge) {
      for (const anchor of [
        "[remote-connections/gate-bridge]",
        "set-remote-control-connections-enabled",
      ]) {
        if (!source.includes(anchor)) fail(`remote catalog contract changed: ${anchor}`);
      }
    }
    if (splitVisibility) {
      if (visibilityOwners(source).length) fail("ambiguous remote-control visibility layout");
    } else {
      validateVisibility(source);
    }
    source = gate(source, "4114442250", NAV_MARKER, 2);
    // Both the loader hook and the enablement bridge must agree; changing
    // visibility alone leaves the main process with an empty catalog.
    return gate(source, "1042620455", REMOTE_MARKER, splitBridge ? 1 : 2);
  }
  if (kind === "catalog") {
    // Only the shared navigation/loader owner: other copies of 1042620455
    // guard computer-use capabilities and must retain their upstream checks.
    source = gate(source, "4114442250", NAV_MARKER, 2);
    return gate(source, "1042620455", REMOTE_MARKER, 1);
  }
  if (kind === "sharedCatalog") return patchSharedCatalog(source);
  if (kind === "atomCatalog") return patchAtomCatalog(source);
  if (kind === "catalogTabs") return patchCatalogTabs(source, settingsExport, tabsModule);
  if (kind === "catalogState") return patchCatalogState(source);
  if (kind === "bridge") {
    // 26.1021 moved the bridge into app-runtime and replaced its IPC call
    // with a service method. Leave loading and one-to-one pairing unchanged.
    const marker = "[remote-connections/gate-bridge]";
    const index = source.indexOf(marker);
    const start = source.lastIndexOf("function ", index);
    const next = source.indexOf("function ", index);
    const end = next === -1 ? source.length : next;
    const owner = source.slice(start, end);
    const serviceCall = `\\.setRemoteControlEnabled\\(\\{enabled:${IDENT},oneToOnePairingInAppEnabled:${IDENT}\\}\\)`;
    const inlineCall = new RegExp(`${IDENT}\\|\\|(?:(${IDENT})==null\\|\\|\\1|null==(${IDENT})\\|\\|\\2)${serviceCall}`);
    // 26.1201 checks loading and service availability before starting a retry loop.
    const retryCall = new RegExp(
      `(${IDENT})=${MEMBER}\\.remoteConnections;if\\(${IDENT}\\|\\|null==\\1\\)return;` +
      `let ${IDENT}=new AbortController,${IDENT}=\\[[^\\]{};]*\\],(${IDENT})=\\(\\)=>\\{` +
      `window\\.clearTimeout\\(${IDENT}\\),window\\.removeEventListener\\("focus",\\2\\),\\1${serviceCall}`);
    if (source.split(marker).length !== 2 || start < 0 || owner.length > 6000 ||
        !/^function [A-Za-z_$][\w$]*\(\)\{/.test(owner) ||
        owner.split(".remoteConnections").length !== 2 ||
        owner.split(".setRemoteControlEnabled(").length !== 2 ||
        !(inlineCall.test(owner) || retryCall.test(owner))) {
      fail("remote catalog service bridge contract changed");
    }
    return source.slice(0, start) + gate(owner, "1042620455", REMOTE_MARKER, 1) + source.slice(end);
  }
  if (kind === "visibility") {
    // 26.924.50649 extracted this function from app-initial. Validate its
    // backend availability/access checks without modifying any of its bytes.
    validateVisibility(source);
    return source;
  }
  if (splitVisibility && !source.includes(`from"./${splitVisibility}"`)) {
    fail("settings no longer imports the remote-control visibility bundle");
  }
  const owners = settingsGateOwners(source, kind === "sharedSettings", settingsExport);
  if (owners.length !== 1) fail("outbound tab gate owner changed");
  const owner = escapeRegex(owners[0][1]);
  const pattern = new RegExp(`(${IDENT}=)!(?:${owner}|0) *(?=,${IDENT}=(?:${IDENT}==null|null==${IDENT}))`, "g");
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) fail("outbound tab gate consumer changed");
  source = source.replace(pattern, (before, prefix) => padded(before, `${prefix}!0`));
  // Opening the shared Connections section also exposes the local-host tab.
  // Hide that unsupported setup while retaining outbound and SSH tabs.
  const tabs = /,([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)&&!([01]),([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)&&\(\2\|\|!1\),([A-Za-z_$][\w$]*)=\2&&!0,/g;
  const tabMatches = [...source.matchAll(tabs)];
  if (tabMatches.length !== 1 || !source.includes(`showControlThisMacTab:${tabMatches[0][1]}`)) {
    fail("local-host tab contract changed");
  }
  return source.replace(tabs, (before, localTab, section) =>
    before.replace(`${localTab}=${section}&&!0`, `${localTab}=${section}&&!1`));
}

function walk(node, prefix = "", files = []) {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walk(entry, path, files);
    else files.push({ path, entry });
  }
  return files;
}

function read(fd, length, position) {
  const bytes = Buffer.alloc(length);
  if (fs.readSync(fd, bytes, 0, length, position) !== length) fail("truncated ASAR");
  return bytes;
}

function openArchive(filename, mode) {
  const fd = fs.openSync(filename, mode === "write" ? "r+" : "r");
  try {
    const prelude = read(fd, 16, 0);
    const headerSize = prelude.readUInt32LE(12);
    const dataOffset = 8 + prelude.readUInt32LE(4);
    if (prelude.readUInt32LE(0) !== 4 || headerSize === 0 ||
        headerSize > 64 << 20 || dataOffset < 16 + headerSize) fail("unsupported ASAR header");
    const header = JSON.parse(read(fd, headerSize, 16).toString("utf8"));
    const archive = { fd, header, headerSize, dataOffset };
    archive.files = walk(header).map(file => ({ ...file, archive }));
    return archive;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function readEntry({ entry, path, archive: { fd, dataOffset } }) {
  const position = dataOffset + Number(entry.offset);
  if (entry.unpacked || entry.offset == null || !Number.isSafeInteger(position) ||
      position < dataOffset || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
    fail(`unsupported entry: ${path}`);
  }
  return { original: read(fd, entry.size, position), position };
}

function hash(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function rspackTargets(files) {
  const owners = { catalog: [], sharedCatalog: [], atomCatalog: [], bridge: [], settings: [], sharedSettings: [], visibility: [] };
  const sharedCatalog = new RegExp(CATALOG_BINDINGS);
  const atomCatalog = new RegExp(ATOM_CATALOG_BINDINGS);
  const catalogExports = [];
  const chunks = files.filter(file => /^webview\/assets\/async\/\d+\.[a-f\d]+\.js$/.test(file.path));
  for (const file of chunks) {
    const source = readEntry(file).original.toString("utf8");
    if (sharedCatalog.test(source)) {
      owners.sharedCatalog.push(file);
      catalogExports.push(catalogSettingsExport(source));
    } else if (atomCatalog.test(source)) {
      owners.atomCatalog.push(file);
      catalogExports.push(atomCatalogOwner(source).settingsExport);
    } else if (source.includes('"4114442250"') || source.includes(NAV_MARKER)) {
      owners.catalog.push(file);
    }
    if (source.includes("[remote-connections/gate-bridge]")) owners.bridge.push(file);
    if (source.includes('"782640499"')) owners.settings.push(file);
    if (source.includes("RemoteConnectionsSettings:")) owners.sharedSettings.push(file);
    if (/function [A-Za-z_$][\w$]*\(\{remoteControlConnectionsState:/.test(source)) owners.visibility.push(file);
  }
  const splitCatalog = owners.sharedCatalog.length > 0;
  const catalogUsesAtom = owners.atomCatalog.length > 0;
  if (catalogUsesAtom && (splitCatalog || owners.catalog.length)) fail("ambiguous remote catalog layout");
  const settingsOwner = splitCatalog || catalogUsesAtom ? "sharedSettings" : "settings";
  const required = [catalogUsesAtom ? "atomCatalog" : "catalog", "bridge", settingsOwner];
  for (const kind of required) {
    if (owners[kind].length !== 1) fail(`expected one rspack ${kind} bundle, found ${owners[kind].length}`);
  }
  if (owners.visibility.length === 0) fail("remote-control visibility bundles missing");
  const settingsExport = catalogExports.find(Boolean);
  if (settingsExport && catalogExports.some(entry => entry?.join(".") !== settingsExport.join("."))) {
    fail("shared catalog settings exports disagree");
  }
  let settingsFiles = owners[settingsOwner];
  let tabsModule;
  if (catalogUsesAtom) {
    tabsModule = catalogTabsModule(readEntry(settingsFiles[0]).original.toString("utf8"), settingsExport);
    // Rspack can emit copies of the settings tab module in different chunks.
    // Resolve them by factory ID, so a drifted copy still gets validated.
    if (tabsModule) {
      const factory = new RegExp(rspackFactory(escapeRegex(tabsModule)));
      settingsFiles = chunks.filter(file => factory.test(readEntry(file).original.toString("utf8")));
    }
  }
  const roles = [
    [splitCatalog ? "catalogState" : "catalog", owners.catalog],
    ["sharedCatalog", owners.sharedCatalog],
    ["atomCatalog", owners.atomCatalog],
    ["bridge", owners.bridge],
    [catalogUsesAtom ? "catalogTabs" : settingsOwner, settingsFiles],
    ["visibility", owners.visibility],
  ];
  if (!splitCatalog) {
    // Atom layouts can bundle the read-only visibility check with the tabs
    // or the catalog itself (26.1218). Both roles still run on that file.
    const paths = roles.flatMap(([kind, files]) => files
      .filter(file => !(catalogUsesAtom && kind === "visibility" &&
        (settingsFiles.includes(file) || owners.atomCatalog.includes(file))))
      .map(file => file.path));
    if (new Set(paths).size !== paths.length) fail("overlapping rspack remote-control owners");
  }
  const targets = roles.flatMap(([kind, matches]) =>
    matches.map(file => [kind, { test: path => path === file.path }]));
  return { targets, settingsExport, tabsModule };
}

function run() {
  const args = process.argv.slice(2);
  const mode = args[0]?.startsWith("--") ? args.shift() : "write";
  if (!["write", "--check", "--verify"].includes(mode) || args.length !== 1) {
    fail("usage: patch-remote-control.js [--check|--verify] APP.ASAR");
  }
  const app = openArchive(args[0], mode);
  let renderer = app;
  try {
    // Since 26.1123, the renderer lives in webview.asar beside app.asar.
    const webviewPath = path.join(path.dirname(args[0]), "webview.asar");
    if (fs.lstatSync(webviewPath, { throwIfNoEntry: false })?.isFile()) {
      renderer = openArchive(webviewPath, mode);
    }
    const archives = renderer === app ? [app] : [app, renderer];
    const files = renderer.files;
    const targets = [
      // 26.1027 replaced the Vite main bundle with rspack bootstrap chunks.
      // Resolve the one device-key owner, not a particular chunk number/hash.
      ["main", /^\.vite\/build\/(?:main-[^/]+|early-bootstrap(?:-[^/]+)?)\.js$/],
      ["initial", /^webview\/assets\/app-initial-[^/]+\.js$/],
      ["settings", /^webview\/assets\/remote-connections-settings-[^/]+\.js$/],
    ];
    const rspack = !files.some(file => targets[1][1].test(file.path)) &&
      files.some(file => /^webview\/assets\/async\/\d+\.[a-f\d]+\.js$/.test(file.path));
    let splitVisibility, splitBridge, settingsExport, tabsModule;
    if (rspack) {
      let rendererTargets;
      ({ targets: rendererTargets, settingsExport, tabsModule } = rspackTargets(files));
      targets.splice(1, 2, ...rendererTargets);
    } else {
      const visibilityPattern = /^webview\/assets\/remote-control-connections-visibility-[^/]+\.js$/;
      const visibility = files.filter(file => visibilityPattern.test(file.path));
      if (visibility.length > 1) fail("expected at most one remote-control visibility bundle");
      splitVisibility = visibility[0]?.path.split("/").at(-1);
      if (splitVisibility) targets.push(["visibility", visibilityPattern]);
      const bridgePattern = /^webview\/assets\/app-runtime-[^/]+\.js$/;
      const bridgeOwners = files.filter(file => targets[1][1].test(file.path) || bridgePattern.test(file.path))
        .filter(file => readEntry(file).original.includes("[remote-connections/gate-bridge]"));
      if (bridgeOwners.length !== 1) fail("expected exactly one remote catalog bridge owner");
      splitBridge = bridgePattern.test(bridgeOwners[0].path);
      if (splitBridge) targets.push(["bridge", bridgePattern]);
    }
    const selected = new Map();
    for (const [kind, pattern] of targets) {
      const candidates = kind === "main" ? app.files : files;
      let matches = candidates.filter(file => pattern.test(file.path));
      if (kind === "main") {
        matches = matches.filter(file =>
          /([`"])(?:remote-control-device-key\.node|flatpak-device-key\.cjs)\1/.test(
            readEntry(file).original.toString("utf8")));
      }
      if (matches.length !== 1) fail(`expected one ${kind} bundle, found ${matches.length}`);
      const [file] = matches;
      if (!selected.has(file)) selected.set(file, []);
      selected.get(file).push(kind);
    }
    const writes = [];
    for (const [file, kinds] of selected) {
      const { entry, path, archive } = file;
      const { original, position } = readEntry(file);
      let source = original.toString("utf8");
      for (const kind of kinds) source = patchSource(kind, source, { splitVisibility, splitBridge, settingsExport, tabsModule });
      const contents = Buffer.from(source);
      if (contents.length !== original.length) fail(`rewrite changed size: ${path}`);
      const integrity = entry.integrity;
      if (integrity?.algorithm !== "SHA256" || !Number.isSafeInteger(integrity.blockSize) ||
          integrity.blockSize <= 0) fail(`unsupported integrity: ${path}`);
      // Validate even in check mode, before any file is modified.
      const digest = hash(original);
      const blocks = [];
      for (let offset = 0; offset < original.length; offset += integrity.blockSize) {
        blocks.push(hash(original.subarray(offset, offset + integrity.blockSize)));
      }
      if (integrity.hash !== digest || JSON.stringify(integrity.blocks) !== JSON.stringify(blocks)) {
        fail(`integrity mismatch: ${path}`);
      }
      if (contents.equals(original)) continue;
      integrity.hash = hash(contents);
      integrity.blocks = [];
      for (let offset = 0; offset < contents.length; offset += integrity.blockSize) {
        integrity.blocks.push(hash(contents.subarray(offset, offset + integrity.blockSize)));
      }
      writes.push({ contents, position, archive });
    }
    const headers = archives.map(archive => {
      const bytes = Buffer.from(JSON.stringify(archive.header));
      if (bytes.length !== archive.headerSize) fail("integrity update changed header length");
      return { archive, bytes };
    });
    if (mode === "--verify" && writes.length) fail("outbound remote control is not fully patched");
    if (mode === "write" && writes.length) {
      for (const { contents, position, archive } of writes) {
        fs.writeSync(archive.fd, contents, 0, contents.length, position);
      }
      for (const { archive, bytes } of headers) {
        if (!writes.some(write => write.archive === archive)) continue;
        fs.writeSync(archive.fd, bytes, 0, bytes.length, 16);
        fs.fsyncSync(archive.fd);
      }
    }
    console.log(`patch-remote-control: ${writes.length ? mode === "--check" ? "would patch" : "patched" : "already patched"} (${writes.length} bundles)`);
  } finally {
    if (renderer !== app) fs.closeSync(renderer.fd);
    fs.closeSync(app.fd);
  }
}

try {
  run();
} catch (error) {
  console.error(`patch-remote-control: ${error.message}`);
  process.exitCode = 1;
}
