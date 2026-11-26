import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";

import { resolveCharacterDefaultsEntry, updateCharacterDefaultsEntry } from "../src/characterDefaults";
import type { BetterSimTrackerSettings, STContext } from "../src/types";

type PersonaSyncModule = typeof import("../src/personaSync");

// Each "device" gets its own module instance, exactly like two browser tabs.
function loadDevice(): PersonaSyncModule {
  delete require.cache[require.resolve("../src/personaSync")];
  return require("../src/personaSync") as PersonaSyncModule;
}

/* ----------------------------- fake ST server ----------------------------- */

// Mirrors SillyTavern 1.19.1 src/endpoints/assets.js validateAssetFileName + UNSAFE_EXTENSIONS subset.
function stAcceptsFileName(name: string): boolean {
  if (!/^[a-zA-Z0-9_\-.]+$/.test(name)) return false;
  if (name.startsWith(".")) return false;
  if (name.length > 255) return false;
  const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
  if ([".js", ".html", ".htm", ".php", ".exe", ".sh", ".py"].includes(ext)) return false;
  return true;
}

type FakeServer = {
  files: Map<string, string>;
  uploads: Array<{ name: string; headers: Record<string, string>; json: unknown }>;
  failUploads: number;
  failReads: number;
};

function installFakeServer(t: TestContext): FakeServer {
  const server: FakeServer = { files: new Map(), uploads: [], failUploads: 0, failReads: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.startsWith("/user/files/")) {
      if (server.failReads > 0) {
        server.failReads -= 1;
        return new Response("boom", { status: 500 });
      }
      const name = decodeURIComponent(url.slice("/user/files/".length).split("?")[0]);
      const body = server.files.get(name);
      if (body === undefined) return new Response("Not Found", { status: 404 });
      return new Response(body, { status: 200 });
    }
    if (method === "POST" && url === "/api/files/upload") {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["X-CSRF-Token"] !== "csrf-ok") return new Response("Forbidden", { status: 403 });
      if (server.failUploads > 0) {
        server.failUploads -= 1;
        return new Response("boom", { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as { name?: string; data?: string };
      if (!payload.name || !payload.data) return new Response("bad", { status: 400 });
      if (!stAcceptsFileName(payload.name)) return new Response("Illegal character in filename", { status: 400 });
      const text = Buffer.from(payload.data, "base64").toString("utf8");
      server.files.set(payload.name, text);
      server.uploads.push({ name: payload.name, headers, json: JSON.parse(text) });
      return new Response(JSON.stringify({ path: `/user/files/${payload.name}` }), { status: 200 });
    }
    return new Response("unexpected", { status: 599 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return server;
}

/* ------------------------------ fake devices ------------------------------ */

const AVATAR = "1716582335183-Ambrose.png";

type Device = {
  sync: PersonaSyncModule;
  settings: BetterSimTrackerSettings;
  applied: number;
  context: STContext;
};

function baseSettings(entry?: Record<string, unknown>): BetterSimTrackerSettings {
  const settings = { characterDefaults: {}, customStats: [] } as unknown as BetterSimTrackerSettings;
  if (!entry) return settings;
  return updateCharacterDefaultsEntry(settings, { name: `persona:${AVATAR}`, avatar: `persona:${AVATAR}` }, () => entry);
}

async function makeDevice(t: TestContext, initialEntry?: Record<string, unknown>, liveAvatar = AVATAR): Promise<Device> {
  const sync = loadDevice();
  const context: STContext = {
    chat: [],
    name1: "Ambrose",
    getRequestHeaders: () => ({ "Content-Type": "application/json", "X-CSRF-Token": "csrf-ok" }),
  };
  const device: Device = { sync, settings: baseSettings(initialEntry), applied: 0, context };
  sync.__personaSyncTestables.setPersonaModuleLoader(async () => ({ user_avatar: liveAvatar }));
  sync.__personaSyncTestables.setHostWithoutModuleLoad({
    getContext: () => context,
    getSettings: () => device.settings,
    applySettingsSilently: next => {
      device.settings = next;
    },
    onRemoteApplied: () => {
      device.applied += 1;
    },
  });
  t.after(() => sync.__personaSyncTestables.reset());
  await sync.loadPersonaModule();
  return device;
}

function entryOf(device: Device): Record<string, unknown> {
  return resolveCharacterDefaultsEntry(device.settings, { name: `persona:${AVATAR}`, avatar: `persona:${AVATAR}` });
}

// What the persona panel does on every change: update settings, then record before/after.
function edit(device: Device, updater: (current: Record<string, unknown>) => Record<string, unknown>): void {
  const identity = { name: `persona:${AVATAR}`, avatar: `persona:${AVATAR}` };
  const before = resolveCharacterDefaultsEntry(device.settings, identity);
  const next = updateCharacterDefaultsEntry(device.settings, identity, current => updater({ ...current }));
  device.settings = next;
  device.sync.recordPersonaDefaultsEdit(AVATAR, before, resolveCharacterDefaultsEntry(next, identity));
}

function storedDoc(server: FakeServer, sync: PersonaSyncModule): Record<string, unknown> {
  const raw = server.files.get(sync.personaSyncFileName(AVATAR));
  assert.ok(raw, "expected a persona sync file on the server");
  return JSON.parse(raw) as Record<string, unknown>;
}

/* --------------------------------- tests --------------------------------- */

test("persona sync file names pass SillyTavern's upload filename validation and stay unique", () => {
  const sync = loadDevice();
  const ids = [
    AVATAR,
    "user-default.png",
    "Ambrose.png",
    "Ambrose.jpg",
    "Ämbröse ✨ (alt).webp",
    "../../secrets.json",
    ".hidden.png",
    "x".repeat(400) + ".png",
    "中文角色.png",
  ];
  const names = ids.map(id => sync.personaSyncFileName(id));
  for (const name of names) {
    assert.ok(stAcceptsFileName(name), `rejected by ST: ${name}`);
    assert.ok(name.startsWith("bettersimtracker-persona-"));
    assert.ok(name.endsWith(".json"));
  }
  assert.equal(new Set(names).size, names.length, "different avatar ids must never share a file");
  assert.equal(sync.personaSyncFileName(AVATAR), sync.personaSyncFileName(AVATAR), "deterministic");
  assert.ok(!sync.personaSyncFileUrl("../../secrets.json").includes(".."), "no path traversal in URL");
});

test("active persona comes from SillyTavern's live user_avatar binding, not the persona list DOM", async t => {
  const sync = loadDevice();
  t.after(() => sync.__personaSyncTestables.reset());
  const live: { user_avatar: string } = { user_avatar: "persona-on-page-3.png" };
  const tried: string[] = [];
  sync.__personaSyncTestables.setPersonaModuleLoader(async specifier => {
    tried.push(specifier);
    if (specifier === "/scripts/personas.js") throw new Error("pretend this path changed");
    return live;
  });
  const context = { chat: [], name1: "Ambrose" } as STContext;

  // Before the module resolves there is no live value and no DOM in node: nothing to guess from.
  assert.equal(sync.resolveActivePersonaAvatarId(context), null);
  await sync.loadPersonaModule();
  assert.deepEqual(tried, ["/scripts/personas.js", "/script.js"], "falls back to the /script.js re-export");
  assert.equal(sync.resolveActivePersonaAvatarId(context), "persona-on-page-3.png");

  // Live binding: a persona switch is visible immediately, even if the event value is older.
  sync.notePersonaChanged("older-event-value.png");
  live.user_avatar = "switched-via-slash-command.png";
  assert.equal(sync.resolveActivePersonaAvatarId(context), "switched-via-slash-command.png");
});

test("without the live binding the resolver uses PERSONA_CHANGED, then an unambiguous persona name", async t => {
  const sync = loadDevice();
  t.after(() => sync.__personaSyncTestables.reset());
  sync.__personaSyncTestables.setPersonaModuleLoader(async () => {
    throw new Error("module unavailable");
  });
  await sync.loadPersonaModule();

  const unique = {
    chat: [],
    name1: "Ambrose",
    powerUserSettings: { personas: { "a.png": "Ambrose", "b.png": "Someone Else" } },
  } as unknown as STContext;
  assert.equal(sync.resolveActivePersonaAvatarId(unique), "a.png");

  const ambiguous = {
    chat: [],
    name1: "Ambrose",
    powerUserSettings: { personas: { "a.png": "Ambrose", "c.png": "Ambrose" } },
  } as unknown as STContext;
  assert.equal(sync.resolveActivePersonaAvatarId(ambiguous), null, "never guess between same-named personas");

  sync.notePersonaChanged("c.png");
  assert.equal(sync.resolveActivePersonaAvatarId(ambiguous), "c.png");
});

test("patches merge per mood / per stat but keep framing atomic", () => {
  const sync = loadDevice();
  const base = {
    moodSource: "st_expressions",
    moodImages: { Happy: "/characters/f/happy.png?t=1" },
    stExpressionImageOptions: { zoom: 1.2, positionX: 50, positionY: 20 },
  };
  const deviceA = {
    ...base,
    moodImages: { Happy: "/characters/f/happy.png?t=1", Sad: "/characters/f/sad.png?t=2" },
  };
  const deviceB = {
    ...base,
    stExpressionImageOptions: { zoom: 1.6, positionX: 50, positionY: 35 },
  };
  const remoteAfterA = sync.applyPersonaPatch(base, sync.diffPersonaEntries(base, deviceA));
  const remoteAfterB = sync.applyPersonaPatch(remoteAfterA, sync.diffPersonaEntries(base, deviceB));
  assert.deepEqual(remoteAfterB, {
    moodSource: "st_expressions",
    moodImages: { Happy: "/characters/f/happy.png?t=1", Sad: "/characters/f/sad.png?t=2" },
    stExpressionImageOptions: { zoom: 1.6, positionX: 50, positionY: 35 },
  });

  const framingOps = sync.diffPersonaEntries(base, deviceB);
  assert.deepEqual(framingOps.map(op => [op.key, op.sub]), [["stExpressionImageOptions", null]], "framing is one value");

  // "Clear all mood images" on a device that only knew about Happy keeps Sad added elsewhere.
  const cleared = { moodSource: "st_expressions", stExpressionImageOptions: base.stExpressionImageOptions };
  const afterClear = sync.applyPersonaPatch(remoteAfterA, sync.diffPersonaEntries(base, cleared));
  assert.deepEqual(afterClear.moodImages, { Sad: "/characters/f/sad.png?t=2" });

  // Removing the last key of a container drops the container.
  const noImages = sync.applyPersonaPatch({ moodImages: { Happy: "x" } }, [{ key: "moodImages", sub: "Happy", remove: true }]);
  assert.deepEqual(noImages, {});
});

test("an edit on one device is written to the server and pulled by a stale device", async t => {
  const server = installFakeServer(t);
  const start = { moodSource: "st_expressions", stExpressionImageOptions: { zoom: 1.2, positionX: 50, positionY: 20 } };
  const desktop = await makeDevice(t, start);
  const phone = await makeDevice(t, start);

  edit(phone, current => ({ ...current, stExpressionImageOptions: { zoom: 1.75, positionX: 44, positionY: 12 } }));
  await phone.sync.flushPersonaDefaults(AVATAR);

  const doc = storedDoc(server, phone.sync);
  assert.equal(doc.format, "bettersimtracker.persona-defaults");
  assert.equal(doc.avatarId, AVATAR);
  assert.deepEqual((doc.entry as Record<string, unknown>).stExpressionImageOptions, { zoom: 1.75, positionX: 44, positionY: 12 });
  assert.equal(server.uploads[0].headers["X-CSRF-Token"], "csrf-ok");

  // The desktop still has the old framing in memory (what used to get saved back over the phone's edit).
  assert.deepEqual(entryOf(desktop).stExpressionImageOptions, { zoom: 1.2, positionX: 50, positionY: 20 });
  const changed = await desktop.sync.hydrateActivePersona("visible", { force: true });
  assert.equal(changed, true);
  assert.equal(desktop.applied, 1);
  assert.deepEqual(entryOf(desktop).stExpressionImageOptions, { zoom: 1.75, positionX: 44, positionY: 12 });
  assert.equal(entryOf(desktop).moodSource, "st_expressions");

  // Nothing new on the server: hydrating again is a no-op.
  assert.equal(await desktop.sync.hydrateActivePersona("focus", { force: true }), false);
  assert.equal(desktop.applied, 1);
});

test("concurrent edits to different fields on two devices both survive", async t => {
  const server = installFakeServer(t);
  const desktop = await makeDevice(t, { moodSource: "bst_images" });
  const phone = await makeDevice(t, { moodSource: "bst_images" });

  edit(desktop, current => ({ ...current, moodImages: { Happy: "/characters/p/bst_mood_happy.png?t=10" } }));
  await desktop.sync.flushPersonaDefaults(AVATAR);

  // The phone never saw the desktop's upload and edits something else.
  edit(phone, current => ({ ...current, moodImages: { Sad: "/characters/p/bst_mood_sad.png?t=11" }, mood: "Content" }));
  await phone.sync.flushPersonaDefaults(AVATAR);

  const remoteEntry = storedDoc(server, phone.sync).entry as Record<string, unknown>;
  assert.deepEqual(remoteEntry.moodImages, {
    Happy: "/characters/p/bst_mood_happy.png?t=10",
    Sad: "/characters/p/bst_mood_sad.png?t=11",
  });
  assert.equal(remoteEntry.mood, "Content");
  // The phone adopted the desktop's Happy image right after its own write.
  assert.deepEqual(entryOf(phone).moodImages, remoteEntry.moodImages);

  await desktop.sync.hydrateActivePersona("chat_changed", { force: true });
  assert.deepEqual(entryOf(desktop).moodImages, remoteEntry.moodImages);
  assert.equal(entryOf(desktop).mood, "Content");
});

test("a pull never overwrites local edits that are still waiting to be written", async t => {
  const server = installFakeServer(t);
  const desktop = await makeDevice(t, { moodSource: "st_expressions" });
  const phone = await makeDevice(t, { moodSource: "st_expressions" });

  edit(desktop, current => ({ ...current, mood: "Happy" }));
  await desktop.sync.flushPersonaDefaults(AVATAR);

  edit(phone, current => ({ ...current, stExpressionImageOptions: { zoom: 2, positionX: 10, positionY: 90 } }));
  assert.equal(phone.sync.__personaSyncTestables.getSlotState(AVATAR).hasPending, true);
  assert.equal(await phone.sync.hydrateActivePersona("poll", { force: true }), false, "skipped while pending");
  assert.deepEqual(entryOf(phone).stExpressionImageOptions, { zoom: 2, positionX: 10, positionY: 90 });

  await phone.sync.flushPersonaDefaults(AVATAR);
  const remoteEntry = storedDoc(server, phone.sync).entry as Record<string, unknown>;
  assert.equal(remoteEntry.mood, "Happy");
  assert.deepEqual(remoteEntry.stExpressionImageOptions, { zoom: 2, positionX: 10, positionY: 90 });
  assert.equal(entryOf(phone).mood, "Happy");
});

test("first run publishes existing local persona data so other devices can adopt it", async t => {
  const server = installFakeServer(t);
  const legacy = { moodSource: "st_expressions", stExpressionImageOptions: { zoom: 1.4, positionX: 61, positionY: 9 } };
  const desktop = await makeDevice(t, legacy);
  const phone = await makeDevice(t);

  assert.equal(await desktop.sync.hydrateActivePersona("init", { force: true }), false);
  await new Promise(resolve => setTimeout(resolve, 5));
  await desktop.sync.flushPersonaDefaults(AVATAR);
  assert.deepEqual((storedDoc(server, desktop.sync).entry as Record<string, unknown>).stExpressionImageOptions, legacy.stExpressionImageOptions);

  assert.equal(await phone.sync.hydrateActivePersona("init", { force: true }), true);
  assert.deepEqual(entryOf(phone), legacy);
});

test("clearing persona data on one device clears it on the others (no resurrection)", async t => {
  const server = installFakeServer(t);
  const start = { moodSource: "bst_images", moodImages: { Happy: "/h.png" }, mood: "Happy" };
  const desktop = await makeDevice(t, start);
  const phone = await makeDevice(t, start);
  await desktop.sync.hydrateActivePersona("init", { force: true });
  await desktop.sync.flushPersonaDefaults(AVATAR);
  assert.ok(server.files.size === 1);

  edit(phone, () => ({}));
  await phone.sync.flushPersonaDefaults(AVATAR);
  assert.deepEqual(storedDoc(server, phone.sync).entry, {});

  assert.equal(await desktop.sync.hydrateActivePersona("visible", { force: true }), true);
  assert.deepEqual(entryOf(desktop), {});
  // A later pull on the desktop must not re-publish its old copy.
  await desktop.sync.hydrateActivePersona("visible", { force: true });
  assert.deepEqual(storedDoc(server, desktop.sync).entry, {});
});

test("an in-tab revert (e.g. settings modal saving an old snapshot) is corrected on the next pull", async t => {
  installFakeServer(t);
  const desktop = await makeDevice(t, { mood: "Sad" });
  edit(desktop, current => ({ ...current, mood: "Hopeful" }));
  await desktop.sync.flushPersonaDefaults(AVATAR);

  desktop.settings = baseSettings({ mood: "Sad" });
  assert.equal(await desktop.sync.hydrateActivePersona("focus", { force: true }), true);
  assert.equal(entryOf(desktop).mood, "Hopeful");
});

test("failed writes stay queued and are retried without losing newer edits", async t => {
  const server = installFakeServer(t);
  const phone = await makeDevice(t, { mood: "Sad" });
  server.failUploads = 1;

  edit(phone, current => ({ ...current, mood: "Happy" }));
  await phone.sync.flushPersonaDefaults(AVATAR);
  assert.equal(server.files.size, 0);
  assert.equal(phone.sync.__personaSyncTestables.getSlotState(AVATAR).hasPending, true);

  edit(phone, current => ({ ...current, lastThought: "It finally saved." }));
  await phone.sync.flushPersonaDefaults(AVATAR);
  const remoteEntry = storedDoc(server, phone.sync).entry as Record<string, unknown>;
  assert.equal(remoteEntry.mood, "Happy");
  assert.equal(remoteEntry.lastThought, "It finally saved.");
  assert.equal(phone.sync.__personaSyncTestables.getSlotState(AVATAR).hasPending, false);
});

test("unreadable server copies are never overwritten blindly", async t => {
  const server = installFakeServer(t);
  const phone = await makeDevice(t, { mood: "Sad" });
  server.failReads = 1;
  edit(phone, current => ({ ...current, mood: "Angry" }));
  await phone.sync.flushPersonaDefaults(AVATAR);
  assert.equal(server.uploads.length, 0, "no write when the current server copy could not be read");
  assert.equal(phone.sync.__personaSyncTestables.getSlotState(AVATAR).hasPending, true);
  await phone.sync.flushPersonaDefaults(AVATAR);
  assert.equal((storedDoc(server, phone.sync).entry as Record<string, unknown>).mood, "Angry");
});

test("non-ASCII text survives the base64 upload round trip", async t => {
  const server = installFakeServer(t);
  const phone = await makeDevice(t, {});
  edit(phone, current => ({ ...current, lastThought: "Ça va? 你好 — 🌹 still here" }));
  await phone.sync.flushPersonaDefaults(AVATAR);
  assert.equal((storedDoc(server, phone.sync).entry as Record<string, unknown>).lastThought, "Ça va? 你好 — 🌹 still here");
});

test("server copies for a different avatar, a newer format, or garbage are never applied or overwritten", async t => {
  const server = installFakeServer(t);
  const phone = await makeDevice(t, { mood: "Sad" });
  const fileName = phone.sync.personaSyncFileName(AVATAR);

  assert.equal(phone.sync.normalizePersonaSyncDoc({ format: "something-else", version: 1, avatarId: "a", rev: "r", entry: {} }), null);
  assert.equal(phone.sync.normalizePersonaSyncDoc({ format: "bettersimtracker.persona-defaults", version: 1, avatarId: "", rev: "r" }), null);
  assert.deepEqual(
    phone.sync.normalizePersonaSyncDoc({ format: "bettersimtracker.persona-defaults", version: 1, avatarId: "a", rev: "r", entry: "bad" })?.entry,
    {},
  );

  const variants = [
    JSON.stringify({ format: "bettersimtracker.persona-defaults", version: 2, avatarId: AVATAR, rev: "future", entry: { mood: "Happy" } }),
    JSON.stringify({ format: "bettersimtracker.persona-defaults", version: 1, avatarId: "someone-else.png", rev: "x", entry: { mood: "Happy" } }),
    "{ not json",
  ];
  for (const body of variants) {
    server.files.set(fileName, body);
    server.uploads.length = 0;
    assert.equal(await phone.sync.hydrateActivePersona("visible", { force: true }), false);
    assert.equal(entryOf(phone).mood, "Sad");
    edit(phone, current => ({ ...current, mood: "Angry" }));
    await phone.sync.flushPersonaDefaults(AVATAR);
    assert.equal(server.uploads.length, 0, "must not overwrite a copy it cannot understand");
    assert.equal(server.files.get(fileName), body);
    // undo the local edit for the next variant
    phone.sync.__personaSyncTestables.reset();
    phone.settings = baseSettings({ mood: "Sad" });
    phone.sync.__personaSyncTestables.setPersonaModuleLoader(async () => ({ user_avatar: AVATAR }));
    phone.sync.__personaSyncTestables.setHostWithoutModuleLoad({
      getContext: () => phone.context,
      getSettings: () => phone.settings,
      applySettingsSilently: next => {
        phone.settings = next;
      },
    });
    await phone.sync.loadPersonaModule();
  }
});

test("persona Last Thought defaults now survive the settings sanitizer (they used to be dropped on save)", () => {
  const settingsModule = require("../src/settings") as typeof import("../src/settings");
  const entry = settingsModule.sanitizeCharacterDefaultsEntry({ mood: "Happy", lastThought: "  Keep this.  " }, []);
  assert.equal(entry.lastThought, "Keep this.");
  assert.equal(settingsModule.sanitizeCharacterDefaultsEntry({ lastThought: "x".repeat(5000) }, []).lastThought?.length, 1200);
  assert.equal(settingsModule.sanitizeCharacterDefaultsEntry({ lastThought: "   " }, []).lastThought, undefined);

  const full = settingsModule.sanitizeSettings({
    characterDefaults: { [`avatar:persona:${AVATAR}`]: { lastThought: "Still here after reload." } },
  } as unknown as Partial<BetterSimTrackerSettings>);
  assert.equal(full.characterDefaults[`avatar:persona:${AVATAR}`]?.lastThought, "Still here after reload.");
});

test("mirroring pulled data updates extension_settings without triggering SillyTavern's whole-settings save", () => {
  const settingsModule = require("../src/settings") as typeof import("../src/settings");
  let saves = 0;
  const context = {
    chat: [],
    extensionSettings: {} as Record<string, unknown>,
    saveSettingsDebounced: () => {
      saves += 1;
    },
  } as STContext;
  const next = settingsModule.sanitizeSettings({
    characterDefaults: { [`avatar:persona:${AVATAR}`]: { mood: "Content" } },
  } as unknown as Partial<BetterSimTrackerSettings>);
  settingsModule.mirrorSettingsWithoutServerSave(context, next);
  assert.equal(saves, 0);
  const mirrored = context.extensionSettings?.bettersimtracker as BetterSimTrackerSettings;
  assert.equal(mirrored.characterDefaults[`avatar:persona:${AVATAR}`]?.mood, "Content");
});
