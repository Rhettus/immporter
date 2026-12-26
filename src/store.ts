import { create } from "zustand";
import {
  api,
  ImmichSettings,
  ImmichStatus,
  defaultSettings,
  DestIndexEvent,
  ImportProgress,
  ItemView,
  Outcome,
  Settings,
  Summary,
  Volume,
} from "./api";

export type Filter = "all" | "new" | "marked" | "rejected" | "duplicates";
export type ItemOutcome = "imported" | "already_present" | "skipped" | "failed";

interface State {
  volumes: Volume[];
  refreshSeq: number;
  source: string | null;
  sourceRoot: string | null;
  scanning: boolean;
  scanError: string | null;
  gen: number;
  items: ItemView[];
  /** The checked items: what Import copies. */
  selected: Set<number>;
  /** Highlighted tiles (click / Shift-click / ⌘-click). A checkbox click on one of
   * them applies to the whole group. Highlighting never changes the checks. */
  highlighted: Set<number>;
  /** Items the user toggled by hand; auto-selection leaves them alone. */
  touched: Set<number>;
  anchor: number | null;
  filter: Filter;
  settings: Settings;
  settingsLoaded: boolean;
  /** Destinations chosen in the destination dialog, most recent first (kept by the backend). */
  grantedDests: string[];
  destIndex: DestIndexEvent | null;
  importing: boolean;
  updatingMarks: boolean;
  progress: ImportProgress | null;
  outcomes: Map<number, { outcome: ItemOutcome; error?: string }>;
  /** Items whose backup copy failed in the current import, with the reason. */
  backupFailures: Map<number, string>;
  recordBackupFailure: (itemId: number, error: string) => void;
  summary: Summary | null;
  importError: string | null;
  immich: ImmichSettings | null;
  immichStatus: ImmichStatus;
  settingsOpen: boolean;
  /** Where the last import went, and how many files landed in each folder. */
  importRoot: string | null;
  importedDirs: Record<string, number>;
  /** The files the last import copied, in the order it copied them. */
  importedFiles: string[];
  /** Hooks an app embedding the importer may set (embed.tsx). */
  openSettings: () => void;
  showImported: (() => void) | null;

  setVolumes: (v: Volume[]) => void;
  refreshGranted: () => Promise<string[]>;
  openSource: (path: string) => Promise<void>;
  refreshSource: () => Promise<void>;
  applyUpdates: (gen: number, items: ItemView[]) => void;
  highlight: (id: number, mode: "single" | "range" | "add", visibleIds: number[]) => void;
  highlightAll: (ids: number[]) => void;
  clearHighlight: () => void;
  /** Toggle a checkbox; on a highlighted tile the whole visible highlighted group follows. */
  toggleCheck: (id: number, visibleIds: number[]) => void;
  /** Space: toggle the highlighted group, taking the direction from the last-clicked tile. */
  toggleHighlighted: (visibleIds: number[]) => void;
  selectAll: (ids: number[]) => void;
  selectNone: () => void;
  setPrecullMarks: (ids: number[], patch: { flag?: "pick" | "reject" | "clear"; rating?: number }) => void;
  setFilter: (f: Filter) => void;
  updateSettings: (patch: Partial<Settings>) => void;
  loadSettings: () => Promise<void>;
  setDestIndex: (e: DestIndexEvent) => void;
  startImport: (ids?: number[]) => Promise<void>;
  setProgress: (p: ImportProgress) => void;
  recordOutcome: (itemId: number, outcome: Outcome) => void;
  finishImport: (s: Summary) => void;
  dismissSummary: () => void;
  loadImmich: () => Promise<void>;
  setImmichStatus: (s: ImmichStatus) => void;
  setSettingsOpen: (open: boolean) => void;
  /** The UI couldn't decode a frame of this video (shows a film icon). */
  markThumbFailed: (id: number) => void;
}

/** The settings that decide which photos are auto-selected for import. */
export type ImportPolicy = Pick<Settings, "importDuplicates" | "importDeleted" | "importOnlyMarked">;

