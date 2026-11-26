import type { BetterSimTrackerSettings, STContext } from "./types";
import {
  type CharacterDefaultsIdentity,
  resolveCharacterDefaultsEntry,
  updateCharacterDefaultsEntry,
} from "./characterDefaults";

/*
 * Persona defaults: active-persona resolution + cross-device sync.
 *
 * Why this module exists (verified against SillyTavern 1.19.1 source):
 *
 * 1. SillyTavern.getContext() does NOT expose `user_avatar`, and there is no
 *    `window.user_avatar`. The only live source of the active persona id is the
 *    `user_avatar` export of /scripts/personas.js (re-exported by /script.js).
 *    The old resolver therefore always fell through to the DOM
 *    (`#user_avatar_block .avatar-container.selected`), which only exists when
 *    the active persona happens to be on the currently rendered page of the
 *    persona list (the list is paginated and filterable, and persona switches
 *    via /persona, persona connections, etc. do not navigate it). When the DOM
 *    lookup missed, the card read path and the editor save path used different
 *    keys, so framing / mood images "did not translate" between devices.
 *
 * 2. SillyTavern's saveSettings() POSTs the ENTIRE settings object (including
 *    every extension's settings) and the server overwrites settings.json
 *    wholesale. Every open tab/device holds its own in-memory copy that is only
 *    loaded at page load, so any save from a device with an older copy (opening
 *    a chat, switching persona, changing any setting) silently reverts persona
 *    edits made on another device. settings.json can therefore never be the
 *    source of truth for data edited on several devices.
 *
 * Fix: persona defaults are additionally stored per persona in a small JSON
 * file in the user's files folder (data/<user>/user/files). Only this module
 * writes those files, edits are written as field-level patches on top of the
 * latest server copy (read-modify-write), and every device re-reads the file
 * for the active persona on focus / tab visible / chat change / persona change
 * / persona panel open / a slow poll, then mirrors it into the in-memory
 * settings that the tracker cards read. settings.json keeps a cached copy.
 */

export type PersonaDefaultsEntry = Record<string, unknown>;

export type PersonaSyncHost = {
  getContext: () => STContext | null;
  getSettings: () => BetterSimTrackerSettings | null;
  /** Replace the in-memory settings and mirror them into extension_settings without asking ST to save the whole settings blob. */
  applySettingsSilently: (next: BetterSimTrackerSettings) => void;
  /** Called after a change from another device was applied locally. */
  onRemoteApplied?: (avatarId: string) => void;
  /** Called when SillyTavern reports a persona switch. */
  onPersonaChanged?: (avatarId: string) => void;
  /** Normalizes an entry exactly like settings storage does. */
  sanitizeEntry?: (entry: PersonaDefaultsEntry, settings: BetterSimTrackerSettings) => PersonaDefaultsEntry;
  log?: (event: string, details?: Record<string, unknown>) => void;
  notify?: (message: string, type: "info" | "success" | "warning" | "error") => void;
};

export type PersonaSyncDoc = {
  format: string;
  version: number;
  avatarId: string;
  rev: string;
  updatedAt: number;
  entry: PersonaDefaultsEntry;
};

export type PersonaPatchOp = {
  key: string;
  sub: string | null;
  remove: boolean;
  value?: unknown;
};

type RemoteResult =
  | { status: "ok"; doc: PersonaSyncDoc }
  | { status: "missing" }
  | { status: "error"; reason: string };

type PendingEdit = {
  base: PersonaDefaultsEntry;
  latest: PersonaDefaultsEntry;
};

type PersonaSyncSlot = {
  lastSeenRev: string | null;
  pending: PendingEdit | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
  hydrating: Promise<boolean> | null;
  lastHydrateAt: number;
  editVersion: number;
  retryCount: number;
  failureNotified: boolean;
  remoteMissing: boolean;
};

type PersonaModuleNamespace = { user_avatar?: unknown };
type PersonaModuleLoader = (specifier: string) => Promise<unknown>;

export const PERSONA_SYNC_FORMAT = "bettersimtracker.persona-defaults";
export const PERSONA_SYNC_VERSION = 1;
export const PERSONA_SYNC_FILE_PREFIX = "bettersimtracker-persona-";

