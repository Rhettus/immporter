import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, CheckSquare, ChevronRight, Eye, EyeOff, Images, Loader2, Maximize2, Square } from "lucide-react";
import { api, formatBytes, ItemView, SortBy, Volume } from "../api";
import { Filter, useStore } from "../store";
import { ImportLabelsContext } from "../importLabels";
import { photoToShow } from "../lightbox";
import ImportLightbox from "./ImportLightbox";
import PhotoTile from "./PhotoTile";

const GAP = 8;
const LABEL_H = 34;

export default function PhotoGrid() {
  const labels = useContext(ImportLabelsContext);
  const updatingMarks = useStore((s) => s.updatingMarks);
  const items = useStore((s) => s.items);
  const gen = useStore((s) => s.gen);
  const source = useStore((s) => s.source);
  const scanning = useStore((s) => s.scanning);
  const scanError = useStore((s) => s.scanError);
  const filter = useStore((s) => s.filter);
  const setFilter = useStore((s) => s.setFilter);
  const selected = useStore((s) => s.selected);
  const tileSize = useStore((s) => s.settings.tileSize);
  const hideDuplicates = useStore((s) => s.settings.hideDuplicates);
  const updateSettings = useStore((s) => s.updateSettings);
  const selectAll = useStore((s) => s.selectAll);
  const selectNone = useStore((s) => s.selectNone);
  const highlighted = useStore((s) => s.highlighted);
  const highlightAll = useStore((s) => s.highlightAll);
  const clearHighlight = useStore((s) => s.clearHighlight);
  const toggleHighlighted = useStore((s) => s.toggleHighlighted);
  const setPrecullMarks = useStore((s) => s.setPrecullMarks);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [lightboxId, setLightboxId] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; gen: number; ids: number[] } | null>(null);
  const [markError, setMarkError] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);

  useEffect(() => {
    setMarkError(false);
    setLightboxId(null);
  }, [gen, source]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const sortBy = useStore((s) => s.settings.sortBy);
  const sortDesc = useStore((s) => s.settings.sortDesc);
  const volumes = useStore((s) => s.volumes);

  const visible = useMemo(() => {
    let v: ItemView[];
    if (filter === "new") v = items.filter((i) => i.status === "new" || i.status === "pending");
    else if (filter === "marked") v = items.filter((i) => i.flag === "pick" || (i.flag !== "reject" && i.rating > 0));
    else if (filter === "rejected") v = items.filter((i) => i.flag === "reject");
    else if (filter === "duplicates") v = items.filter((i) => i.status !== "new" && i.status !== "pending");
    else if (!hideDuplicates) v = items.slice();
    // Still-checking photos stay visible until they are known to be duplicates.
    else
      v = items.filter(
        (i) => i.status !== "manually_imported" && i.status !== "duplicate" && i.status !== "in_immich" && i.status !== "in_destination" && i.status !== "deleted",
      );
    return sortItems(v, sortBy, sortDesc);
  }, [items, filter, hideDuplicates, sortBy, sortDesc]);
  const visibleIds = useMemo(() => visible.map((i) => i.id), [visible]);

  // A mark can take the photo in the lightbox out of the filter: go on to the next one.
  const lightboxIds = useRef(visibleIds);
  useLayoutEffect(() => {
    if (lightboxId !== null) setLightboxId(photoToShow(lightboxIds.current, lightboxId, visibleIds));
    lightboxIds.current = visibleIds;
  }, [visibleIds, lightboxId]);

  const openMarkMenu = useCallback((event: MouseEvent<HTMLDivElement>, item: ItemView) => {
    event.preventDefault();
    const state = useStore.getState();
    if (state.importing || state.updatingMarks || state.scanning) return;
    const ids = state.highlighted.has(item.id)
      ? visibleIds.filter((id) => state.highlighted.has(id))
      : [item.id];
    if (!state.highlighted.has(item.id)) state.highlight(item.id, "single", visibleIds);
    setMenu({ x: event.clientX, y: event.clientY, gen: state.gen, ids });
  }, [visibleIds]);

  useEffect(() => {
    if (!menu) return;
    const element = menuRef.current;
    if (element) {
      element.style.left = `${Math.max(0, Math.min(menu.x, window.innerWidth - element.offsetWidth))}px`;
      element.style.top = `${Math.max(0, Math.min(menu.y, window.innerHeight - element.offsetHeight))}px`;
      element.querySelector("button")?.focus();
    }
    const dismiss = (event: PointerEvent) => {
      if (!element?.contains(event.target as Node)) setMenu(null);
    };
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [menu]);

  const updateMarks = async (marked: boolean) => {
    if (!menu || menu.gen !== gen) return;
    const ids = menu.ids.filter((id) => items[id]?.files.some((file) => (file.status === "manually_imported") !== marked));
    setMenu(null);
    setMarkError(false);
    useStore.setState({ updatingMarks: true });
    try {
      await api.setManualImported(gen, ids, marked);
      if (marked && useStore.getState().gen === gen) {
        useStore.setState((state) => {
          const selected = new Set(state.selected);
          for (const id of ids) selected.delete(id);
          return { selected };
        });
      }
    } catch (err) {
      console.error("Failed to update imported marks:", err);
      if (useStore.getState().gen === gen) setMarkError(true);
    } finally {
      useStore.setState({ updatingMarks: false });
    }
  };

  const counts = useMemo(() => {
    let fresh = 0;
    let dupes = 0;
    let checking = 0;
    let marked = 0;
    let rejected = 0;
    for (const i of items) {
      if (i.flag === "reject") rejected++;
      else if (i.flag === "pick" || i.rating > 0) marked++;
      if (i.status === "new") fresh++;
      else if (i.status === "manually_imported" || i.status === "duplicate" || i.status === "in_destination" || i.status === "in_immich" || i.status === "deleted") dupes++;
      else checking++;
    }
    return { fresh, dupes, checking, marked, rejected };
  }, [items]);

  const selectedBytes = useMemo(() => {
    let n = 0;
    for (const id of selected) n += items[id]?.size ?? 0;
    return n;
  }, [selected, items]);

  const pad = 16;
  const cols = Math.max(1, Math.floor((width - pad * 2 + GAP) / (tileSize + GAP)));
  const cell = Math.floor((width - pad * 2 - GAP * (cols - 1)) / cols);
  const rows = Math.ceil(visible.length / cols);

  const virt = useVirtualizer({
    count: rows,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => cell + LABEL_H + GAP,
    overscan: 4,
  });
  useEffect(() => virt.measure(), [cell, virt]);

  // Tell the backend what is on screen so those previews load first.
  const range = virt.range;
  useEffect(() => {
    if (!range || visible.length === 0) return;
    // Sorted views aren't in id order: send the id span of what's on screen.
    const onScreen = visible.slice(range.startIndex * cols, (range.endIndex + 1) * cols).map((i) => i.id);
    if (onScreen.length === 0) return;
    const start = Math.min(...onScreen);
    const end = Math.max(...onScreen) + 1;
    const t = setTimeout(() => api.setVisible(gen, start, end), 60);
    return () => clearTimeout(t);
  }, [range?.startIndex, range?.endIndex, cols, gen, visible]);

  // ⌘A / ⌘D (Ctrl on Windows/Linux) highlight all / none; Space toggles the
  // highlighted group's checks; Enter/E opens the lightbox; P/X/U/0-5 pre-cull highlighted photos; Esc clears highlight.
  useEffect(() => {
    if (lightboxId !== null) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.metaKey || e.ctrlKey) {
        if (e.code === "KeyA") {
          e.preventDefault();
          highlightAll(visibleIds);
        } else if (e.code === "KeyD") {
          e.preventDefault();
          clearHighlight();
        }
        return;
      }
      if (e.altKey) return;
      if (e.code === "Space") {
        // Also stops Space from scrolling the grid or pressing a focused button.
        e.preventDefault();
        toggleHighlighted(visibleIds);
      } else if (e.code === "Escape") {
        clearHighlight();
      } else if (e.code === "Enter" || e.code === "KeyE") {
        const target = visibleIds.find((id) => useStore.getState().highlighted.has(id)) ?? visibleIds[0];
        if (target !== undefined) {
          e.preventDefault();
          setLightboxId(target);
        }
      } else {
        const targets = visibleIds.filter((id) => useStore.getState().highlighted.has(id));
        if (targets.length === 0) return;
        if (e.code === "KeyP") {
          e.preventDefault();
          const allPicked = targets.every((id) => items[id]?.flag === "pick");
          setPrecullMarks(targets, { flag: allPicked ? "clear" : "pick" });
        } else if (e.code === "KeyX") {
          e.preventDefault();
          const allRejected = targets.every((id) => items[id]?.flag === "reject");
          setPrecullMarks(targets, { flag: allRejected ? "clear" : "reject" });
        } else if (e.code === "KeyU") {
          e.preventDefault();
          setPrecullMarks(targets, { flag: "clear" });
        } else if (e.code === "Digit0") {
          e.preventDefault();
          setPrecullMarks(targets, { rating: 0 });
        } else if (/^Digit[1-5]$/.test(e.code)) {
          e.preventDefault();
          const n = Number(e.code.slice(5));
          const allSame = targets.every((id) => items[id]?.flag !== "reject" && items[id]?.rating === n);
          setPrecullMarks(targets, { rating: allSame ? 0 : n });
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxId, visibleIds, items, highlightAll, clearHighlight, toggleHighlighted, setPrecullMarks]);

  const FilterBtn = ({ value, label }: { value: Filter; label: string }) => (
    <button
      onClick={() => setFilter(value)}
      className={`rounded px-2.5 py-1 transition-colors ${
        filter === value ? "bg-card-active text-text-primary" : "text-text-secondary hover:text-text-primary"
      }`}
    >
      {label}
    </button>
  );

  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-4 border-b border-border-color bg-bg-secondary px-4">
        <div className="flex items-center gap-0.5 rounded-md bg-bg-primary p-0.5">
          <FilterBtn value="all" label={`All ${items.length}`} />
          <FilterBtn value="new" label={`New ${counts.fresh}`} />
          {(counts.marked > 0 || filter === "marked") && (
            <FilterBtn value="marked" label={`${labels.filterMarked} ${counts.marked}`} />
          )}
          {(counts.rejected > 0 || filter === "rejected") && (
            <FilterBtn value="rejected" label={`${labels.filterRejected} ${counts.rejected}`} />
          )}
          <FilterBtn value="duplicates" label={`Duplicates ${counts.dupes}`} />
        </div>
        <button
          onClick={() => updateSettings({ hideDuplicates: !hideDuplicates })}
          disabled={filter !== "all"}
          title={hideDuplicates ? "Show duplicates" : "Hide duplicates"}
          className={`flex items-center gap-1.5 rounded-md px-2 py-1 transition-colors disabled:opacity-30 ${
            hideDuplicates && filter === "all"
              ? "bg-card-active text-text-primary"
              : "text-text-secondary hover:text-text-primary"
          }`}
        >
          {hideDuplicates ? <EyeOff size={14} /> : <Eye size={14} />}
          {hideDuplicates ? `${counts.dupes} hidden` : "Hide duplicates"}
        </button>
        {counts.checking > 0 && !scanning && (
          <span className="flex items-center gap-1.5 text-text-secondary">
            <Loader2 size={13} className="animate-spin" /> Checking {counts.checking}
          </span>
        )}
        <div className="flex-1" />
        <div className="flex items-center gap-1 text-text-secondary">
          <select
            value={sortBy}
            onChange={(e) => updateSettings({ sortBy: e.target.value as SortBy })}
            title="Sort order"
            className="rounded-md border border-border-color bg-surface ps-2 pe-7 py-1 text-[12px] text-text-primary outline-none focus:border-text-secondary"
          >
            <option value="capture">Capture time</option>
            <option value="name">File name</option>
            <option value="folder">Folder</option>
          </select>
          <button
            onClick={() => updateSettings({ sortDesc: !sortDesc })}
            title={sortDesc ? "Descending" : "Ascending"}
            className="rounded-md p-1 hover:bg-card-active hover:text-text-primary"
          >
            {sortDesc ? <ArrowDown size={14} /> : <ArrowUp size={14} />}
          </button>
        </div>
        {highlighted.size > 1 && (
          <span
            className="rounded-full border border-[var(--app-highlight-ring)] bg-[var(--app-highlight)] px-2 py-0.5 text-[12px] whitespace-nowrap"
            title="A checkbox click (or Space) applies to all highlighted photos. Esc clears."
          >
            {highlighted.size} highlighted
          </span>
        )}
        <span className="whitespace-nowrap text-text-secondary">
          {selected.size} checked · {formatBytes(selectedBytes)}
        </span>
        <button
          className="flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border-color bg-surface px-2 py-1 text-[12px] hover:bg-card-active disabled:opacity-35"
          disabled={visibleIds.length === 0}
          onClick={() => {
            const target = visibleIds.find((id) => useStore.getState().highlighted.has(id)) ?? visibleIds[0];
            if (target !== undefined) setLightboxId(target);
          }}
          title={labels.preview}
        >
          <Maximize2 size={13} /> {labels.precullSection}
        </button>
        <button
          className="flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border-color bg-surface px-2 py-1 text-[12px] hover:bg-card-active"
          onClick={() => selectAll(visibleIds)}
          title="Check every photo shown"
        >
          <CheckSquare size={14} /> Check all
        </button>
        <button
          className="flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border-color bg-surface px-2 py-1 text-[12px] hover:bg-card-active"
          onClick={selectNone}
          title="Uncheck every photo"
        >
          <Square size={14} /> Uncheck all
        </button>
        <input
          type="range"
          min={110}
          max={340}
          value={tileSize}
          onChange={(e) => updateSettings({ tileSize: Number(e.target.value) })}
          className="w-24 accent-[var(--app-accent)]"
          title="Thumbnail size"
        />
      </header>

      {updatingMarks && <p role="status" className="px-4 py-1 text-xs">{labels.saving}</p>}
      {markError && <p role="alert" className="px-4 py-1 text-xs text-danger">{labels.error}</p>}
      {menu?.gen === gen && (
        <div ref={menuRef} className="fixed z-50 flex flex-col rounded-md border border-border-color bg-surface p-1 text-xs shadow-lg"
          onKeyDown={(e) => {
            if (e.code === "Escape") {
              e.stopPropagation();
              setMenu(null);
            }
          }}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(null); }}>
          {menu.ids.some((id) => items[id]?.files.some((file) => file.status !== "manually_imported")) &&
            <button className="rounded px-3 py-2 text-start hover:bg-card-active" onClick={() => void updateMarks(true)}>{labels.mark}</button>}
          {menu.ids.some((id) => items[id]?.files.some((file) => file.status === "manually_imported")) &&
            <button className="rounded px-3 py-2 text-start hover:bg-card-active" onClick={() => void updateMarks(false)}>{labels.clear}</button>}
        </div>
      )}
      {source && <Breadcrumb source={source} volumes={volumes} count={visible.length} />}
      <div
        ref={scrollRef}
        className="relative flex-1 overflow-y-auto"
        // A click on empty grid space clears the highlight.
        onClick={(e) => {
          const t = e.target as HTMLElement;
          if (!t.closest("[data-tile]")) clearHighlight();
        }}
      >
        {!source && (
          <Empty icon={<Images size={40} />} text="Select a card or folder on the left to see its photos." />
        )}
        {source && scanning && <Empty icon={<Loader2 size={32} className="animate-spin" />} text="Reading card…" />}
        {source && scanError && <Empty icon={<Images size={40} />} text={scanError} />}
        {source && !scanning && !scanError && items.length === 0 && (
          <Empty icon={<Images size={40} />} text="No photos found here." />
        )}
        {visible.length > 0 && (
          <div style={{ height: virt.getTotalSize() + pad * 2, position: "relative" }}>
            {virt.getVirtualItems().map((row) => (
              <div
                key={row.key}
                className="absolute left-0 flex"
                style={{ top: row.start + pad, left: pad, gap: GAP, height: cell + LABEL_H }}
              >
                {visible.slice(row.index * cols, row.index * cols + cols).map((item) => (
                  <PhotoTile key={`${gen}-${item.id}`} item={item} size={cell} visibleIds={visibleIds} onContextMenu={openMarkMenu} onOpenLightbox={setLightboxId} />
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
      {lightboxId !== null && (
        <ImportLightbox
          items={visible}
          currentId={lightboxId}
          gen={gen}
          onSelect={setLightboxId}
          onClose={() => setLightboxId(null)}
        />
      )}
    </>
  );
}

function Empty({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-text-secondary">
      {icon}
      <p className="max-w-sm text-center">{text}</p>
    </div>
  );
}

const byName = (a: ItemView, b: ItemView) => a.name.localeCompare(b.name, undefined, { numeric: true });

function sortItems(v: ItemView[], by: SortBy, desc: boolean): ItemView[] {
  const cmp =
    by === "name"
      ? byName
      : by === "folder"
        ? (a: ItemView, b: ItemView) => a.dir.localeCompare(b.dir, undefined, { numeric: true }) || byName(a, b)
        : // Capture time; the file time stands in until EXIF is read. ISO strings sort correctly.
          (a: ItemView, b: ItemView) => {
            const ta = a.capture ?? a.fileTime ?? "";
            const tb = b.capture ?? b.fileTime ?? "";
            return ta < tb ? -1 : ta > tb ? 1 : byName(a, b);
          };
  v.sort(desc ? (a, b) => cmp(b, a) : cmp);
  return v;
}

/** `OM SYSTEM › DCIM › 100OMSYS › _Selected` */
function Breadcrumb({ source, volumes, count }: { source: string; volumes: Volume[]; count: number }) {
  const vol = volumes
    .filter((v) => source === v.mountPoint || source.startsWith(v.mountPoint + "/"))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
  const parts = vol
    ? [vol.name, ...source.slice(vol.mountPoint.length).split(/[\\/]/).filter(Boolean)]
    : source.split(/[\\/]/).filter(Boolean).slice(-3);
  return (
    <div className="flex h-7 shrink-0 items-center gap-1 border-b border-border-color bg-bg-primary px-4 text-[11px] text-text-secondary">
      {parts.map((p, i) => (
        <span key={i} className="flex items-center gap-1">
          {i > 0 && <ChevronRight size={11} />}
          <span className={i === parts.length - 1 ? "text-text-primary" : ""}>{p}</span>
        </span>
      ))}
      <span className="ml-2">· {count.toLocaleString()} shown</span>
    </div>
  );
}
