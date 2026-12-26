import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, CheckSquare, ChevronRight, Eye, EyeOff, Images, Loader2, Maximize2, Square } from "lucide-react";
import { formatBytes, formatNumber } from "../format";
import { errorText } from "../importTexts";
import { api, ItemView, SortBy, Volume } from "../api";
import { Filter, useStore } from "../store";
import { ImportLabelsContext } from "../importLabels";
import { photoToShow } from "../lightbox";
import ImportLightbox from "./ImportLightbox";
import PhotoTile from "./PhotoTile";

const GAP = 6;
/** The tile's name row above the photo and its date row below. */
const LABEL_H = 42;

export default function PhotoGrid() {
  const labels = useContext(ImportLabelsContext);
  const { text } = labels;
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

  const pad = 6;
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

  const filters: [Filter, string, number][] = [
    ["all", text("all"), items.length],
    ["new", text("new"), counts.fresh],
    ...(counts.marked > 0 || filter === "marked" ? [["marked", labels.filterMarked, counts.marked] as [Filter, string, number]] : []),
    ...(counts.rejected > 0 || filter === "rejected" ? [["rejected", labels.filterRejected, counts.rejected] as [Filter, string, number]] : []),
    ["duplicates", text("duplicates"), counts.dupes],
  ];

  return (
    <>
      <header className="im-topbar">
        <div className="im-segmented" role="group" aria-label={text("show")}>
          {filters.map(([value, label, count]) => (
            <button key={value} type="button" aria-pressed={filter === value} className={filter === value ? "active" : ""} onClick={() => setFilter(value)}>
              {label} <span className="count">{formatNumber(count)}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => updateSettings({ hideDuplicates: !hideDuplicates })}
          disabled={filter !== "all"}
          aria-pressed={hideDuplicates}
          aria-label={text(hideDuplicates ? "showDuplicates" : "hideDuplicates")}
          title={hideDuplicates ? text("showDuplicatesCount", { count: formatNumber(counts.dupes) }) : text("hideDuplicates")}
          className={`im-tool ${hideDuplicates && filter === "all" ? "pressed" : ""}`}
        >
          {hideDuplicates ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
        {counts.checking > 0 && !scanning && (
          <span className="flex items-center gap-1.5 whitespace-nowrap text-[12px] text-text-secondary">
            <Loader2 size={13} className="animate-spin" /> {text("checkingCount", { count: formatNumber(counts.checking) })}
          </span>
        )}
        <div className="ms-auto flex items-center gap-1">
          <select
            value={sortBy}
            onChange={(e) => updateSettings({ sortBy: e.target.value as SortBy })}
            title={text("sortOrder")}
            aria-label={text("sortOrder")}
            className="im-field w-auto"
          >
            <option value="capture">{text("sortCapture")}</option>
            <option value="name">{text("sortName")}</option>
            <option value="folder">{text("sortFolder")}</option>
          </select>
          <button
            type="button"
            onClick={() => updateSettings({ sortDesc: !sortDesc })}
            aria-label={text(sortDesc ? "descending" : "ascending")}
            title={text(sortDesc ? "descending" : "ascending")}
            className="im-tool"
          >
            {sortDesc ? <ArrowDown size={16} /> : <ArrowUp size={16} />}
          </button>
          <button
            type="button"
            className="im-btn ms-1"
            disabled={visibleIds.length === 0}
            onClick={() => {
              const target = visibleIds.find((id) => useStore.getState().highlighted.has(id)) ?? visibleIds[0];
              if (target !== undefined) setLightboxId(target);
            }}
            title={labels.preview}
          >
            <Maximize2 size={14} /> {labels.precullSection}
          </button>
        </div>
      </header>

      {updatingMarks && <p role="status" className="px-4 py-1 text-xs">{labels.saving}</p>}
      {markError && <p role="alert" className="px-4 py-1 text-xs text-danger">{labels.error}</p>}
      {menu?.gen === gen && (
        <div ref={menuRef} className="im-menu fixed z-50"
          onKeyDown={(e) => {
            if (e.code === "Escape") {
              e.stopPropagation();
              setMenu(null);
            }
          }}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setMenu(null); }}>
          {menu.ids.some((id) => items[id]?.files.some((file) => file.status !== "manually_imported")) &&
            <button type="button" onClick={() => void updateMarks(true)}>{labels.mark}</button>}
          {menu.ids.some((id) => items[id]?.files.some((file) => file.status === "manually_imported")) &&
            <button type="button" onClick={() => void updateMarks(false)}>{labels.clear}</button>}
        </div>
      )}
      {source && <Breadcrumb source={source} volumes={volumes} count={visible.length} />}
      <div
        ref={scrollRef}
        className="im-grid"
        // A click on empty grid space clears the highlight.
        onClick={(e) => {
          const t = e.target as HTMLElement;
          if (!t.closest("[data-tile]")) clearHighlight();
        }}
      >
        {!source && (
          <Empty icon={<Images size={40} />} text={text("noSource")} />
        )}
        {source && scanning && <Empty icon={<Loader2 size={32} className="animate-spin" />} text={text("reading")} />}
        {source && scanError && <Empty icon={<Images size={40} />} text={errorText(text, scanError)} />}
        {source && !scanning && !scanError && items.length === 0 && (
          <Empty icon={<Images size={40} />} text={text("noPhotos")} />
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
      <footer className="im-toolbar">
        <div className="flex min-w-0 items-center gap-1">
          <span className="truncate pe-2 tabular-nums">
            {text("checked", { n: selected.size, count: formatNumber(selected.size) })} · {formatBytes(selectedBytes)}
          </span>
          <button type="button" className="im-tool" onClick={() => selectAll(visibleIds)} aria-label={text("checkAll")} title={text("checkAllHint")}>
            <CheckSquare size={16} />
          </button>
          <button type="button" className="im-tool" onClick={selectNone} aria-label={text("uncheckAll")} title={text("uncheckAllHint")}>
            <Square size={16} />
          </button>
        </div>
        <input
          type="range"
          min={110}
          max={340}
          value={tileSize}
          onChange={(e) => updateSettings({ tileSize: Number(e.target.value) })}
          className="im-range w-28"
          aria-label={text("thumbSize")}
          title={text("thumbSize")}
        />
        <div className="flex min-w-0 justify-end">
          {highlighted.size > 1 && (
            <span className="truncate" title={text("highlightedHint")}>
              {text("highlighted", { n: highlighted.size, count: formatNumber(highlighted.size) })}
            </span>
          )}
        </div>
      </footer>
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
  const { text } = useContext(ImportLabelsContext);
  const vol = volumes
    .filter((v) => source === v.mountPoint || source.startsWith(v.mountPoint + "/"))
    .sort((a, b) => b.mountPoint.length - a.mountPoint.length)[0];
  const parts = vol
    ? [vol.name, ...source.slice(vol.mountPoint.length).split(/[\\/]/).filter(Boolean)]
    : source.split(/[\\/]/).filter(Boolean).slice(-3);
  return (
    <div className="flex shrink-0 items-center gap-1 px-4 pb-2 text-[12px] text-text-secondary">
      {parts.map((p, i) => (
        <span key={i} className="flex items-center gap-1">
          {i > 0 && <ChevronRight size={12} className="rtl:rotate-180" />}
          <span className={i === parts.length - 1 ? "text-text-primary" : ""}>{p}</span>
        </span>
      ))}
      <span className="ms-1 text-text-tertiary">· {text("shown", { n: count, count: formatNumber(count) })}</span>
    </div>
  );
}