const PERSONA_MODULE_SPECIFIERS = ["/scripts/personas.js", "/script.js"];
const MAX_PERSONA_MODULE_LOAD_ATTEMPTS = 3;
// Framing sliders fire on every input event; coalesce them into one write.
const FLUSH_DEBOUNCE_MS = 600;
const HYDRATE_MIN_INTERVAL_MS = 2500;
const POLL_INTERVAL_MS = 45_000;
const RETRY_DELAYS_MS = [2_000, 8_000, 30_000];
// Keys whose object value only makes sense as a whole (zoom + X + Y are one framing).
const ATOMIC_OBJECT_KEYS = new Set(["stExpressionImageOptions"]);
// Mirrors validateAssetFileName() in SillyTavern's src/endpoints/assets.js.
const ST_SAFE_FILE_NAME = /^[a-zA-Z0-9_\-.]+$/;

let host: PersonaSyncHost | null = null;
const slots = new Map<string, PersonaSyncSlot>();
let triggersInstalled = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;

let personaModule: PersonaModuleNamespace | null = null;
let personaModuleLoad: Promise<PersonaModuleNamespace | null> | null = null;
let personaModuleFailures = 0;
let lastPersonaChangedAvatarId = "";

const defaultPersonaModuleLoader: PersonaModuleLoader = specifier => {
  // Hidden from webpack on purpose: these are SillyTavern's own, already-loaded
  // ES modules, so importing the same URL returns the same live module instance.
  const load = Function("specifier", "return import(specifier)") as (value: string) => Promise<unknown>;
  return load(specifier);
};
let personaModuleLoader: PersonaModuleLoader = defaultPersonaModuleLoader;

/* ------------------------------------------------------------------------- */
/* Active persona resolution                                                  */
/* ------------------------------------------------------------------------- */

export function loadPersonaModule(): Promise<PersonaModuleNamespace | null> {
  if (personaModule) return Promise.resolve(personaModule);
  if (personaModuleLoad) return personaModuleLoad;
  if (personaModuleFailures >= MAX_PERSONA_MODULE_LOAD_ATTEMPTS) return Promise.resolve(null);
  const attempt = (async (): Promise<PersonaModuleNamespace | null> => {
    for (const specifier of PERSONA_MODULE_SPECIFIERS) {
      try {
        const namespace = await personaModuleLoader(specifier) as PersonaModuleNamespace | null;
        if (namespace && typeof namespace === "object" && "user_avatar" in namespace) {
          personaModule = namespace;
          log("persona_module.loaded", { specifier });
          return namespace;
        }
      } catch {
        // try the next specifier
      }
    }
    personaModuleFailures += 1;
    log("persona_module.unavailable", { attempts: personaModuleFailures });
    return null;
  })();
  personaModuleLoad = attempt;
  void attempt.finally(() => {
    if (personaModuleLoad === attempt) personaModuleLoad = null;
  });
  return attempt;
}

export function notePersonaChanged(avatarId: unknown): void {
  const id = typeof avatarId === "string" ? avatarId.trim() : "";
  if (id) lastPersonaChangedAvatarId = id;
}

