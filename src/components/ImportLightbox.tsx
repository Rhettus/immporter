import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Ban, Check, ChevronLeft, ChevronRight, Flag, Loader2, Maximize2, Minimize2, SkipForward, Star, X } from "lucide-react";
import { ItemView, mediaUrl, previewUrl, thumbUrl } from "../api";
import { ImportLabelsContext } from "../importLabels";
import { zoomForNewSize } from "../lightbox";
import { selectable, useStore } from "../store";

interface Props {
  items: ItemView[];
  currentId: number;
  gen: number;
  onSelect: (id: number) => void;
  onClose: () => void;
}

type DecodedPreview = { img: HTMLImageElement; w: number; h: number };
type ZoomAnchor = { ix: number; iy: number; sx: number; sy: number } | null;

const MAX_CACHE = 9;
const PAN_SLOP = 4;
const ZOOM_MAX = 4;
const ZOOM_OUT = 0.5;

function drawImageToCanvas(canvas: HTMLCanvasElement, img: HTMLImageElement, w: number, h: number) {
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(img, 0, 0, w, h);
}

/** Scale that fits a `w x h` physical-pixel image cleanly inside `box` (fills the viewport on HiDPI displays). */
function fitScale(box: HTMLElement | null, w: number, h: number): number {
  if (!box || w <= 0 || h <= 0) return 1;
  const dpr = window.devicePixelRatio || 1;
  const pad = 24;
  const availW = Math.max(1, box.clientWidth - pad);
  const availH = Math.max(1, box.clientHeight - pad);
  const cssW = w / dpr;
  const cssH = h / dpr;
  return Math.min(availW / Math.max(1, cssW), availH / Math.max(1, cssH));
}

function toggleZoomTarget(fit: number): number {
  // Match Immage's culling lightbox: toggle to 100% when Fit is zoomed out,
  // or 2x Fit when a smaller embedded preview already fits at >= 95% on HiDPI.
  return fit < 0.95 ? 1 : Math.min(ZOOM_MAX, fit * 2);
}

function zoomToSliderPos(z: number, fit: number): number {
  if (z >= fit) return fit >= ZOOM_MAX ? 0 : (1000 * Math.log(z / fit)) / Math.log(ZOOM_MAX / fit);
  return Math.max(-1000, (1000 * Math.log(z / fit)) / Math.log(ZOOM_OUT));
}

function sliderPosToZoom(p: number, fit: number): number | null {
  if (Math.abs(p) < 25) return null;
  if (p <= -1000) return fit * ZOOM_OUT;
  return p > 0 ? fit * (ZOOM_MAX / fit) ** (p / 1000) : fit * ZOOM_OUT ** (p / 1000);
}

