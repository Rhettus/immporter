import { memo, useContext, type MouseEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AlertTriangle, Ban, Check, CircleAlert, Clock, Cloud, Copy, Film, Flag, ImageOff, Loader2, Maximize2, Play, Star, Trash2 } from "lucide-react";
import { formatClipLength, ItemView, resolutionLabel, thumbUrl } from "../api";
import { ImportLabelsContext } from "../importLabels";
import { selectable, useStore } from "../store";

interface Props {
  item: ItemView;
  size: number;
  visibleIds: number[];
  onContextMenu: (event: MouseEvent<HTMLDivElement>, item: ItemView) => void;
  onOpenLightbox: (id: number) => void;
}

/** Padding of the highlighted cell around the photo; the negative margin keeps the grid layout unchanged. */
const HL_PAD = 3;

function formatCapture(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function PhotoTile({ item, size, visibleIds, onContextMenu, onOpenLightbox }: Props) {
  const labels = useContext(ImportLabelsContext);
  const isSelected = useStore((s) => s.selected.has(item.id));
  const isHighlighted = useStore((s) => s.highlighted.has(item.id));
  const policy = useStore((s) => s.settings);
  const outcome = useStore((s) => s.outcomes.get(item.id));
  const highlight = useStore((s) => s.highlight);
  const toggleCheck = useStore((s) => s.toggleCheck);
  const immichUrl = useStore((s) => s.immich?.url);
  const canSelect = selectable(item, policy);
  const dimmed =
    item.flag === "reject" ||
    item.status === "manually_imported" ||
    item.status === "in_destination" ||
    item.status === "checking" ||
    item.status === "checking_immich" ||
    ((item.status === "duplicate" || item.status === "in_immich" || item.status === "deleted") && !canSelect);
  const immichMatch = item.files.find((f) => f.immich)?.immich ?? null;

  const exts = item.files.map((f) => f.name.split(".").pop()?.toUpperCase()).join("+");
  const existing = item.files.find((f) => f.existing)?.existing;
  const title = [
    `${item.dir ? item.dir + "/" : ""}${item.name}`,
    item.camera,
    item.status === "in_destination" && existing ? `Already in destination: ${existing}` : null,
    item.status === "duplicate" && existing ? `Previously imported to: ${existing}` : null,
    item.status === "deleted"
      ? `Imported before${existing ? ` to ${existing}` : ""}, but that copy is gone and it isn't in your library or Immich. Probably deleted on purpose; turn on "Import previously deleted" to bring it back.`
      : null,
    item.status === "in_immich" && immichMatch
      ? `In Immich: ${immichMatch.originalPath}\nMatched by ${immichMatch.verified ? "file contents (SHA-1)" : "name, size and capture time"}\nDouble-click to open in Immich`
      : null,
    item.status !== "in_immich" && immichMatch
      ? `Also in Immich: ${immichMatch.originalPath}\nDouble-click to open in Immich`
      : null,
    ...(["duplicate", "in_immich", "in_destination"].includes(item.status)
      ? item.files
          .filter((f) => f.status === "new")
          .map((f) => `${f.name} differs from the library copy (e.g. edit metadata written into it); the RAW is already there, so it is skipped`)
      : []),
    outcome?.error,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      className={`flex flex-col rounded-lg transition-colors ${
        isHighlighted ? "bg-[var(--app-highlight)] shadow-[0_0_0_1px_var(--app-highlight-ring)]" : ""
      }`}
      style={{ width: size + HL_PAD * 2, margin: -HL_PAD, padding: HL_PAD }}
      data-tile
      onContextMenu={(e) => onContextMenu(e, item)}
      title={title}
      onClick={(e) =>
        highlight(item.id, e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "add" : "single", visibleIds)
      }
      onDoubleClick={() => onOpenLightbox(item.id)}
    >
      <div
        className={`group relative overflow-hidden rounded-md bg-surface transition-all ${
          isSelected ? "ring-2 ring-accent" : "ring-1 ring-border-color"
        } cursor-pointer`}
        style={{ width: size, height: size }}
      >
        {item.thumb ? (
          <img
            src={thumbUrl(item.thumb)}
            draggable={false}
            loading="lazy"
            decoding="async"
            className={`h-full w-full object-contain transition-opacity ${dimmed ? "opacity-35" : ""}`}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-text-secondary">
            {item.thumbFailed ? (
              item.kind === "video" ? <Film size={26} /> : <ImageOff size={22} />
            ) : (
              <Loader2 size={18} className="animate-spin opacity-50" />
            )}
          </div>
        )}

        {canSelect && (
          <button
            title={isHighlighted ? "Check or uncheck all highlighted photos" : isSelected ? "Don't import" : "Import"}
            onClick={(e) => {
              e.stopPropagation();
              toggleCheck(item.id, visibleIds);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className={`absolute left-2 top-2 flex h-[22px] w-[22px] items-center justify-center rounded-[5px] border-[1.5px] ${
              isSelected
                ? "border-accent bg-accent text-button-text"
                : "border-white/80 bg-black/45 hover:bg-black/70"
            }`}
          >
            {isSelected && <Check size={14} strokeWidth={3.5} />}
          </button>
        )}

        <div className="absolute right-2 top-2 flex items-center gap-1">
          {item.flag === "pick" && (
            <span title={labels.pick} className="flex items-center rounded bg-emerald-600/90 p-1 text-white">
              <Flag size={10} fill="currentColor" />
            </span>
          )}
          {item.flag === "reject" && (
            <span title={labels.reject} className="flex items-center rounded bg-red-600/90 p-1 text-white">
              <Ban size={10} />
            </span>
          )}
          {item.flag !== "reject" && item.rating > 0 && (
            <span
              title={labels.stars(item.rating)}
              className="flex items-center gap-0.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold text-amber-400"
            >
              <Star size={9} fill="currentColor" />
              {item.rating}
            </span>
          )}
          {item.status === "manually_imported" && <Badge icon={<Check size={11} />} text={labels.marked} />}
          {item.status === "in_destination" && <Badge icon={<Copy size={11} />} text="In library" />}
          {item.status === "duplicate" && <Badge icon={<Copy size={11} />} text="Imported" />}
          {item.status === "deleted" && <Badge icon={<Trash2 size={11} />} text="Deleted" />}
          {item.status !== "in_immich" && immichMatch && (
            <button
              type="button"
              title="Open in Immich"
              onClick={(e) => {
                e.stopPropagation();
                if (immichUrl) openUrl(`${immichUrl.replace(/\/+$/, "")}/photos/${immichMatch.assetId}`);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              className="flex items-center rounded bg-black/70 px-1.5 py-0.5 text-white hover:bg-black/90"
            >
              <Cloud size={11} />
            </button>
          )}
          {item.status === "checking" && <Badge icon={<Loader2 size={11} className="animate-spin" />} text="Checking" />}
          {item.status === "checking_immich" && (
            <Badge icon={<Loader2 size={11} className="animate-spin" />} text="Checking Immich" />
          )}
          {item.status === "in_immich" && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (immichMatch && immichUrl) openUrl(`${immichUrl.replace(/\/+$/, "")}/photos/${immichMatch.assetId}`);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              className="flex items-center"
            >
              <Badge
                icon={immichMatch?.verified ? <Check size={11} strokeWidth={3} /> : <Cloud size={11} />}
                text="In Immich"
              />
            </button>
          )}
          <button
            type="button"
            title={labels.preview}
            aria-label={labels.preview}
            onClick={(e) => {
              e.stopPropagation();
              onOpenLightbox(item.id);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="flex items-center rounded bg-black/65 p-1 text-white opacity-0 transition-opacity hover:bg-black/90 group-hover:opacity-100 focus:opacity-100"
          >
            <Maximize2 size={11} />
          </button>
        </div>

        {outcome && (
          <div className="absolute bottom-2 right-2">
            {outcome.outcome === "failed" ? (
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-danger text-button-text">
                <CircleAlert size={15} />
              </span>
            ) : outcome.outcome !== "skipped" ? (
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-success text-button-text">
                <Check size={15} strokeWidth={3} />
              </span>
            ) : null}
          </div>
        )}

        <span className="absolute bottom-2 left-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium tracking-wide text-white">
          {item.kind === "video" ? (
            <span className="flex items-center gap-1">
              <Play size={10} fill="currentColor" />
              {[exts, item.durationSecs != null ? formatClipLength(item.durationSecs) : null, resolutionLabel(item.width, item.height)]
                .filter(Boolean)
                .join(" · ")}
            </span>
          ) : (
            exts
          )}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-1 px-0.5 text-[11px] leading-tight">
        <span className={`truncate ${dimmed ? "text-text-secondary" : ""}`}>{item.name}</span>
      </div>
      <div className="flex items-center gap-1 px-0.5 text-[10px] text-text-secondary">
        {item.dateSource && item.dateSource !== "exif" && (
          <span title={`No EXIF date; using file ${item.dateSource} time`}>
            <AlertTriangle size={10} className="text-warning" />
          </span>
        )}
        {item.capture ? (
          <span className="truncate">{formatCapture(item.capture)}</span>
        ) : (
          <span className="flex items-center gap-1">
            <Clock size={10} /> …
          </span>
        )}
      </div>
    </div>
  );
}

function Badge({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <span className="flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
      {icon}
      {text}
    </span>
  );
}

export default memo(PhotoTile);