function readLiveUserAvatar(): string {
  if (!personaModule) return "";
  try {
    const value = personaModule.user_avatar;
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

function readSelectedPersonaFromDom(): string {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return "";
  const container = document.querySelector("#user_avatar_block .avatar-container.selected");
  const fromContainer = String(container?.getAttribute("data-avatar-id") ?? "").trim();
  if (fromContainer) return fromContainer;
  const avatar = document.querySelector("#user_avatar_block .avatar.selected");
  return String(avatar?.getAttribute("data-avatar-id") ?? "").trim();
}

function resolveUniquePersonaByName(context: STContext | null): string {
  const name = String(context?.name1 ?? "").trim();
  if (!name) return "";
  const power = (context as unknown as Record<string, unknown> | null)?.powerUserSettings as Record<string, unknown> | undefined;
  const personas = power?.personas;
  if (!personas || typeof personas !== "object") return "";
  const matches = Object.entries(personas as Record<string, unknown>)
    .filter(([, personaName]) => typeof personaName === "string" && personaName.trim() === name)
    .map(([avatarId]) => avatarId.trim())
    .filter(Boolean);
  return matches.length === 1 ? matches[0] : "";
}

/**
 * Active persona avatar id, in order of reliability:
 * 1. SillyTavern's live `user_avatar` binding (the value ST itself saves as settings.user_avatar)
 * 2. context/global `user_avatar` (not exposed by ST 1.19.1; kept for forward compatibility)
 * 3. the id from the last PERSONA_CHANGED event
 * 4. the selected entry in the persona list DOM (only present when it is on the rendered page)
 * 5. power_user.personas reverse lookup by the current persona name, only when unambiguous
 */
export function resolveActivePersonaAvatarId(context: STContext | null): string | null {
  const live = readLiveUserAvatar();
  if (live) return live;
  if (!personaModule) void loadPersonaModule();

  const contextRecord = context as unknown as Record<string, unknown> | null;
  const fromContext = contextRecord && typeof contextRecord.user_avatar === "string"
    ? String(contextRecord.user_avatar).trim()
    : "";
  if (fromContext) return fromContext;

  const anyGlobal = globalThis as Record<string, unknown>;
  const fromGlobal = typeof anyGlobal.user_avatar === "string" ? String(anyGlobal.user_avatar).trim() : "";
  if (fromGlobal) return fromGlobal;

  if (lastPersonaChangedAvatarId) return lastPersonaChangedAvatarId;

  const fromDom = readSelectedPersonaFromDom();
  if (fromDom) return fromDom;

  const byName = resolveUniquePersonaByName(context);
  return byName || null;
}

export function personaDefaultsIdentity(avatarId: string): CharacterDefaultsIdentity {
  const scoped = `persona:${avatarId}`;
  return { name: scoped, avatar: scoped };
}

/* ------------------------------------------------------------------------- */
/* Pure helpers (exported for tests)                                          */
/* ------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function sameValue(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function personaSyncFileName(avatarId: string): string {
  const base = avatarId
    .trim()
    .replace(/\.[A-Za-z0-9]{1,5}$/, "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 60) || "persona";
  const name = `${PERSONA_SYNC_FILE_PREFIX}${base}-${fnv1a32(avatarId.trim())}.json`;
  return ST_SAFE_FILE_NAME.test(name) ? name : `${PERSONA_SYNC_FILE_PREFIX}${fnv1a32(avatarId.trim())}.json`;
}

export function personaSyncFileUrl(avatarId: string): string {
  return `/user/files/${encodeURIComponent(personaSyncFileName(avatarId))}`;
}

export function diffPersonaEntries(base: PersonaDefaultsEntry, next: PersonaDefaultsEntry): PersonaPatchOp[] {
  const ops: PersonaPatchOp[] = [];
  const keys = new Set([...Object.keys(base ?? {}), ...Object.keys(next ?? {})]);
  for (const key of keys) {
    const before = base?.[key];
    const after = next?.[key];
    if (sameValue(before, after)) continue;
    const objectish = (isPlainObject(before) || before === undefined) && (isPlainObject(after) || after === undefined);
    if (!ATOMIC_OBJECT_KEYS.has(key) && objectish && (isPlainObject(before) || isPlainObject(after))) {
      const beforeObject = isPlainObject(before) ? before : {};
      const afterObject = isPlainObject(after) ? after : {};
      const subKeys = new Set([...Object.keys(beforeObject), ...Object.keys(afterObject)]);
      for (const sub of subKeys) {
        if (sameValue(beforeObject[sub], afterObject[sub])) continue;
        if (afterObject[sub] === undefined) {
          ops.push({ key, sub, remove: true });
        } else {
          ops.push({ key, sub, remove: false, value: cloneJson(afterObject[sub]) });
        }
      }
      continue;
    }
    if (after === undefined) {
      ops.push({ key, sub: null, remove: true });
    } else {
      ops.push({ key, sub: null, remove: false, value: cloneJson(after) });
    }
  }
  return ops;
}

export function applyPersonaPatch(target: PersonaDefaultsEntry, ops: PersonaPatchOp[]): PersonaDefaultsEntry {
  const out: PersonaDefaultsEntry = isPlainObject(target) ? cloneJson(target) : {};
  for (const op of ops) {
    if (op.sub == null) {
      if (op.remove) {
        delete out[op.key];
      } else {
        out[op.key] = cloneJson(op.value);
      }
      continue;
    }
    const container = isPlainObject(out[op.key]) ? { ...(out[op.key] as Record<string, unknown>) } : {};
    if (op.remove) {
      delete container[op.sub];
    } else {
      container[op.sub] = cloneJson(op.value);
    }
    if (Object.keys(container).length) {
      out[op.key] = container;
    } else {
      delete out[op.key];
    }
  }
  return out;
}

export function normalizePersonaSyncDoc(raw: unknown): PersonaSyncDoc | null {
  if (!isPlainObject(raw)) return null;
  if (raw.format !== PERSONA_SYNC_FORMAT) return null;
  const version = Number(raw.version);
  if (!Number.isFinite(version) || version < 1) return null;
  const avatarId = typeof raw.avatarId === "string" ? raw.avatarId.trim() : "";
  const rev = typeof raw.rev === "string" ? raw.rev.trim() : "";
  if (!avatarId || !rev) return null;
  const updatedAt = Number(raw.updatedAt);
  return {
    format: PERSONA_SYNC_FORMAT,
    version,
    avatarId,
    rev,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
    entry: isPlainObject(raw.entry) ? cloneJson(raw.entry) : {},
  };
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(index, index + chunkSize)));
  }
  return btoa(binary);
}

function newRevision(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ------------------------------------------------------------------------- */
/* Server I/O                                                                 */
/* ------------------------------------------------------------------------- */

async function fetchRemoteDoc(avatarId: string): Promise<RemoteResult> {
  let response: Response;
  try {
    response = await fetch(`${personaSyncFileUrl(avatarId)}?bst_sync=${Date.now()}`, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
    });
  } catch {
    return { status: "error", reason: "network" };
  }
  if (response.status === 404) return { status: "missing" };
  if (!response.ok) return { status: "error", reason: `http_${response.status}` };
  let raw: unknown;
  try {
    raw = JSON.parse(await response.text());
  } catch {
    return { status: "error", reason: "parse" };
  }
  const doc = normalizePersonaSyncDoc(raw);
  if (!doc) return { status: "error", reason: "format" };
  if (doc.version > PERSONA_SYNC_VERSION) return { status: "error", reason: "newer_format" };
  if (doc.avatarId !== avatarId) return { status: "error", reason: "avatar_mismatch" };
  return { status: "ok", doc };
}

function buildJsonHeaders(context: STContext | null): Record<string, string> {
  const headers: Record<string, string> = typeof context?.getRequestHeaders === "function"
    ? { ...context.getRequestHeaders() }
    : {};
  if (!Object.keys(headers).some(key => key.toLowerCase() === "content-type")) {
    headers["Content-Type"] = "application/json";
  }
  if (!headers["X-CSRF-Token"] && context?.csrf_token) {
    headers["X-CSRF-Token"] = context.csrf_token;
  }
  return headers;
}

async function uploadDoc(doc: PersonaSyncDoc): Promise<void> {
  const context = host?.getContext() ?? null;
  const response = await fetch("/api/files/upload", {
    method: "POST",
    headers: buildJsonHeaders(context),
    cache: "no-store",
    body: JSON.stringify({
      name: personaSyncFileName(doc.avatarId),
      data: utf8ToBase64(JSON.stringify(doc)),
    }),
  });
  if (!response.ok) {
    throw new Error(`upload_failed_${response.status}`);
  }
}

/* ------------------------------------------------------------------------- */
/* Sync engine                                                                */
/* ------------------------------------------------------------------------- */

function log(event: string, details?: Record<string, unknown>): void {
  try {
    host?.log?.(event, details);
  } catch {
    // logging must never break sync
  }
}

function getSlot(avatarId: string): PersonaSyncSlot {
  let slot = slots.get(avatarId);
  if (!slot) {
    slot = {
      lastSeenRev: null,
      pending: null,
      flushTimer: null,
      flushing: null,
      hydrating: null,
      lastHydrateAt: 0,
      editVersion: 0,
      retryCount: 0,
      failureNotified: false,
      remoteMissing: false,
    };
    slots.set(avatarId, slot);
  }
  return slot;
}

function sanitizeEntry(entry: PersonaDefaultsEntry, settings: BetterSimTrackerSettings | null): PersonaDefaultsEntry {
  const base = isPlainObject(entry) ? cloneJson(entry) : {};
  if (!settings || !host?.sanitizeEntry) return base;
  try {
    const clean = host.sanitizeEntry(base, settings);
    return isPlainObject(clean) ? cloneJson(clean) : base;
  } catch {
    return base;
  }
}

function readLocalEntry(avatarId: string): PersonaDefaultsEntry {
  const settings = host?.getSettings() ?? null;
  if (!settings) return {};
  return cloneJson(resolveCharacterDefaultsEntry(settings, personaDefaultsIdentity(avatarId)));
}

function applyEntryLocally(avatarId: string, entry: PersonaDefaultsEntry, reason: string): boolean {
  const settings = host?.getSettings() ?? null;
  if (!host || !settings) return false;
  const identity = personaDefaultsIdentity(avatarId);
  const current = sanitizeEntry(resolveCharacterDefaultsEntry(settings, identity), settings);
  const incoming = sanitizeEntry(entry, settings);
  if (sameValue(current, incoming)) return false;
  const next = updateCharacterDefaultsEntry(settings, identity, () => cloneJson(incoming));
  host.applySettingsSilently(next);
  log("applied", { avatarId, reason });
  try {
    host.onRemoteApplied?.(avatarId);
  } catch {
    // UI refresh is best-effort
  }
  return true;
}

function scheduleFlush(avatarId: string, delayMs: number): void {
  const slot = getSlot(avatarId);
  if (slot.flushTimer) clearTimeout(slot.flushTimer);
  slot.flushTimer = setTimeout(() => {
    slot.flushTimer = null;
    void flushPersonaDefaults(avatarId);
  }, Math.max(0, delayMs));
}

function requeueAfterFailure(avatarId: string, failed: PendingEdit, reason: string): void {
  const slot = getSlot(avatarId);
  // Edits made while the failed write was in flight continue from failed.latest,
  // so diff(failed.base, newest) still covers everything not yet on the server.
  slot.pending = slot.pending
    ? { base: failed.base, latest: slot.pending.latest }
    : failed;
  const delay = RETRY_DELAYS_MS[slot.retryCount];
  slot.retryCount += 1;
  log("flush.failed", { avatarId, reason, retry: slot.retryCount, nextDelayMs: delay ?? null });
  if (delay != null) {
    scheduleFlush(avatarId, delay);
    return;
  }
  if (!slot.failureNotified) {
    slot.failureNotified = true;
    host?.notify?.(
      "Persona settings are saved on this device but could not be synced to the server yet. They will sync on the next change or when you come back to this tab.",
      "warning",
    );
  }
}

/** Record a persona-panel edit. `before`/`after` are the persona's defaults entry around the edit. */
export function recordPersonaDefaultsEdit(
  avatarId: string,
  before: PersonaDefaultsEntry,
  after: PersonaDefaultsEntry,
): void {
  const id = String(avatarId ?? "").trim();
  if (!id || !host) return;
  const slot = getSlot(id);
  slot.editVersion += 1;
  if (slot.pending) {
    slot.pending.latest = cloneJson(after ?? {});
  } else {
    slot.pending = { base: cloneJson(before ?? {}), latest: cloneJson(after ?? {}) };
  }
  scheduleFlush(id, FLUSH_DEBOUNCE_MS);
}

export async function flushPersonaDefaults(avatarId: string): Promise<void> {
  const id = String(avatarId ?? "").trim();
  if (!id || !host) return;
  const slot = getSlot(id);
  if (slot.flushing) {
    await slot.flushing;
    if (slot.pending && !slot.flushTimer) {
      return flushPersonaDefaults(id);
    }
    return;
  }
  if (slot.flushTimer) {
    clearTimeout(slot.flushTimer);
    slot.flushTimer = null;
  }
  const pending = slot.pending;
  if (!pending) return;
  slot.pending = null;

  const run = (async (): Promise<void> => {
    const settings = host?.getSettings() ?? null;
    const latestClean = sanitizeEntry(pending.latest, settings);
    const patch = diffPersonaEntries(sanitizeEntry(pending.base, settings), latestClean);
    const remote = await fetchRemoteDoc(id);
    if (remote.status === "error") {
      requeueAfterFailure(id, pending, `read_${remote.reason}`);
      return;
    }
    if (patch.length === 0) {
      // The edits cancelled out (e.g. toggled back within the debounce window).
      if (remote.status === "ok") {
        slot.lastSeenRev = remote.doc.rev;
        slot.remoteMissing = false;
        if (!slot.pending) applyEntryLocally(id, remote.doc.entry, "flush_noop");
        log("flush.noop", { avatarId: id });
        return;
      }
      if (Object.keys(latestClean).length === 0) {
        slot.remoteMissing = true;
        log("flush.noop", { avatarId: id });
        return;
      }
    }
    const merged = remote.status === "missing"
      ? latestClean
      : sanitizeEntry(applyPersonaPatch(remote.doc.entry, patch), settings);
    const doc: PersonaSyncDoc = {
      format: PERSONA_SYNC_FORMAT,
      version: PERSONA_SYNC_VERSION,
      avatarId: id,
      rev: newRevision(),
      updatedAt: Date.now(),
      entry: merged,
    };
    try {
      await uploadDoc(doc);
    } catch (error) {
      requeueAfterFailure(id, pending, error instanceof Error ? error.message : "upload_failed");
      return;
    }
    slot.lastSeenRev = doc.rev;
    slot.remoteMissing = false;
    slot.retryCount = 0;
    slot.failureNotified = false;
    log("flush.ok", {
      avatarId: id,
      ops: patch.length,
      created: remote.status === "missing",
      mergedRemote: remote.status === "ok",
    });
    // Adopt changes other devices made to fields this device did not touch,
    // unless newer local edits are already queued (they will reconcile next).
    if (!slot.pending) {
      applyEntryLocally(id, merged, "flush_merge");
    }
  })();
  slot.flushing = run;
  try {
    await run;
  } finally {
    slot.flushing = null;
  }
}

export async function flushAllPersonaDefaults(): Promise<void> {
  const ids = Array.from(slots.entries())
    .filter(([, slot]) => Boolean(slot.pending) || Boolean(slot.flushing))
    .map(([avatarId]) => avatarId);
  await Promise.all(ids.map(avatarId => flushPersonaDefaults(avatarId)));
}

export async function hydratePersonaDefaults(
  avatarId: string,
  reason: string,
  options: { force?: boolean } = {},
): Promise<boolean> {
  const id = String(avatarId ?? "").trim();
  if (!id || !host) return false;
  const slot = getSlot(id);
  if (slot.pending || slot.flushing) return false;
  if (slot.hydrating) return slot.hydrating;
  const now = Date.now();
  if (!options.force && now - slot.lastHydrateAt < HYDRATE_MIN_INTERVAL_MS) return false;
  // Personas with no BST data on this device or the server: only re-check on
  // explicit triggers (tab visible, persona switch, panel open, app start),
  // not on every background poll, to avoid a stream of 404s.
  if (reason === "poll" && slot.remoteMissing && Object.keys(readLocalEntry(id)).length === 0) return false;
  slot.lastHydrateAt = now;
  const editVersionAtStart = slot.editVersion;

  const run = (async (): Promise<boolean> => {
    const remote = await fetchRemoteDoc(id);
    if (slot.pending || slot.flushing || slot.editVersion !== editVersionAtStart) {
      log("hydrate.skipped_local_edit", { avatarId: id, reason });
      return false;
    }
    if (remote.status === "error") {
      log("hydrate.error", { avatarId: id, reason, error: remote.reason });
      return false;
    }
    if (remote.status === "missing") {
      slot.remoteMissing = true;
      // First sync for this persona: publish the local copy so it becomes the
      // shared source of truth for every device from now on.
      const localEntry = readLocalEntry(id);
      if (Object.keys(localEntry).length) {
        slot.pending = { base: {}, latest: localEntry };
        scheduleFlush(id, 0);
        log("hydrate.migrate", { avatarId: id, reason });
      }
      return false;
    }
    slot.remoteMissing = false;
    // Always compare content instead of trusting "same revision as last time":
    // something else in this tab (e.g. the settings modal saving its older
    // snapshot) can revert the in-memory copy after a sync. With no local
    // edits pending, any difference means this tab is the stale one.
    slot.lastSeenRev = remote.doc.rev;
    return applyEntryLocally(id, remote.doc.entry, reason);
  })();
  slot.hydrating = run;
  try {
    return await run;
  } finally {
    slot.hydrating = null;
  }
}

export async function hydrateActivePersona(reason: string, options: { force?: boolean } = {}): Promise<boolean> {
  if (!host) return false;
  const avatarId = resolveActivePersonaAvatarId(host.getContext());
  if (!avatarId) return false;
  return hydratePersonaDefaults(avatarId, reason, options);
}

export function configurePersonaSync(nextHost: PersonaSyncHost): void {
  host = nextHost;
  void loadPersonaModule();
}

export function installPersonaSyncTriggers(context: STContext | null): void {
  if (triggersInstalled || !host) return;
  triggersInstalled = true;

  const source = context?.eventSource;
  const types = context?.event_types ?? {};
  if (source) {
    if (types.PERSONA_CHANGED) {
      source.on(types.PERSONA_CHANGED, (avatarId: unknown) => {
        notePersonaChanged(avatarId);
        const id = typeof avatarId === "string" ? avatarId.trim() : "";
        try {
          host?.onPersonaChanged?.(id);
        } catch {
          // UI refresh is best-effort
        }
        void hydrateActivePersona("persona_changed", { force: true });
      });
    }
    if (types.CHAT_CHANGED) {
      source.on(types.CHAT_CHANGED, () => {
        void hydrateActivePersona("chat_changed");
      });
    }
    if (types.APP_READY) {
      source.on(types.APP_READY, () => {
        void hydrateActivePersona("app_ready", { force: true });
      });
    }
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void flushAllPersonaDefaults().finally(() => {
          void hydrateActivePersona("visible", { force: true });
        });
      } else {
        void flushAllPersonaDefaults();
      }
    });
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", () => {
      void hydrateActivePersona("focus");
    });
    window.addEventListener("pageshow", event => {
      if ((event as PageTransitionEvent).persisted) {
        void hydrateActivePersona("pageshow", { force: true });
      }
    });
    window.addEventListener("pagehide", () => {
      void flushAllPersonaDefaults();
    });
    window.addEventListener("online", () => {
      void flushAllPersonaDefaults().finally(() => {
        void hydrateActivePersona("online", { force: true });
      });
    });
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        void hydrateActivePersona("poll");
      }, POLL_INTERVAL_MS);
    }
  }

  // Wait for the live user_avatar binding (resolves almost immediately: the
  // module is already loaded by SillyTavern) so the first pull targets the
  // right persona even if the persona list DOM is on another page.
  void loadPersonaModule().finally(() => {
    void hydrateActivePersona("init", { force: true });
  });
}

export const __personaSyncTestables = {
  reset(): void {
    for (const slot of slots.values()) {
      if (slot.flushTimer) clearTimeout(slot.flushTimer);
    }
    slots.clear();
    host = null;
    triggersInstalled = false;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    personaModule = null;
    personaModuleLoad = null;
    personaModuleFailures = 0;
    lastPersonaChangedAvatarId = "";
    personaModuleLoader = defaultPersonaModuleLoader;
  },
  setPersonaModuleLoader(loader: PersonaModuleLoader): void {
    personaModuleLoader = loader;
  },
  setHostWithoutModuleLoad(nextHost: PersonaSyncHost): void {
    host = nextHost;
  },
  getSlotState(avatarId: string): { lastSeenRev: string | null; hasPending: boolean; flushing: boolean } {
    const slot = slots.get(avatarId);
    return {
      lastSeenRev: slot?.lastSeenRev ?? null,
      hasPending: Boolean(slot?.pending),
      flushing: Boolean(slot?.flushing),
    };
  },
  constants: {
    FLUSH_DEBOUNCE_MS,
    HYDRATE_MIN_INTERVAL_MS,
    POLL_INTERVAL_MS,
  },
};
