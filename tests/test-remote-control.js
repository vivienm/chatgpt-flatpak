"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const patcher = path.resolve(__dirname, "../build-aux/patch-remote-control.js");
const mainPath = ".vite/build/main-test.js";
const initialPath = "webview/assets/app-initial-test.js";
const settingsPath = "webview/assets/remote-connections-settings-test.js";
const visibilityPath = "webview/assets/remote-control-connections-visibility-test.js";
const runtimePath = "webview/assets/app-runtime-test.js";
const visibilitySource = "function visible({remoteControlConnectionsState:e,slingshotEnabled:t})" +
  "{return t&&(e?.available??!0)&&e?.accessRequired!==!0}";
const legacyBridge = "function bridge(){const enabled=check(`1042620455`)||pairing;" +
  "return send(`set-remote-control-connections-enabled`,{enabled})}";
const fixture = {
  [mainPath]: "const text='café 中文 😀';const addon=`remote-control-device-key.node`;" +
    "const notes=['Remote control device keys require resourcesPath'," +
    "'codex-device-key-sign-payload/v1'," +
    "'Invalid remote-control device-key connection audience'," +
    "'Invalid remote-control device-key enrollment audience'];" +
    "function sign(e,n){return this.getAddon().signDeviceKey(e,n)}",
  [initialPath]: "const log='[remote-connections/gate-bridge]';" +
    "function nav(){return get(flag,`4114442250`)}" +
    "function list(){return get(flag,`4114442250`)}" +
    "function load(){return check(`1042620455`)}" +
    legacyBridge +
    visibilitySource,
  [settingsPath]: "function settings(){let p=check(`782640499`),K=!p,de=v==null;return K}" +
    "function tabs(){let G=true,K=true,Re=G&&!0,ze=K&&(G||!1),Be=G&&!0,last;" +
    "return {showControlThisMacTab:Re,showControlOtherDevices:ze,showSsh:Be}}",
  "untouched.txt": "Do not modify unrelated bytes.",
};
const visibilityImport = 'import{visible}from"./remote-control-connections-visibility-test.js";';
const splitFixture = {
  ...fixture,
  [initialPath]: fixture[initialPath].replace(visibilitySource, ""),
  [settingsPath]: visibilityImport + fixture[settingsPath],
  [visibilityPath]: visibilitySource,
};
// 26.1021 moved the compiled enablement effect into app-runtime. Keep its
// loading guard, service call, pairing gate and dependency list observable.
const serviceBridge = "function bridge(){let e=cache(10),{checkGate:t,isLoading:n}=rollout(),r;" +
  "e[0]===t?r=e[1]:(r=t(pairingGate),e[0]=t,e[1]=r);let i=r,a;" +
  "e[2]!==t||e[3]!==i?(a=t(`1042620455`)||i,e[2]=t,e[3]=i,e[4]=a):a=e[4];" +
  "let o=a,s,c;return e[5]!==n||e[6]!==i||e[7]!==o?(s=()=>{let e=B.remoteConnections;" +
  "n||e==null||e.setRemoteControlEnabled({enabled:o,oneToOnePairingInAppEnabled:i})" +
  ".catch(e=>{log(`[remote-connections/gate-bridge] sync_failed`,e)})},c=[n,i,o]," +
  "e[5]=n,e[6]=i,e[7]=o,e[8]=s,e[9]=c):(s=e[8],c=e[9]),effect(s,c),null}";
const serviceFixture = {
  ...splitFixture,
  [initialPath]: splitFixture[initialPath].replace("const log='[remote-connections/gate-bridge]';", "")
    .replace(legacyBridge, ""),
  [runtimePath]: serviceBridge + "function unrelated(){return check(`1042620455`)}",
};
const rspackMainPath = ".vite/build/early-bootstrap-916-test.js";
const { [mainPath]: viteMain, ...serviceWithoutMain } = serviceFixture;
const rspackFixture = {
  ...serviceWithoutMain,
  [rspackMainPath]: viteMain.replace("`remote-control-device-key.node`", '"remote-control-device-key.node"'),
  ".vite/build/early-bootstrap.js": "const entry = 'unrelated bootstrap';",
  ".vite/build/early-bootstrap-339-test.js": "const other = 'unrelated main chunk';",
  // A worker is not a main-process owner, even if it mentions the filename.
  ".vite/build/worker.js": viteMain,
};

function hash(bytes) { return crypto.createHash("sha256").update(bytes).digest("hex"); }

function makeAsar(filename, sources = fixture, mutateHeader = () => {}) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [name, source] of Object.entries(sources)) {
    const bytes = Buffer.from(source);
    let parent = header;
    const segments = name.split("/");
    for (const part of segments.slice(0, -1)) parent = parent.files[part] ||= { files: {} };
    const blocks = [];
    for (let i = 0; i < bytes.length; i += 64) blocks.push(hash(bytes.subarray(i, i + 64)));
    parent.files[segments.at(-1)] = {
      size: bytes.length, offset: String(offset),
      integrity: { algorithm: "SHA256", blockSize: 64, hash: hash(bytes), blocks },
    };
    chunks.push(bytes);
    offset += bytes.length;
  }
  mutateHeader(header);
  const json = Buffer.from(JSON.stringify(header));
  const padded = (json.length + 3) & ~3;
  const prelude = Buffer.alloc(16 + padded);
  prelude.writeUInt32LE(4, 0);
  prelude.writeUInt32LE(8 + padded, 4);
  prelude.writeUInt32LE(4 + padded, 8);
  prelude.writeUInt32LE(json.length, 12);
  json.copy(prelude, 16);
  fs.writeFileSync(filename, Buffer.concat([prelude, ...chunks]));
}