/** May this status be imported at all under the policy? (in_destination never.) */
function allowed(status: ItemView["status"], p: ImportPolicy): boolean {
  switch (status) {
    case "manually_imported":
    case "in_destination":
      return false;
    case "duplicate":
    case "in_immich":
      return p.importDuplicates;
    case "deleted":
      return p.importDeleted;
    default:
      return true;
  }
}

/** Selected by default: new photos, plus duplicates the policy allows, excluding rejects (and unmarked when importOnlyMarked is on). */
export function eligible(item: ItemView, p: ImportPolicy): boolean {
  // "checking"/"checking_immich" wait for the result.
  if (item.status === "checking" || item.status === "checking_immich") return false;
  if (item.flag === "reject") return false;
  if (p.importOnlyMarked && item.flag !== "pick" && item.rating === 0) return false;
  return allowed(item.status, p);
}

/** Can the user select it at all? */
export function selectable(item: ItemView, p: ImportPolicy): boolean {
  return allowed(item.status, p);
}

function autoSelect(items: ItemView[], selected: Set<number>, touched: Set<number>, p: ImportPolicy) {
  const next = new Set(selected);
  for (const it of items) {
    if (!touched.has(it.id)) {
      if (eligible(it, p)) next.add(it.id);
      else next.delete(it.id);
    } else if (!selectable(it, p)) {
      next.delete(it.id);
    }
  }
  return next;
}

/** Whether `path` equals or sits inside `mountPoint`, on POSIX or Windows. */
export function isOnVolume(path: string, mountPoint: string): boolean {
  return (
    path === mountPoint ||
    path.startsWith(mountPoint.endsWith("/") || mountPoint.endsWith("\\") ? mountPoint : mountPoint + "/") ||
    path.startsWith(mountPoint.endsWith("\\") ? mountPoint : mountPoint + "\\")
  );
}

let saveTimer: number | undefined;
let immichReq = 0;
let openReq = 0;