function formatCapture(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ImportLightbox({ items, currentId, gen, onSelect, onClose }: Props) {
  const labels = useContext(ImportLabelsContext);
  const selected = useStore((s) => s.selected);
  const settings = useStore((s) => s.settings);
  const toggleCheck = useStore((s) => s.toggleCheck);
  const setPrecullMarks = useStore((s) => s.setPrecullMarks);

  const idx = items.findIndex((i) => i.id === currentId);
  const item = idx >= 0 ? items[idx] : null;
  const prevItem = idx > 0 ? items[idx - 1] : null;
  const nextItem = idx >= 0 && idx < items.length - 1 ? items[idx + 1] : null;

  const [autoAdvance, setAutoAdvance] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [zoom, setZoom] = useState<number | null>(null);
  const [panning, setPanning] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [canvasSize, setCanvasSize] = useState<{ w: number; h: number } | null>(null);
  const [boxTick, setBoxTick] = useState(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const zoomAnchor = useRef<ZoomAnchor>(null);
  /** Long edge of the last picture shown, in its own pixels; 0 before the first. The
   * zoom and position carry over from photo to photo, so this outlives each of them. */
  const shownEdge = useRef(0);
  /** The point of the picture in the middle of the view, as fractions of its size. */
  const center = useRef({ ix: 0.5, iy: 0.5 });
  const panClick = useRef(false);
  const cacheRef = useRef<Map<number, DecodedPreview>>(new Map());
  const inflightRef = useRef<Map<number, Promise<DecodedPreview | null>>>(new Map());

  // Clear cached images on unmount or scan generation change.
  useEffect(() => {
    return () => {
      cacheRef.current.clear();
      inflightRef.current.clear();
    };
  }, [gen]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let pw = el.clientWidth;
    let ph = el.clientHeight;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== pw || el.clientHeight !== ph) {
        pw = el.clientWidth;
        ph = el.clientHeight;
        setBoxTick((n) => n + 1);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fullscreen]);

  const cachePut = useCallback((id: number, entry: DecodedPreview) => {
    const cache = cacheRef.current;
    cache.delete(id);
    cache.set(id, entry);
    while (cache.size > MAX_CACHE) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }, []);

  const loadFullPreview = useCallback(
    (target: ItemView): Promise<DecodedPreview | null> => {
      if (target.kind === "video") return Promise.resolve(null);
      const existing = cacheRef.current.get(target.id);
      if (existing) {
        cacheRef.current.delete(target.id);
        cacheRef.current.set(target.id, existing);
        return Promise.resolve(existing);
      }
      const pending = inflightRef.current.get(target.id);
      if (pending) return pending;

      // Load via Image (img-src) rather than fetch() because WebKitGTK does not register
      // custom URI schemes as CORS-enabled. EXIF orientation is applied natively by the browser.
      const task = new Promise<DecodedPreview | null>((resolve) => {
        const img = new Image();
        img.decoding = "async";
        img.onload = () => {
          inflightRef.current.delete(target.id);
          if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
            resolve(null);
            return;
          }
          const entry: DecodedPreview = { img, w: img.naturalWidth, h: img.naturalHeight };
          cachePut(target.id, entry);
          resolve(entry);
        };
        img.onerror = () => {
          inflightRef.current.delete(target.id);
          resolve(null);
        };
        img.src = previewUrl(gen, target.id);
      });
      inflightRef.current.set(target.id, task);
      return task;
    },
    [gen, cachePut],
  );

  /** Holds the middle of the view where it is while the picture changes size. */
  const centerAnchor = useCallback((): ZoomAnchor => {
    const el = viewportRef.current;
    if (!el) return null;
    return { ...center.current, sx: el.clientWidth / 2, sy: el.clientHeight / 2 };
  }, []);

  const readCenter = useCallback(() => {
    const box = viewportRef.current?.getBoundingClientRect();
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!box || !rect || !rect.width || !rect.height) return;
    center.current = {
      ix: Math.max(0, Math.min(1, (box.left + box.width / 2 - rect.left) / rect.width)),
      iy: Math.max(0, Math.min(1, (box.top + box.height / 2 - rect.top) / rect.height)),
    };
  }, []);

  // Load the current photo. Keyed on the photo, not on its list entry: the list is
  // rebuilt on every scan update and mark, which must not reset the zoom.
  const itemId = item?.id ?? null;
  const isVideo = item?.kind === "video";
  const itemRef = useRef(item);
  itemRef.current = item;
  useEffect(() => {
    const item = itemRef.current;
    if (!item || item.kind === "video") {
      setLoading(false);
      setFailed(false);
      setCanvasSize(null);
      return;
    }
    let stale = false;
    setFailed(false);

    const paint = (entry: DecodedPreview, placeholder = false) => {
      const cv = canvasRef.current;
      if (!cv) return;
      zoomAnchor.current = centerAnchor();
      drawImageToCanvas(cv, entry.img, entry.w, entry.h);
      // A placeholder stands in at the size of the picture before it, most likely this one's too.
      const old = shownEdge.current;
      const edge = Math.max(entry.w, entry.h);
      const grow = placeholder && old > 0 ? old / edge : 1;
      shownEdge.current = edge * grow;
      setZoom((z) => zoomForNewSize(z, old, edge * grow));
      setCanvasSize({ w: entry.w * grow, h: entry.h * grow });
    };

    const cached = cacheRef.current.get(item.id);
    if (cached) {
      paint(cached);
      setLoading(false);
    } else {
      setLoading(true);
      let paintedThumb = false;
      if (item.thumb) {
        const img = new Image();
        img.onload = () => {
          if (stale || cacheRef.current.has(item.id)) return;
          if (canvasRef.current && img.naturalWidth > 0 && img.naturalHeight > 0) {
            paint({ img, w: img.naturalWidth, h: img.naturalHeight }, true);
            paintedThumb = true;
          }
        };
        img.src = thumbUrl(item.thumb);
      } else {
        // Never leave the photo before this one on show under this one's name.
        const cv = canvasRef.current;
        cv?.getContext("2d")?.clearRect(0, 0, cv.width, cv.height);
      }
      loadFullPreview(item).then((entry) => {
        if (stale) return;
        setLoading(false);
        if (entry) {
          paint(entry);
        } else if (!paintedThumb) {
          setFailed(true);
        }
      });
    }

    return () => {
      stale = true;
    };
  }, [itemId, isVideo, gen, loadFullPreview, centerAnchor]);

  // Read-ahead 3 forward + 1 backward in the background.
  useEffect(() => {
    if (itemId === null) return;
    const neighbors = [idx + 1, idx + 2, idx + 3, idx - 1]
      .filter((n) => n >= 0 && n < items.length)
      .map((n) => items[n]);
    for (const n of neighbors) {
      if (n.kind !== "video" && !cacheRef.current.has(n.id)) {
        void loadFullPreview(n);
      }
    }
  }, [itemId, idx, items, loadFullPreview]);

  const currentFit = useCallback(() => {
    return canvasSize ? fitScale(viewportRef.current, canvasSize.w, canvasSize.h) : 1;
  }, [canvasSize]);

  // Apply zoom and scroll anchor to the canvas.
  useLayoutEffect(() => {
    const el = viewportRef.current;
    const cv = canvasRef.current;
    if (!el || !cv || !canvasSize) return;
    const dpr = window.devicePixelRatio || 1;
    const scale = zoom ?? fitScale(el, canvasSize.w, canvasSize.h);
    const pw = (canvasSize.w / dpr) * scale;
    const ph = (canvasSize.h / dpr) * scale;
    cv.style.width = `${pw}px`;
    cv.style.height = `${ph}px`;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (zoom !== null && anchor) {
      const box = el.getBoundingClientRect();
      const rect = cv.getBoundingClientRect();
      el.scrollLeft += rect.left + pw * anchor.ix - (box.left + anchor.sx);
      el.scrollTop += rect.top + ph * anchor.iy - (box.top + anchor.sy);
    } else if (zoom === null) {
      el.scrollLeft = 0;
      el.scrollTop = 0;
    }
    readCenter();
  }, [zoom, canvasSize, boxTick, fullscreen, readCenter]);

  // Wheel zoom anchored under pointer.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || item?.kind === "video") return;
    const onWheel = (e: WheelEvent) => {
      if (!canvasSize) return;
      e.preventDefault();
      const fit = fitScale(el, canvasSize.w, canvasSize.h);
      const cur = zoom ?? fit;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const next = Math.max(fit * ZOOM_OUT, Math.min(ZOOM_MAX, cur * factor));
      const rect = canvasRef.current?.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      if (rect && rect.width && rect.height) {
        zoomAnchor.current = {
          ix: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
          iy: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
          sx: e.clientX - box.left,
          sy: e.clientY - box.top,
        };
      }
      setZoom(Math.abs(next - fit) / Math.max(fit, 0.01) < 0.03 ? null : next);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoom, canvasSize, item?.kind]);

  const toggleZoom = useCallback(() => {
    if (item?.kind === "video") return;
    zoomAnchor.current = centerAnchor();
    setZoom((z) => (z === null ? toggleZoomTarget(currentFit()) : null));
  }, [item?.kind, currentFit, centerAnchor]);

  const stepIfAuto = useCallback(() => {
    if (autoAdvance && nextItem) onSelect(nextItem.id);
  }, [autoAdvance, nextItem, onSelect]);

  const togglePick = useCallback(() => {
    if (!item) return;
    setPrecullMarks([item.id], { flag: item.flag === "pick" ? "clear" : "pick" });
    if (item.flag !== "pick") stepIfAuto();
  }, [item, setPrecullMarks, stepIfAuto]);

  const toggleReject = useCallback(() => {
    if (!item) return;
    setPrecullMarks([item.id], { flag: item.flag === "reject" ? "clear" : "reject" });
    if (item.flag !== "reject") stepIfAuto();
  }, [item, setPrecullMarks, stepIfAuto]);

  const clearFlag = useCallback(() => {
    if (!item) return;
    setPrecullMarks([item.id], { flag: "clear" });
  }, [item, setPrecullMarks]);

  const applyStars = useCallback(
    (n: number) => {
      if (!item) return;
      const next = item.flag !== "reject" && item.rating === n ? 0 : n;
      setPrecullMarks([item.id], { rating: next });
      if (next > 0) stepIfAuto();
    },
    [item, setPrecullMarks, stepIfAuto],
  );

  // Keyboard shortcuts (matched by e.code for layout independence, same as GridCulling.tsx).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      switch (e.code) {
        case "Escape":
          e.preventDefault();
          e.stopPropagation();
          onClose();
          break;
        case "ArrowLeft":
          e.preventDefault();
          if (prevItem) onSelect(prevItem.id);
          break;
        case "ArrowRight":
          e.preventDefault();
          if (nextItem) onSelect(nextItem.id);
          break;
        case "KeyP":
          e.preventDefault();
          togglePick();
          break;
        case "KeyX":
          e.preventDefault();
          toggleReject();
          break;
        case "KeyU":
          e.preventDefault();
          clearFlag();
          break;
        case "Digit0":
          e.preventDefault();
          if (item) setPrecullMarks([item.id], { rating: 0 });
          break;
        case "Digit1":
        case "Digit2":
        case "Digit3":
        case "Digit4":
        case "Digit5":
          e.preventDefault();
          applyStars(Number(e.code.slice(5)));
          break;
        case "KeyZ":
          e.preventDefault();
          toggleZoom();
          break;
        case "KeyA":
          e.preventDefault();
          setAutoAdvance((v) => !v);
          break;
        case "KeyF":
          e.preventDefault();
          setFullscreen((v) => !v);
          break;
        case "KeyS":
        case "Space":
          e.preventDefault();
          e.stopPropagation();
          if (item) toggleCheck(item.id, items.map((i) => i.id));
          break;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [item, items, prevItem, nextItem, onClose, onSelect, togglePick, toggleReject, clearFlag, applyStars, setPrecullMarks, toggleCheck, toggleZoom]);

  if (!item) return null;

  const isSelected = selected.has(item.id);
  const canSelect = selectable(item, settings);
  const exts = item.files.map((f) => f.name.split(".").pop()?.toUpperCase()).join("+");
  const fit = currentFit();
  const sliderPos = zoom === null ? 0 : Math.round(zoomToSliderPos(zoom, fit));
  const zoomLabel = zoom === null ? labels.fit : `${Math.round(zoom * 100)}%`;

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/85 text-white select-none ${fullscreen ? "p-0" : "p-6"}`}
      role="dialog"
      aria-modal="true"
      aria-label={item.name}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`relative flex h-full w-full flex-col overflow-hidden bg-bg-primary ${fullscreen ? "" : "rounded-lg border border-border-color shadow-2xl"}`}>
        {/* Top toolbar — matches GridCulling.tsx (.culling-toolbar): info left, Auto-advance / Fullscreen / Close right */}
        <div className="flex h-11 shrink-0 items-center gap-3 border-b border-border-color bg-bg-secondary px-3 text-[12px] text-text-primary">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate font-medium">{item.name}</span>
            <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-text-secondary">
              {exts}
            </span>
            <span className="tabular-nums text-text-secondary">
              {idx + 1} / {items.length}
            </span>
            {item.camera && <span className="hidden truncate text-text-secondary sm:inline">· {item.camera}</span>}
            {item.capture && <span className="hidden text-text-secondary md:inline">· {formatCapture(item.capture)}</span>}
          </div>
          <div className="flex-1" />
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setAutoAdvance((v) => !v)}
              aria-pressed={autoAdvance}
              aria-label={labels.autoAdvance}
              title={labels.autoAdvance}
              className={`rounded-md p-1.5 transition-colors ${
                autoAdvance ? "bg-card-active text-accent" : "text-text-secondary hover:bg-card-active hover:text-text-primary"
              }`}
            >
              <SkipForward size={16} />
            </button>
            <button
              type="button"
              onClick={() => setFullscreen((v) => !v)}
              aria-pressed={fullscreen}
              title={fullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"}
              className="rounded-md p-1.5 text-text-secondary transition-colors hover:bg-card-active hover:text-text-primary"
            >
              {fullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
            <button
              type="button"
              onClick={onClose}
              title={labels.close}
              aria-label={labels.close}
              className="rounded-md p-1.5 text-text-secondary transition-colors hover:bg-card-active hover:text-text-primary"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Main viewport */}
        <div className="relative flex min-h-0 flex-1 items-center justify-center bg-black/90">
          <button
            type="button"
            disabled={!prevItem}
            onClick={() => prevItem && onSelect(prevItem.id)}
            title={labels.previous}
            aria-label={labels.previous}
            className="absolute left-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/55 p-2 text-white/85 transition-colors hover:bg-black/80 disabled:opacity-25"
          >
            <ChevronLeft size={22} />
          </button>

          {item.kind === "video" ? (
            <div className="flex h-full w-full items-center justify-center p-6">
              <video key={item.id} src={mediaUrl(gen, item.id)} controls className="max-h-full max-w-full rounded" />
            </div>
          ) : (
            <div
              ref={viewportRef}
              onScroll={readCenter}
              title={labels.zoomHint}
              className="h-full w-full overflow-auto"
              style={{ cursor: zoom !== null ? (panning ? "grabbing" : "grab") : "zoom-in" }}
              onClick={(e) => {
                if (panClick.current) {
                  panClick.current = false;
                  return;
                }
                if (e.detail !== 1 || !canvasSize) return;
                const rect = canvasRef.current?.getBoundingClientRect();
                const box = e.currentTarget.getBoundingClientRect();
                if (rect && rect.width && rect.height) {
                  zoomAnchor.current = {
                    ix: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
                    iy: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
                    sx: e.clientX - box.left,
                    sy: e.clientY - box.top,
                  };
                }
                setZoom((z) => (z === null ? toggleZoomTarget(currentFit()) : null));
              }}
              onPointerDown={(e) => {
                panClick.current = false;
                if (zoom === null || e.button !== 0) return;
                const el = e.currentTarget;
                el.setPointerCapture(e.pointerId);
                const startX = e.clientX;
                const startY = e.clientY;
                const startLeft = el.scrollLeft;
                const startTop = el.scrollTop;
                const move = (ev: PointerEvent) => {
                  if (!panClick.current && Math.hypot(ev.clientX - startX, ev.clientY - startY) < PAN_SLOP) return;
                  panClick.current = true;
                  setPanning(true);
                  el.scrollLeft = startLeft + startX - ev.clientX;
                  el.scrollTop = startTop + startY - ev.clientY;
                };
                const end = () => {
                  setPanning(false);
                  el.removeEventListener("pointermove", move);
                  el.removeEventListener("pointerup", end);
                  el.removeEventListener("pointercancel", end);
                  el.removeEventListener("lostpointercapture", end);
                };
                el.addEventListener("pointermove", move);
                el.addEventListener("pointerup", end);
                el.addEventListener("pointercancel", end);
                el.addEventListener("lostpointercapture", end);
              }}
            >
              <div className="grid min-h-full min-w-full place-items-center p-3">
                {failed && <p className="text-sm text-white/60">{labels.previewFailed}</p>}
                <canvas ref={canvasRef} className={failed ? "hidden" : "block max-w-none shrink-0"} />
              </div>
            </div>
          )}

          <button
            type="button"
            disabled={!nextItem}
            onClick={() => nextItem && onSelect(nextItem.id)}
            title={labels.next}
            aria-label={labels.next}
            className="absolute right-3 top-1/2 z-10 -translate-y-1/2 rounded-full bg-black/55 p-2 text-white/85 transition-colors hover:bg-black/80 disabled:opacity-25"
          >
            <ChevronRight size={22} />
          </button>
        </div>

        {/* Bottom bar — matches GridCulling.tsx (.culling-bottom-bar): Reject + 1-5 Stars + Pick left, ZoomBar center, Status + Import right */}
        <div className="grid h-12 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-3 border-t border-border-color bg-bg-secondary px-3 text-[12px] text-text-primary">
          {/* Left: Reject, 1-5 Stars, Pick (same order as GridCulling.tsx) */}
          <div className="flex items-center gap-1.5">
            <div className="flex items-center gap-0.5" role="group" aria-label="Rating">
              <button
                type="button"
                onClick={toggleReject}
                aria-pressed={item.flag === "reject"}
                title={labels.reject}
                className={`rounded-md p-1.5 transition-colors ${
                  item.flag === "reject" ? "bg-red-600/85 text-white" : "text-text-secondary hover:bg-card-active hover:text-text-primary"
                }`}
              >
                <Ban size={15} />
              </button>
              {[1, 2, 3, 4, 5].map((n) => {
                const filled = item.flag !== "reject" && item.rating >= n;
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => applyStars(n)}
                    aria-pressed={filled}
                    title={labels.stars(n)}
                    className="rounded p-1 text-text-secondary hover:bg-card-active hover:text-amber-400"
                  >
                    <Star size={15} className={filled ? "fill-amber-400 text-amber-400" : ""} />
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={togglePick}
              aria-pressed={item.flag === "pick"}
              title={labels.pick}
              className={`rounded-md p-1.5 transition-colors ${
                item.flag === "pick" ? "bg-emerald-600/85 text-white" : "text-text-secondary hover:bg-card-active hover:text-text-primary"
              }`}
            >
              <Flag size={15} />
            </button>
          </div>

          {/* Center: ZoomBar (same slider + Fit/% readout as Toolbar.tsx) */}
          {item.kind !== "video" ? (
            <div className="flex items-center gap-2" title={labels.zoomHint} onDoubleClick={toggleZoom}>
              <input
                type="range"
                min={-1000}
                max={1000}
                step={1}
                value={sliderPos}
                aria-label={labels.zoomHint}
                onChange={(e) => {
                  zoomAnchor.current = centerAnchor();
                  setZoom(sliderPosToZoom(Number(e.target.value), currentFit()));
                }}
                className="w-28 accent-[var(--app-accent)]"
              />
              <button
                type="button"
                onClick={toggleZoom}
                className="min-w-[44px] rounded px-1.5 py-0.5 text-center tabular-nums text-text-secondary hover:bg-card-active hover:text-text-primary"
              >
                {zoomLabel}
              </button>
            </div>
          ) : (
            <div />
          )}

          {/* Right: Status + Import checkbox */}
          <div className="flex items-center justify-end gap-2">
            {loading && (
              <span className="flex items-center gap-1.5 text-text-secondary" role="status">
                <Loader2 size={13} className="animate-spin" />
                {labels.loadingPreview}
              </span>
            )}
            {canSelect && (
              <button
                type="button"
                onClick={() => toggleCheck(item.id, items.map((i) => i.id))}
                aria-pressed={isSelected}
                title={labels.includeInImport}
                className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 transition-colors ${
                  isSelected
                    ? "border-accent bg-accent text-button-text"
                    : "border-border-color bg-surface text-text-primary hover:bg-card-active"
                }`}
              >
                <Check size={13} strokeWidth={3} />
                <span>{labels.includeInImport}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