function readAsar(filename) {
  const bytes = fs.readFileSync(filename);
  const header = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)));
  const start = 8 + bytes.readUInt32LE(4);
  const files = {};
  function walk(node, prefix = "") {
    for (const [name, entry] of Object.entries(node.files)) {
      const filename = prefix + name;
      if (entry.files) walk(entry, filename + "/");
      else {
        const data = bytes.subarray(start + Number(entry.offset), start + Number(entry.offset) + entry.size);
        assert.equal(entry.integrity.hash, hash(data));
        const blocks = [];
        for (let i = 0; i < data.length; i += 64) blocks.push(hash(data.subarray(i, i + 64)));
        assert.deepEqual(entry.integrity.blocks, blocks);
        files[filename] = { text: data.toString(), offset: entry.offset, size: entry.size };
      }
    }
  }
  walk(header);
  return files;
}

function run(...args) { return spawnSync(process.execPath, [patcher, ...args], { encoding: "utf8" }); }

function testLayout(layout, sources, deviceKeyPath = mainPath) {
  const service = sources[runtimePath] != null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-patch-test-"));
  const archive = path.join(root, "app.asar");
  try {
    makeAsar(archive, sources);
    const original = fs.readFileSync(archive);
    assert.equal(run("--check", archive).status, 0);
    assert.notEqual(run("--verify", archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), original);
    const before = readAsar(archive);
    const result = run(archive);
    assert.equal(result.status, 0, result.stderr);
    const after = readAsar(archive);
    assert.equal(fs.statSync(archive).size, original.length);
    for (const name of Object.keys(before)) {
      assert.equal(after[name].offset, before[name].offset);
      assert.equal(after[name].size, before[name].size);
    }
    assert.deepEqual(after["untouched.txt"], before["untouched.txt"]);
    if (layout !== "inline") assert.deepEqual(after[visibilityPath], before[visibilityPath]);
    assert.ok(after[deviceKeyPath].text.includes("flatpak-device-key.cjs"));
    for (const name of Object.keys(sources)) {
      if (name.startsWith(".vite/build/") && name !== deviceKeyPath) {
        assert.deepEqual(after[name], before[name]);
      }
    }

    for (const patched of [false, true]) {
      const files = patched ? after : before;
      const context = vm.createContext({ get: () => false, check: () => false,
        flag: {}, pairing: false, send: (_method, params) => params.enabled, v: [] });
      context.cache = () => [];
      context.pairingGate = "pairing";
      context.rollout = () => ({ checkGate: id => id === "pairing" ? context.pairing : context.check(id), isLoading: context.loading });
      context.effect = fn => fn();
      context.B = { remoteConnections: { setRemoteControlEnabled: params => {
        context.bridgeResult = params;
        return { catch() {} };
      } } };
      vm.runInContext(files[initialPath].text + (files[visibilityPath]?.text ?? "") +
        (files[runtimePath]?.text ?? "") +
        files[settingsPath].text.replace(visibilityImport, ""), context);
      const calls = ["nav()", "list()", "load()"];
      if (!service) calls.push("bridge()");
      for (const call of calls) {
        assert.equal(vm.runInContext(call, context), patched, call);
      }
      if (service) {
        for (const pairing of [false, true]) {
          context.pairing = pairing;
          vm.runInContext("bridge()", context);
          assert.equal(context.bridgeResult.enabled, patched || pairing);
          assert.equal(context.bridgeResult.oneToOnePairingInAppEnabled, pairing);
        }
        context.bridgeResult = undefined;
        context.loading = true;
        vm.runInContext("bridge()", context);
        assert.equal(context.bridgeResult, undefined);
        context.loading = false;
        context.B.remoteConnections = null;
        vm.runInContext("bridge()", context);
        assert.equal(context.bridgeResult, undefined);
        assert.equal(vm.runInContext("unrelated()", context), false);
      }
      // A rollout hiding the outbound tab should no longer hide it.
      context.check = () => true;
      assert.equal(vm.runInContext("settings()", context), patched);
      assert.equal(vm.runInContext("tabs().showControlThisMacTab", context), !patched);
      assert.equal(vm.runInContext("tabs().showControlOtherDevices && tabs().showSsh", context), true);
      for (const [state, expected] of [
        [undefined, true],
        [{}, true],
        [{ available: true, accessRequired: false }, true],
        [{ available: false, accessRequired: false }, false],
        [{ available: true, accessRequired: true }, false],
      ]) {
        context.state = state;
        assert.equal(vm.runInContext("visible({remoteControlConnectionsState:state,slingshotEnabled:true})", context), expected);
        assert.equal(vm.runInContext("visible({remoteControlConnectionsState:state,slingshotEnabled:false})", context), false);
      }
    }
    const patched = fs.readFileSync(archive);
    assert.equal(run(archive).status, 0);
    assert.equal(run("--verify", archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), patched);

    const cases = [
      { ...sources, [settingsPath]: "upstream changed" },
      { ...sources, [initialPath]: sources[initialPath].replace("1042620455", "9999999999") },
      { ...sources, ".vite/build/main-duplicate.js": sources[deviceKeyPath] },
      { ...sources, [deviceKeyPath]: sources[deviceKeyPath].replace("connection audience", "changed audience") },
    ];
    for (const invalidSources of cases) {
      makeAsar(archive, invalidSources);
      const bytes = fs.readFileSync(archive);
      assert.notEqual(run(archive).status, 0);
      assert.deepEqual(fs.readFileSync(archive), bytes);
    }
    makeAsar(archive, sources, header => {
      header.files.webview.files.assets.files["remote-connections-settings-test.js"].integrity.hash = "0".repeat(64);
    });
    const invalid = fs.readFileSync(archive);
    assert.match(run(archive).stderr, /integrity mismatch/);
    assert.deepEqual(fs.readFileSync(archive), invalid);
    fs.writeFileSync(archive, original.subarray(0, 15));
    assert.match(run(archive).stderr, /truncated ASAR/);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}

for (const [layout, sources, deviceKeyPath] of [
  ["inline", fixture], ["split", splitFixture], ["service", serviceFixture],
  ["rspack", rspackFixture, rspackMainPath],
]) {
  test(`ASAR patch (${layout} visibility): behavior, integrity, offsets, idempotence and fail-before-write`,
    () => testLayout(layout, sources, deviceKeyPath));
}

test("rspack device-key owners must be unique, intact and fully validated before writing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-rspack-test-"));
  const archive = path.join(root, "app.asar");
  try {
    const { [rspackMainPath]: owner, ...withoutOwner } = rspackFixture;
    const cases = [
      withoutOwner,
      { ...rspackFixture, ".vite/build/early-bootstrap-887-test.js": owner },
      { ...rspackFixture, [mainPath]: viteMain },
      { ...rspackFixture, [rspackMainPath]: owner.replace('"remote-control-device-key.node"', '"unknown-addon.node"') },
      { ...rspackFixture, [rspackMainPath]: owner.replace("this.getAddon().signDeviceKey(", "this.getAddon().differentMethod(") },
      { ...rspackFixture, [rspackMainPath]: owner + 'const extra="remote-control-device-key.node";' },
      { ...rspackFixture, [rspackMainPath]: owner + 'const extra="flatpak-device-key.cjs";' },
    ];
    for (const sources of cases) {
      makeAsar(archive, sources);
      const original = fs.readFileSync(archive);
      for (const mode of [[], ["--check"], ["--verify"]]) {
        assert.notEqual(run(...mode, archive).status, 0);
        assert.deepEqual(fs.readFileSync(archive), original);
      }
    }
    makeAsar(archive, rspackFixture, header => {
      header.files[".vite"].files.build.files[rspackMainPath.split("/").at(-1)].integrity.hash = "0".repeat(64);
    });
    const original = fs.readFileSync(archive);
    assert.match(run(archive).stderr, /integrity mismatch/);
    assert.deepEqual(fs.readFileSync(archive), original);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("service bridge drift, ambiguity and integrity errors fail before writing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-bridge-test-"));
  const archive = path.join(root, "app.asar");
  try {
    const { [runtimePath]: removed, ...missingBridge } = serviceFixture;
    const cases = [
      missingBridge,
      { ...serviceFixture, [initialPath]: splitFixture[initialPath] },
      { ...serviceFixture, "webview/assets/app-runtime-duplicate.js": removed },
      ...[
        ["setRemoteControlEnabled", "differentMethod"],
        ["oneToOnePairingInAppEnabled:i", "oneToOnePairingInAppEnabled:!0"],
        ["n||e==null||", "e==null||"],
        ["1042620455", "9999999999"],
        ["[remote-connections/gate-bridge]", "changed-marker"],
      ].map(([before, after]) => ({ ...serviceFixture, [runtimePath]: removed.replace(before, after) })),
    ];
    for (const sources of cases) {
      makeAsar(archive, sources);
      const original = fs.readFileSync(archive);
      for (const mode of [[], ["--check"], ["--verify"]]) {
        assert.notEqual(run(...mode, archive).status, 0);
        assert.deepEqual(fs.readFileSync(archive), original);
      }
    }
    makeAsar(archive, serviceFixture, header => {
      header.files.webview.files.assets.files["app-runtime-test.js"].integrity.hash = "0".repeat(64);
    });
    const original = fs.readFileSync(archive);
    assert.match(run(archive).stderr, /integrity mismatch/);
    assert.deepEqual(fs.readFileSync(archive), original);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("visibility drift or an ambiguous/missing bundle fails before any ASAR write", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-visibility-test-"));
  const archive = path.join(root, "app.asar");
  try {
    for (const sources of [fixture, splitFixture]) {
      const ownerPath = sources === fixture ? initialPath : visibilityPath;
      for (const [before, after] of [
        ["?.available??!0", "?.available??!1"],
        ["?.accessRequired!==!0", "?.accessRequired===!0"],
        ["return t&&", "return !0&&"],
        [visibilitySource, visibilitySource + visibilitySource],
        [visibilitySource, ""],
      ]) {
        makeAsar(archive, { ...sources, [ownerPath]: sources[ownerPath].replace(before, after) });
        const original = fs.readFileSync(archive);
        for (const mode of [[], ["--check"], ["--verify"]]) {
          assert.notEqual(run(...mode, archive).status, 0, `${ownerPath}: ${before}`);
          assert.deepEqual(fs.readFileSync(archive), original);
        }
      }
    }
    const { [visibilityPath]: removed, ...missingVisibility } = splitFixture;
    const cases = [
      missingVisibility,
      { ...splitFixture, [initialPath]: fixture[initialPath] },
      { ...splitFixture, [settingsPath]: fixture[settingsPath] },
      { ...splitFixture, "webview/assets/remote-control-connections-visibility-duplicate.js": removed },
    ];
    for (const sources of cases) {
      makeAsar(archive, sources);
      const original = fs.readFileSync(archive);
      assert.notEqual(run(archive).status, 0);
      assert.deepEqual(fs.readFileSync(archive), original);
    }
    makeAsar(archive, splitFixture, header => {
      header.files.webview.files.assets.files[visibilityPath.split("/").at(-1)].integrity.hash = "0".repeat(64);
    });
    const original = fs.readFileSync(archive);
    assert.match(run(archive).stderr, /integrity mismatch/);
    assert.deepEqual(fs.readFileSync(archive), original);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

// 26.1029 moves the renderer to numbered rspack chunks, with SWC call forms,
// reordered null guards and shared visibility modules duplicated across chunks.
const asyncCatalog = "webview/assets/async/24191.7b05d5cf83.js";
const asyncBridge = "webview/assets/async/855047.05049c3449.js";
const asyncSettings = "webview/assets/async/14625.95f35fcee5.js";
const asyncVisibility = "webview/assets/async/389433.23e9feaa6e.js";
const asyncVisibilityCopy = "webview/assets/async/435221.eac941d988.js";
const asyncSources = {
  [rspackMainPath]: rspackFixture[rspackMainPath]
    .replace("Remote control device keys require resourcesPath", "Device keys require resourcesPath"),
  [asyncCatalog]: 'function nav(){return get(flag.gate,"4114442250")}' +
    'function list(){return get(flag.gate,"4114442250")}' +
    'function load(){return(0,rollout.check)("1042620455")}',
  [asyncBridge]: 'function bridge(){let e,t,n,a,i=cache(10),{checkGate:s,isLoading:r}=(0,rollout.use)();' +
    'i[0]!==s?(e=s(flag.pairing),i[0]=s,i[1]=e):e=i[1];let o=e;' +
    'i[2]!==s||i[3]!==o?(t=s("1042620455")||o,i[2]=s,i[3]=o,i[4]=t):t=i[4];let l=t;' +
    'return i[5]!==r||i[6]!==o||i[7]!==l?(n=()=>{let e=B.appServices.remoteConnections;' +
    'r||null==e||e.setRemoteControlEnabled({enabled:l,oneToOnePairingInAppEnabled:o}).catch(e=>{' +
    'log("[remote-connections/gate-bridge] sync_failed",e)})},a=[r,o,l],i[5]=r,i[6]=o,i[7]=l,' +
    'i[8]=n,i[9]=a):(n=i[8],a=i[9]),effect(n,a),null}function unrelated(){return check("1042620455")}',
  [asyncSettings]: 'function settings(){let p=(0,rollout.check)("782640499"),K=!p,de=null==v;return K}' +
    fixture[settingsPath].slice(fixture[settingsPath].indexOf("function tabs")),
  [asyncVisibility]: visibilitySource +
    'function lockedComputerUse(){return check("1042620455")&&requirements.allowLockedComputerUse!==!1}',
  [asyncVisibilityCopy]: visibilitySource.replaceAll("slingshotEnabled:t", "slingshotEnabled:n").replace("return t&&", "return n&&"),
  "webview/assets/async/123456.abcdef.js": 'function untouched(){return check("1042620455")}',
};

test("rspack renderer preserves access, pairing, loading and unrelated capability gates", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-async-test-"));
  const archive = path.join(root, "app.asar");
  try {
    makeAsar(archive, asyncSources);
    const original = fs.readFileSync(archive);
    const before = readAsar(archive);
    assert.equal(run("--check", archive).status, 0);
    assert.notEqual(run("--verify", archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), original);
    const result = run(archive);
    assert.equal(result.status, 0, result.stderr);
    const after = readAsar(archive);
    assert.equal(fs.statSync(archive).size, original.length);
    for (const name of Object.keys(before)) {
      assert.equal(after[name].offset, before[name].offset);
      assert.equal(after[name].size, before[name].size);
      if (![rspackMainPath, asyncCatalog, asyncBridge, asyncSettings].includes(name)) {
        assert.deepEqual(after[name], before[name]);
      }
    }
    assert.match(after[rspackMainPath].text, /flatpak-device-key\.cjs/);
    for (const patched of [false, true]) {
      const files = patched ? after : before;
      const context = vm.createContext({ flag: { pairing: "pairing" }, v: [], cache: () => [],
        get: () => false, check: () => false, effect: fn => fn(), log() {}, requirements: {} });
      context.rollout = { check: () => false,
        use: () => ({ checkGate: id => id === "pairing" ? context.pairing : false, isLoading: context.loading }) };
      context.B = { appServices: { remoteConnections: { setRemoteControlEnabled: params => {
        context.result = params;
        return { catch() {} };
      } } } };
      vm.runInContext([asyncCatalog, asyncBridge, asyncSettings, asyncVisibility].map(name => files[name].text).join("\n"), context);
      for (const call of ["nav()", "list()", "load()", "settings()"]) {
        // settings uses the inverse of the hidden-tab rollout.
        assert.equal(vm.runInContext(call, context), call === "settings()" ? true : patched);
      }
      context.rollout.check = () => true;
      assert.equal(vm.runInContext("settings()", context), patched);
      for (const pairing of [false, true]) {
        context.pairing = pairing;
        vm.runInContext("bridge()", context);
        assert.equal(context.result.enabled, patched || pairing);
        assert.equal(context.result.oneToOnePairingInAppEnabled, pairing);
      }
      context.result = undefined;
      context.loading = true;
      vm.runInContext("bridge()", context);
      assert.equal(context.result, undefined);
      context.loading = false;
      context.B.appServices.remoteConnections = null;
      vm.runInContext("bridge()", context);
      assert.equal(context.result, undefined);
      assert.equal(vm.runInContext("unrelated()", context), false);
      assert.equal(vm.runInContext("lockedComputerUse()", context), false);
      assert.equal(vm.runInContext("tabs().showControlThisMacTab", context), !patched);
      assert.equal(vm.runInContext("tabs().showControlOtherDevices && tabs().showSsh", context), true);
      for (const state of [{ available: false }, { available: true, accessRequired: true }, { available: true }]) {
        context.state = state;
        assert.equal(vm.runInContext("visible({remoteControlConnectionsState:state,slingshotEnabled:true})", context),
          state.available && state.accessRequired !== true);
      }
    }
    const patched = fs.readFileSync(archive);
    assert.equal(run(archive).status, 0);
    assert.equal(run("--verify", archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), patched);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("rspack renderer rejects missing, ambiguous, changed or corrupt contracts before writing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-async-drift-"));
  const archive = path.join(root, "app.asar");
  try {
    const cases = [
      ...[asyncCatalog, asyncBridge, asyncSettings].flatMap(name => {
        const { [name]: source, ...missing } = asyncSources;
        return [missing, { ...asyncSources, "webview/assets/async/999999.abcdef.js": source }];
      }),
      ...[
        [asyncCatalog, "1042620455", "9999999999"],
        [asyncBridge, "r||null==e||", "null==e||"],
        [asyncBridge, "oneToOnePairingInAppEnabled:o", "oneToOnePairingInAppEnabled:!0"],
        [asyncVisibilityCopy, "?.available??!0", "?.available??!1"],
        [asyncVisibilityCopy, "?.accessRequired!==!0", "?.accessRequired===!0"],
        [asyncSettings, "K=!p", "K=p"],
        [rspackMainPath, "Device keys require resourcesPath", "Unexpected resourcesPath"],
      ].map(([name, from, to]) => ({ ...asyncSources, [name]: asyncSources[name].replace(from, to) })),
    ];
    for (const sources of cases) {
      makeAsar(archive, sources);
      const original = fs.readFileSync(archive);
      for (const mode of [[], ["--check"], ["--verify"]]) {
        assert.notEqual(run(...mode, archive).status, 0);
        assert.deepEqual(fs.readFileSync(archive), original);
      }
    }
    makeAsar(archive, asyncSources, header => {
      header.files.webview.files.assets.files.async.files[asyncVisibilityCopy.split("/").at(-1)].integrity.hash = "0".repeat(64);
    });
    const corrupt = fs.readFileSync(archive);
    assert.match(run(archive).stderr, /integrity mismatch/);
    assert.deepEqual(fs.readFileSync(archive), corrupt);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

const catalogStatePath = "webview/assets/async/71.abcdef.js";
const catalogCopyPath = "webview/assets/async/72.abcdef.js";
const settingsSearchPath = "webview/assets/async/73.abcdef.js";
const sharedCatalogSource = 'let remote="1042620455",nav="4114442250",placeholder;' +
  'function navOne(data){return configured(data?.config,get(flag.primary,nav))}' +
  'function navTwo(data){return configured(data?.config,get(flag.secondary,nav))}' +
  'function configured(config,enabled){return config?.["features.remote_connections"]===true||enabled}' +
  'const exports={i2:remote,mC:function(){return(0,rollout.check)(remote)}};' +
  'function catalog(){return{enabledRemoteHostIdSet:new Set()}}' +
  'function unrelated(){return check("1042620455")}';
const catalogStateSource = 'function state(config){if(get(flag.primary,"4114442250"))return"enabled";' +
  'if(config.isLoading)return"loading";return config.data?.["features.remote_connections"]?"enabled":"disabled"}';
const settingsSearchSource = 'const modules={search(e,t,n){var x=n("messages");let hidden="782640499",' +
  'label="settings.remoteConnections.tabs.accessOtherDevices";n.d(t,{},{K0:hidden})}};';
const sharedSettingsSource = settingsSearchSource +
  'const component={RemoteConnectionsSettings:()=>settings()};const searchModule=load("search");' +
  asyncSources[asyncSettings].replace('(0,rollout.check)("782640499")', "(0,rollout.check)(searchModule.K0)");
const sharedCatalogFixture = {
  ...asyncSources,
  [asyncCatalog]: sharedCatalogSource,
  [catalogCopyPath]: sharedCatalogSource + visibilitySource,
  [catalogStatePath]: catalogStateSource,
  [asyncSettings]: sharedCatalogSource + sharedSettingsSource,
  [settingsSearchPath]: settingsSearchSource,
};

test("rspack patches every shared catalog copy and the settings component in the same chunk", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-shared-catalog-"));
  const archive = path.join(root, "app.asar");
  try {
    makeAsar(archive, sharedCatalogFixture);
    const original = fs.readFileSync(archive);
    const check = run("--check", archive);
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(fs.readFileSync(archive), original);
    const result = run(archive);
    assert.equal(result.status, 0, result.stderr);
    const after = readAsar(archive);
    assert.equal(after[settingsSearchPath].text, settingsSearchSource);
    assert.ok(after[catalogCopyPath].text.endsWith(visibilitySource));
    assert.equal(fs.statSync(archive).size, original.length);
    for (const name of [asyncCatalog, catalogCopyPath, asyncSettings]) {
      const context = vm.createContext({ flag: {}, rollout: { check: () => false }, get: () => false,
        check: () => false, load: () => ({ K0: "782640499" }), v: [] });
      vm.runInContext(after[name].text, context);
      assert.equal(vm.runInContext("navOne({}) && navTwo({}) && exports.mC()", context), true);
      assert.equal(vm.runInContext("exports.i2", context), "1042620455");
      assert.equal(vm.runInContext("unrelated()", context), false);
      if (name === asyncSettings) {
        context.rollout.check = () => true;
        assert.equal(vm.runInContext("settings()", context), true);
        assert.equal(vm.runInContext("tabs().showControlThisMacTab", context), false);
      }
    }
    const context = vm.createContext({ flag: {}, get: () => false });
    assert.equal(vm.runInContext(after[catalogStatePath].text + "state({})", context), "enabled");
    const patched = fs.readFileSync(archive);
    assert.equal(run("--verify", archive).status, 0);
    assert.equal(run(archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), patched);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("rspack rejects drift in a shared catalog copy or settings import before writing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-shared-drift-"));
  const archive = path.join(root, "app.asar");
  try {
    for (const [name, from, to] of [
      [catalogCopyPath, "get(flag.secondary,nav)", "get(flag.secondary,other)"],
      [catalogCopyPath, "(0,rollout.check)(remote)", "(0,rollout.check)(other)"],
      [catalogCopyPath, "?.accessRequired!==!0", "?.accessRequired===!0"],
      [catalogStatePath, "config.isLoading", "config.loading"],
      [asyncSettings, "searchModule.K0", "searchModule.Other"],
    ]) {
      const changed = sharedCatalogFixture[name].replace(from, to);
      makeAsar(archive, { ...sharedCatalogFixture, [name]: changed });
      const original = fs.readFileSync(archive);
      assert.notEqual(run(archive).status, 0);
      assert.deepEqual(fs.readFileSync(archive), original);
    }
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

const retryEffect = 'n=()=>{let e,t=B.appServices.remoteConnections;if(r||null==t)return;' +
  'let c=new AbortController,d=[10,20],i=()=>{window.clearTimeout(e),window.removeEventListener("focus",i),' +
  't.setRemoteControlEnabled({enabled:l,oneToOnePairingInAppEnabled:o}).catch(e=>{' +
  'window.addEventListener("focus",i,{once:!0,signal:c.signal});log("[remote-connections/gate-bridge] sync_failed",e)})};' +
  'return i(),()=>{window.clearTimeout(e),c.abort()}}';
const retryBridge = asyncSources[asyncBridge].replace(/n=\(\)=>\{.*?(?=,a=\[r,o,l\])/, retryEffect);
const catalogFactory = '(e,t,n){var dep=n("dep");' +
  sharedCatalogSource.slice(0, sharedCatalogSource.indexOf("function catalog")) +
  'n.d(t,{},{settingsHook:function(){return(0,rollout.check)(flag)},K0:"782640499",' +
  'catalog:function(){return{enabledRemoteHostIdSet:new Set()}}})}';
const externalSettings = 'const component={RemoteConnectionsSettings:()=>settings()};' +
  'const search=load("catalog"),other=load("other"),unrelated=(0,rollout.check)(other.K0);' +
  'const settingsCatalog=load("catalog");' +
  asyncSources[asyncSettings].replace('(0,rollout.check)("782640499")', "(0,rollout.check)(settingsCatalog.K0)");
const catalogExportFixture = {
  ...asyncSources,
  [asyncBridge]: retryBridge,
  [asyncCatalog]: 'const modules={catalog' + catalogFactory + '};',
  [catalogCopyPath]: 'const modules={catalog:(function' + catalogFactory + ')};' + visibilitySource,
  [catalogStatePath]: catalogStateSource,
  [asyncSettings]: externalSettings,
};

test("rspack patches the retry bridge and resolves the settings gate from the shared catalog", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-catalog-export-"));
  const archive = path.join(root, "app.asar");
  try {
    makeAsar(archive, catalogExportFixture);
    const result = run(archive);
    assert.equal(result.status, 0, result.stderr);
    const after = readAsar(archive);
    const gateCall = 's("1042620455")';
    const patchedBridge = retryBridge.replace(gateCall, "!0/*fp-rc*/".padEnd(gateCall.length));
    assert.equal(after[asyncBridge].text, patchedBridge);
    assert.equal(after[asyncSettings].text, externalSettings.replace("K=!p", "K=!0").replace("Re=G&&!0", "Re=G&&!1"));
    for (const name of [asyncCatalog, catalogCopyPath]) {
      assert.match(after[name].text, /K0:"782640499"/);
    }
    const patched = fs.readFileSync(archive);
    assert.equal(run("--verify", archive).status, 0);
    assert.equal(run(archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), patched);

    for (const [name, from, to] of [
      [asyncBridge, "r||null==t", "null==t"],
      [asyncBridge, "t.setRemoteControlEnabled", "e.setRemoteControlEnabled"],
      [asyncBridge, "oneToOnePairingInAppEnabled:o", "oneToOnePairingInAppEnabled:!0"],
      [catalogCopyPath, 'K0:"782640499"', 'K1:"782640499"'],
      [asyncSettings, 'settingsCatalog=load("catalog")', 'settingsCatalog=load("other")'],
    ]) {
      const source = catalogExportFixture[name].replace(from, to);
      assert.notEqual(source, catalogExportFixture[name]);
      makeAsar(archive, { ...catalogExportFixture, [name]: source });
      const original = fs.readFileSync(archive);
      assert.notEqual(run(archive).status, 0);
      assert.deepEqual(fs.readFileSync(archive), original);
    }
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

const atomCatalogSource = 'const modules={catalog:(function(e,t,n){var dep=n("dep");' +
  'let remote="1042620455",state=(0,store.atom)(scope,({get:g})=>{' +
  'let host=g(config.host),{data:data,isPending:pending}=g(config.query,host),nav=g(flags.nav,"4114442250");' +
  'return!function(c,enabled){if(!0===c?.["features.remote_connections"])return!0;return enabled}' +
  '(data?.config,nav)?pending?"loading":"disabled":"enabled"}),ready=(0,store.atom)(scope,({get:g})=>"enabled"===g(state));' +
  'n.d(t,{},{settings:function(){return(0,store.read)(ready)},hidden:"782640499",ready:ready,' +
  'state:state,rollout:remote,hook:function(){return(0,gate.check)(remote)},hosts:function(){return{enabledRemoteHostIdSet:new Set()}}})})};';
const catalogTabsSource = 'const component={RemoteConnectionsSettings:()=>tabs()};const catalog=load("catalog");' +
  'function unrelated(get){return get(flags.page,catalog.rollout)}' +
  'function tabs(page,get){let enabled="enabled"===get(catalog.state),' +
  'allowed=enabled&&visible({remoteControlConnectionsState:get(backend.state),slingshotEnabled:get(flags.page,catalog.rollout)}),' +
  'flag="page"===page?flags.page:flags.search,list=[];return allowed&&list.push("control-this-mac"),' +
  '(allowed||0)&&!get(flag,catalog.hidden)&&list.push("access-other-devices"),enabled&&list.push("ssh"),list}';
const atomCatalogFixture = {
  ...asyncSources,
  [asyncCatalog]: atomCatalogSource,
  [asyncBridge]: retryBridge,
  [asyncSettings]: catalogTabsSource,
};

test("rspack atom catalog patches the outbound tab while preserving availability, access and SSH", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-atom-catalog-"));
  const archive = path.join(root, "app.asar");
  try {
    makeAsar(archive, atomCatalogFixture);
    const original = fs.readFileSync(archive);
    const check = run("--check", archive);
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(fs.readFileSync(archive), original);

    const result = run(archive);
    assert.equal(result.status, 0, result.stderr);
    const after = readAsar(archive);
    const padded = (before, marker) => marker.padEnd(before.length);
    const nav = 'g(flags.nav,"4114442250")';
    const hook = "(0,gate.check)(remote)";
    assert.equal(after[asyncCatalog].text, atomCatalogSource
      .replace(nav, padded(nav, "!0/*fp-nav*/"))
      .replace(hook, padded(hook, "!0/*fp-rc*/")));

    const context = vm.createContext({
      backend: { state: "backend" },
      flags: { page: "page", search: "search" },
      load: () => ({ state: "state", rollout: "rollout", hidden: "hidden" }),
      get: (name, flag) => ({ state: context.catalogState, backend: context.backendState }[name] ?? flag === "hidden"),
    });
    vm.runInContext(after[asyncSettings].text + "\n" + visibilitySource, context);
    context.catalogState = "enabled";
    for (const [backendState, expected] of [
      [{ available: true }, ["access-other-devices", "ssh"]],
      [{ available: false }, ["ssh"]],
      [{ available: true, accessRequired: true }, ["ssh"]],
    ]) {
      context.backendState = backendState;
      assert.deepEqual(Array.from(vm.runInContext('tabs("page",get)', context)), expected);
    }
    context.catalogState = "loading";
    assert.deepEqual(Array.from(vm.runInContext('tabs("page",get)', context)), []);
    assert.equal(vm.runInContext("unrelated(get)", context), false);

    const patched = fs.readFileSync(archive);
    assert.equal(patched.length, original.length);
    assert.equal(run("--verify", archive).status, 0);
    assert.equal(run(archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), patched);

    for (const [name, before, changed] of [
      [asyncCatalog, "isPending:pending", "isLoading:pending"],
      [asyncCatalog, "rollout:remote", "rollout:changed"],
      [asyncSettings, "catalog.hidden", "catalog.other"],
      [asyncSettings, "allowed||0", "enabled||0"],
    ]) {
      const source = atomCatalogFixture[name].replace(before, changed);
      assert.notEqual(source, atomCatalogFixture[name]);
      makeAsar(archive, { ...atomCatalogFixture, [name]: source });
      const invalid = fs.readFileSync(archive);
      assert.notEqual(run(archive).status, 0);
      assert.deepEqual(fs.readFileSync(archive), invalid);
    }
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("rspack resolves reordered atom exports and patches short member calls", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-short-calls-"));
  const archive = path.join(root, "app.asar");
  const catalog = 'const modules={catalog:(function(e,t,n){var dep=n("dep");' +
    'let r="1042620455",s=dep.atom(scope,({get:g})=>{' +
    'let host=g(config.host),{data:data,isPending:pending}=g(config.query,host),nav=g(flags.nav,"4114442250");' +
    'return!function(c,enabled){if(!0===c?.["features.remote_connections"])return!0;return enabled}' +
    '(data?.config,nav)?pending?"loading":"disabled":"enabled"}),ready=dep.atom(scope,({get:g})=>"enabled"===g(s));' +
    'n.d(t,{},{settings:function(){return dep.read(ready)},K:"782640499",hook:function(){return m.Z(r)},' +
    'b:ready,g:s,i:r,hosts:function(){return{enabledRemoteHostIdSet:new Set()}}})})};';
  const settings = 'const component={RemoteConnectionsSettings:()=>tabs()};const u=load("catalog");' +
    'function unrelated(g){return g(f.p,u.i)}' +
    'function tabs(page,g){let en="enabled"===g(u.g),ok=en&&m.Z({remoteControlConnectionsState:g(b.s),' +
    'slingshotEnabled:g(f.p,u.i)}),o="page"===page?f.p:f.s,a=[];return ok&&a.push("control-this-mac"),' +
    '(ok||0)&&!g(o,u.K)&&a.push("access-other-devices"),en&&a.push("ssh"),a}';
  const sources = { ...atomCatalogFixture, [asyncCatalog]: catalog, [asyncSettings]: settings };
  try {
    makeAsar(archive, sources);
    const original = fs.readFileSync(archive);
    const result = run(archive);
    assert.equal(result.status, 0, result.stderr);
    const after = readAsar(archive);
    const nav = 'g(flags.nav,"4114442250")';
    const tabsRollout = "g(f.p,u.i)";
    const localTab = 'ok&&a.push("control-this-mac")';
    assert.equal(after[asyncCatalog].text, catalog
      .replace(nav, "!0/*fp-nav*/".padEnd(nav.length))
      .replace("return m.Z(r)", "return!0/*r*/"));
    assert.equal(after[asyncSettings].text, settings
      .replace(`slingshotEnabled:${tabsRollout}`, `slingshotEnabled:${"!0/*r*/".padEnd(tabsRollout.length)}`)
      .replace(localTab, "!1/*fp-local*/".padEnd(localTab.length))
      .replace("!g(o,u.K)", "!0/*tab*/"));
    assert.equal(after[asyncVisibility].text, sources[asyncVisibility]);
    const patched = fs.readFileSync(archive);
    assert.equal(patched.length, original.length);
    assert.equal(run("--verify", archive).status, 0);
    assert.equal(run(archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), patched);

    makeAsar(archive, { ...sources, [asyncCatalog]: catalog.replace("return m.Z(r)", "return m.Z(s)") });
    const drifted = fs.readFileSync(archive);
    assert.match(run(archive).stderr, /remote catalog atom rollout hook/);
    assert.deepEqual(fs.readFileSync(archive), drifted);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("rspack patches both tab modules with the nested-config catalog", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-copied-tabs-"));
  const archive = path.join(root, "app.asar");
  const tabsCopy = "webview/assets/async/73.abcdef.js";
  const nestedConfig = 'let features=c?.features;return null==features||"object"!=typeof features||' +
    'Array.isArray(features)?enabled:Object.getOwnPropertyDescriptor(features,"remote_connections")?.value===!0||enabled';
  const catalog = atomCatalogSource
    .replace('var dep=n("dep");', 'var dep=n("dep");n("sideEffect");var flags=n("flags");')
    .replace("host=g(config.host),", "")
    .replace("g(config.query,host)", 'g(config.query,"local")')
    .replace("return enabled}", nestedConfig + "}");
  const tabsFactory = 'tabsModule(e,t,n){var catalog=n("catalog"),backend=n("backend"),flags=n("flags");' +
    catalogTabsSource.slice(catalogTabsSource.indexOf("function unrelated"))
      .replace('enabled&&list.push("ssh"),list}', 'enabled&&(flags.ssh&&list.push("ssh"),flags.wsl&&list.push("wsl")),list}') +
    'n.d(t,{},{tabs,unrelated})}';
  const copies = [asyncSettings, tabsCopy];
  const settings = `const factories={${tabsFactory}};const component={RemoteConnectionsSettings:()=>factories.tabsModule};`;
  const copy = `const factories={${tabsFactory.replaceAll("list", "items")}};` + visibilitySource;
  const sources = {
    ...atomCatalogFixture,
    [asyncCatalog]: catalog + visibilitySource,
    [asyncSettings]: settings,
    [tabsCopy]: copy,
  };
  try {
    makeAsar(archive, sources);
    const original = fs.readFileSync(archive);
    const before = readAsar(archive);
    const check = run("--check", archive);
    assert.equal(check.status, 0, check.stderr);
    assert.notEqual(run("--verify", archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), original);

    const result = run(archive);
    assert.equal(result.status, 0, result.stderr);
    const after = readAsar(archive);
    assert.ok(after[asyncCatalog].text.includes(nestedConfig));
    assert.match(after[asyncCatalog].text, /!0\/\*fp-nav\*\//);
    assert.ok(after[asyncCatalog].text.endsWith(visibilitySource));
    assert.ok(after[tabsCopy].text.endsWith(visibilitySource));
    for (const [name, entry] of Object.entries(before)) {
      assert.equal(after[name].offset, entry.offset);
      assert.equal(after[name].size, entry.size);
    }

    for (const name of copies) {
      const modules = {
        catalog: { state: "state", rollout: "rollout", hidden: "hidden" },
        backend: { state: "backend" },
        flags: { page: "page", search: "search", ssh: true, wsl: true },
      };
      const load = id => modules[id];
      load.d = (target, _, exports) => Object.assign(target, exports);
      const context = vm.createContext({ load, exports: {} });
      vm.runInContext(after[name].text + (name === tabsCopy ? "" : visibilitySource) +
        '\nfactories.tabsModule({},exports,load);', context);
      for (const [state, expected] of [
        [{ available: true }, ["access-other-devices", "ssh", "wsl"]],
        [{ available: false }, ["ssh", "wsl"]],
        [{ available: true, accessRequired: true }, ["ssh", "wsl"]],
      ]) {
        const get = (name, flag) => ({ state: "enabled", backend: state }[name] ?? flag === "hidden");
        for (const surface of ["page", "search"]) {
          assert.deepEqual(Array.from(context.exports.tabs(surface, get)), expected);
        }
        assert.equal(context.exports.unrelated(get), false);
      }
      assert.deepEqual(Array.from(context.exports.tabs("page", () => "loading")), []);
    }

    const patched = fs.readFileSync(archive);
    assert.equal(patched.length, original.length);
    assert.equal(run("--verify", archive).status, 0);
    assert.equal(run(archive).status, 0);
    assert.deepEqual(fs.readFileSync(archive), patched);

    for (const [name, text, error] of [
      [tabsCopy, copy.replace('push("access-other-devices")', 'push("unknown")'), /remote catalog tab contract/],
      [tabsCopy, copy + `const duplicate={${tabsFactory}};`, /one remote catalog tab module per bundle/],
      [asyncCatalog, sources[asyncCatalog].replace("Array.isArray(features)", "Array.isArray(c)"), /remote catalog atom navigation gate/],
      [asyncCatalog, sources[asyncCatalog].replace("?.available", "?.unknown"), /remote-control visibility contract changed/],
    ]) {
      makeAsar(archive, { ...sources, [name]: text });
      const broken = fs.readFileSync(archive);
      const rejected = run(archive);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr, error);
      assert.deepEqual(fs.readFileSync(archive), broken);
    }
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("rspack validates and patches main and renderer in separate archives", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-split-asar-"));
  const app = path.join(root, "app.asar");
  const webview = path.join(root, "webview.asar");
  const sources = Object.entries(sharedCatalogFixture);
  const main = Object.fromEntries(sources.filter(([name]) => !name.startsWith("webview/")));
  const renderer = Object.fromEntries(sources.filter(([name]) => name.startsWith("webview/")));
  try {
    makeAsar(app, main);
    makeAsar(webview, renderer);
    const originalApp = fs.readFileSync(app);
    const originalWebview = fs.readFileSync(webview);
    const check = run("--check", app);
    assert.equal(check.status, 0, check.stderr);
    assert.notEqual(run("--verify", app).status, 0);
    assert.deepEqual(fs.readFileSync(app), originalApp);
    assert.deepEqual(fs.readFileSync(webview), originalWebview);

    makeAsar(webview, renderer, header => {
      const entries = header.files.webview.files.assets.files.async.files;
      entries[path.basename(asyncCatalog)].integrity.hash = "0".repeat(64);
    });
    const broken = fs.readFileSync(webview);
    const rejected = run(app);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /integrity mismatch/);
    assert.deepEqual(fs.readFileSync(app), originalApp);
    assert.deepEqual(fs.readFileSync(webview), broken);
    fs.writeFileSync(webview, originalWebview);

    const result = run(app);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readAsar(app)[rspackMainPath].text, /flatpak-device-key\.cjs/);
    assert.match(readAsar(webview)[asyncCatalog].text, /!0\/\*fn\*\//);
    const patchedApp = fs.readFileSync(app);
    const patchedWebview = fs.readFileSync(webview);
    assert.equal(patchedApp.length, originalApp.length);
    assert.equal(patchedWebview.length, originalWebview.length);
    assert.equal(run("--verify", app).status, 0);
    assert.equal(run(app).status, 0);
    assert.deepEqual(fs.readFileSync(app), patchedApp);
    assert.deepEqual(fs.readFileSync(webview), patchedWebview);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});