export const useStore = create<State>((set, get) => ({
  volumes: [],
  refreshSeq: 0,
  source: null,
  sourceRoot: null,
  scanning: false,
  scanError: null,
  gen: 0,
  items: [],
  selected: new Set(),
  highlighted: new Set(),
  touched: new Set(),
  anchor: null,
  filter: "all",
  settings: defaultSettings,
  settingsLoaded: false,
  grantedDests: [],
  destIndex: null,
  importing: false,
  updatingMarks: false,
  progress: null,
  outcomes: new Map(),
  backupFailures: new Map(),
  summary: null,
  importError: null,
  immich: null,
  immichStatus: { state: "off" },
  settingsOpen: false,
  importRoot: null,
  importedDirs: {},
  importedFiles: [],
  openSettings: () => set({ settingsOpen: true }),
  showImported: null,

  setVolumes: (volumes) => set({ volumes }),

  openSource: async (path) => {
    const req = ++openReq;
    set({
      source: path,
      // A new source starts on "All", so nothing new is hidden by an old filter.
      filter: "all",
      scanning: true,
      scanError: null,
      items: [],
      selected: new Set(),
      highlighted: new Set(),
      touched: new Set(),
      anchor: null,
      outcomes: new Map(),
      summary: null,
    });
    try {
      const { includeSubfolders, skipRejected, includeVideos } = get().settings;
      const r = await api.scanSource(path, includeSubfolders, skipRejected, includeVideos);
      if (req !== openReq || get().source !== path) return;
      const { settings } = get();
      set({
        gen: r.gen,
        sourceRoot: r.root,
        items: r.items,
        scanning: false,
        selected: autoSelect(r.items, new Set(), new Set(), settings),
      });
    } catch (e) {
      if (req === openReq && get().source === path) set({ scanning: false, scanError: String(e) });
    }
  },

  refreshSource: async () => {
    const srcBefore = get().source;
    const prevVolumes = get().volumes;
    const v = await api.listVolumes();
    set((st) => ({ volumes: v, refreshSeq: st.refreshSeq + 1 }));
    const s = get();
    if (!srcBefore) {
      if (!s.source && !s.importing) {
        const card = v.find((x) => x.hasDcim && x.fileSystem !== "gphoto2");
        if (card) {
          const sep = card.mountPoint.includes("\\") ? "\\" : "/";
          const base = card.mountPoint.replace(/[\\/]+$/, "");
          await get().openSource(`${base}${sep}DCIM`);
        }
      }
      return;
    }
    if (s.source !== srcBefore || s.importing) return;
    const wasVolume = prevVolumes.some((x) => isOnVolume(srcBefore, x.mountPoint));
    const matchedVol = v
      .filter((x) => isOnVolume(srcBefore, x.mountPoint))
      .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
    if (wasVolume && !matchedVol) {
      set({
        source: null,
        sourceRoot: null,
        items: [],
        selected: new Set(),
        highlighted: new Set(),
        touched: new Set(),
        anchor: null,
        outcomes: new Map(),
        summary: null,
        scanError: null,
      });
      api.closeSource();
      return;
    }
    await get().openSource(srcBefore);
    if (get().source === srcBefore && get().scanError && matchedVol && matchedVol.mountPoint !== srcBefore) {
      await get().openSource(matchedVol.mountPoint);
    }
  },

  applyUpdates: (gen, updates) => {
    const s = get();
    if (gen !== s.gen || s.items.length === 0) return;
    const items = s.items.slice();
    for (const u of updates) {
      // A video frame the UI failed to decode stays failed across updates.
      const keepFailed = items[u.id]?.thumbFailed && u.kind === "video" && !u.thumb;
      items[u.id] = keepFailed ? { ...u, thumbFailed: true } : u;
    }
    set({ items, selected: autoSelect(updates, s.selected, s.touched, s.settings) });
  },

  highlight: (id, mode, visibleIds) => {
    const s = get();
    if (mode === "range" && s.anchor !== null) {
      const a = visibleIds.indexOf(s.anchor);
      const b = visibleIds.indexOf(id);
      if (a >= 0 && b >= 0) {
        // The anchor stays put, so further Shift-clicks re-span from it.
        set({ highlighted: new Set(visibleIds.slice(Math.min(a, b), Math.max(a, b) + 1)) });
        return;
      }
    }
    if (mode === "add") {
      const highlighted = new Set(s.highlighted);
      if (highlighted.has(id)) highlighted.delete(id);
      else highlighted.add(id);
      set({ highlighted, anchor: id });
      return;
    }
    set({ highlighted: new Set([id]), anchor: id });
  },

  highlightAll: (ids) => set({ highlighted: new Set(ids) }),

  clearHighlight: () => set({ highlighted: new Set() }),

  toggleCheck: (id, visibleIds) => {
    const s = get();
    const selected = new Set(s.selected);
    const touched = new Set(s.touched);
    const on = !selected.has(id);
    // Only highlighted tiles that are on screen; a filter may hide some.
    const ids = s.highlighted.has(id) ? visibleIds.filter((i) => s.highlighted.has(i)) : [id];
    for (const i of ids) {
      const it = s.items[i];
      if (!it || !selectable(it, s.settings)) continue;
      touched.add(i);
      if (on) selected.add(i);
      else selected.delete(i);
    }
    set({ selected, touched });
  },

  toggleHighlighted: (visibleIds) => {
    const s = get();
    const group = visibleIds.filter((i) => s.highlighted.has(i));
    if (group.length === 0) return;
    // Lead with the last-clicked tile if it is in the group and can be checked.
    const lead =
      [s.anchor, ...group].find((i) => i !== null && group.includes(i) && s.items[i] && selectable(s.items[i], s.settings)) ??
      null;
    if (lead !== null) get().toggleCheck(lead, visibleIds);
  },

  selectAll: (ids) => {
    const s = get();
    const selected = new Set(s.selected);
    const touched = new Set(s.touched);
    for (const i of ids) {
      if (selectable(s.items[i], s.settings)) {
        selected.add(i);
        touched.add(i);
      }
    }
    set({ selected, touched });
  },

  selectNone: () => {
    const s = get();
    const touched = new Set(s.touched);
    s.items.forEach((it) => touched.add(it.id));
    set({ selected: new Set(), touched });
  },

  setPrecullMarks: (ids, patch) => {
    const s = get();
    if (ids.length === 0 || s.importing) return;
    const items = s.items.slice();
    const selected = new Set(s.selected);
    const touched = new Set(s.touched);
    const validIds: number[] = [];
    for (const id of ids) {
      const it = items[id];
      if (!it) continue;
      validIds.push(id);
      let nextFlag = it.flag;
      let nextRating = it.rating;
      if (patch.flag === "pick") nextFlag = "pick";
      else if (patch.flag === "reject") nextFlag = "reject";
      else if (patch.flag === "clear") nextFlag = null;
      if (patch.rating !== undefined) {
        nextRating = Math.max(0, Math.min(5, patch.rating));
        if (nextRating > 0 && nextFlag === "reject") nextFlag = null;
      }
      const updated: ItemView = { ...it, flag: nextFlag, rating: nextRating };
      items[id] = updated;
      if (nextFlag === "reject") {
        selected.delete(id);
        touched.delete(id);
      } else if (nextFlag === "pick" || nextRating > 0) {
        if (selectable(updated, s.settings)) selected.add(id);
        touched.delete(id);
      } else if (s.settings.importOnlyMarked) {
        selected.delete(id);
        touched.delete(id);
      }
    }
    if (validIds.length === 0) return;
    set({ items, selected, touched });
    api.setPrecullMarks(s.gen, validIds, patch).catch((err) => {
      console.error("Failed to save pre-cull marks:", err);
    });
  },

  setFilter: (filter) => set({ filter }),

  updateSettings: (patch) => {
    const s = get();
    const settings = { ...s.settings, ...patch };
    const changes: Partial<State> = { settings };
    const policyChanged =
      (patch.importDuplicates !== undefined && patch.importDuplicates !== s.settings.importDuplicates) ||
      (patch.importDeleted !== undefined && patch.importDeleted !== s.settings.importDeleted) ||
      (patch.importOnlyMarked !== undefined && patch.importOnlyMarked !== s.settings.importOnlyMarked);
    if (policyChanged) {
      // Re-apply defaults to everything when the duplicate policy changes.
      changes.touched = new Set();
      changes.selected = autoSelect(s.items, new Set(), new Set(), settings);
    }
    set(changes);
    // The scan scope changed: rescan the current source.
    const scopeChanged =
      (patch.includeSubfolders !== undefined && patch.includeSubfolders !== s.settings.includeSubfolders) ||
      (patch.skipRejected !== undefined && patch.skipRejected !== s.settings.skipRejected) ||
      (patch.includeVideos !== undefined && patch.includeVideos !== s.settings.includeVideos);
    if (scopeChanged && s.source && !s.importing) get().openSource(s.source);
    const dedupeChanged =
      patch.destRoot !== undefined || patch.folderTpl !== undefined || patch.nameTpl !== undefined;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      api.saveSettings(get().settings);
      if (dedupeChanged) {
        const st = get().settings;
        // a destination that was not chosen in the dialog is refused
        api.setDedupeConfig(st.destRoot, st.folderTpl, st.nameTpl).catch(() => {});
      }
    }, 300);
  },

  loadSettings: async () => {
    const saved = await api.getSettings();
    const settings = { ...defaultSettings, ...(saved ?? {}) };
    delete (settings as { recentDests?: unknown }).recentDests;
    // the saved destination is only a hint: it stands if the backend granted it
    const grantedDests = await api.listGrantedDestinations().catch(() => [] as string[]);
    if (settings.destRoot && !grantedDests.includes(settings.destRoot)) settings.destRoot = null;
    if (settings.backupRoot && !grantedDests.includes(settings.backupRoot)) settings.backupRoot = null;
    set({ settings, grantedDests, settingsLoaded: true });
    await api.setDedupeConfig(settings.destRoot, settings.folderTpl, settings.nameTpl).catch(() => {});
  },

  refreshGranted: async () => {
    const grantedDests = await api.listGrantedDestinations().catch(() => [] as string[]);
    set({ grantedDests });
    return grantedDests;
  },

  setDestIndex: (destIndex) => {
    if (destIndex.root === get().settings.destRoot) set({ destIndex });
  },

  startImport: async (ids) => {
    const s = get();
    const { destRoot, folderTpl, nameTpl, paranoid, backupEnabled } = s.settings;
    const backupRoot = backupEnabled ? s.settings.backupRoot : null;
    if (backupEnabled && !backupRoot) return;
    if (!destRoot || s.updatingMarks) return;
    const itemIds = ids ?? [...s.selected].sort((a, b) => a - b);
    if (itemIds.length === 0) return;
    const outcomes = new Map(s.outcomes);
    itemIds.forEach((i) => outcomes.delete(i));
    set({ importing: true, backupFailures: new Map(), progress: null, summary: null, importError: null, outcomes, importRoot: destRoot, importedDirs: {}, importedFiles: [] });
    try {
      await api.startImport({ destRoot, folderTpl, nameTpl, itemIds, paranoid, backupRoot });
    } catch (e) {
      set({ importing: false, importError: String(e) });
    }
  },

  setProgress: (progress) => set({ progress }),

  recordBackupFailure: (itemId, error) => {
    const backupFailures = new Map(get().backupFailures);
    if (!backupFailures.has(itemId)) backupFailures.set(itemId, error);
    set({ backupFailures });
  },

  recordOutcome: (itemId, outcome) => {
    const outcomes = new Map(get().outcomes);
    const prev = outcomes.get(itemId);
    // An item is only as good as its worst file.
    const rank: Record<ItemOutcome, number> = { failed: 3, imported: 2, already_present: 1, skipped: 0 };
    if (!prev || rank[outcome.kind] > rank[prev.outcome]) {
      outcomes.set(itemId, { outcome: outcome.kind, error: outcome.kind === "failed" ? outcome.error : undefined });
    }
    if (outcome.kind === "imported" || outcome.kind === "already_present") {
      const dir = outcome.dest.replace(/[/\\][^/\\]*$/, "");
      const importedDirs = { ...get().importedDirs, [dir]: (get().importedDirs[dir] ?? 0) + 1 };
      const importedFiles = outcome.kind === "imported" ? [...get().importedFiles, outcome.dest] : get().importedFiles;
      set({ outcomes, importedDirs, importedFiles });
    } else set({ outcomes });
  },

  finishImport: (summary) => {
    const s = get();
    // Imported items are now duplicates; deselect everything that went through cleanly.
    const selected = new Set(s.selected);
    for (const [id, o] of s.outcomes) if (o.outcome !== "failed") selected.delete(id);
    set({ importing: false, summary, selected });
  },

  dismissSummary: () => set({ summary: null }),

  /** Load Immich settings and check the connection once. */
  loadImmich: async () => {
    const req = ++immichReq;
    const view = await api.getImmichSettings();
    if (req !== immichReq) return;
    const { hasKey, requiredPermission: _p, ...settings } = view;
    set({ immich: settings });
    if (!settings.enabled || !hasKey || !settings.url) {
      set({ immichStatus: { state: "off" } });
      return;
    }
    set({ immichStatus: { state: "testing" } });
    const r = await api.testImmich(settings, null);
    if (req !== immichReq) return;
    set({ immichStatus: r.ok ? { state: "ok", version: r.version } : { state: "error", error: r.error ?? "Unknown error" } });
  },

  setImmichStatus: (immichStatus) => {
    if (get().immich?.enabled === false) return;
    // Keep the version from the last successful test.
    const prev = get().immichStatus;
    if (immichStatus.state === "ok" && prev.state === "ok") return;
    set({ immichStatus });
  },

  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),

  markThumbFailed: (id) => {
    const items = get().items.slice();
    if (items[id]) items[id] = { ...items[id], thumbFailed: true };
    set({ items });
  },
}));
