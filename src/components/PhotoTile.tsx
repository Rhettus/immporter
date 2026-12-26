import { memo, useContext, type MouseEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AlertTriangle, Ban, Check, CircleAlert, Clock, Cloud, Copy, Film, Flag, ImageOff, Loader2, Maximize2, Play, Star, Trash2 } from "lucide-react";
import { formatClipLength, ItemView, resolutionLabel, thumbUrl } from "../api";
import { formatCapture } from "../format";
import { ImportLabelsContext } from "../importLabels";
import { errorText } from "../importTexts";
import { selectable, useStore } from "../store";

interface Props {
  item: ItemView;
  size: number;
  visibleIds: number[];
  onContextMenu: (event: MouseEvent<HTMLDivElement>, item: ItemView) => void;
  onOpenLightbox: (id: number) => void;
}

function PhotoTile({ item, size, visibleIds, onContextMenu, onOpenLightbox }: Props) {
  const labels = useContext(ImportLabelsContext);
  const { text } = labels;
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
    item.status === "in_destination" && existing ? text("inDestination", { path: existing }) : null,
    item.status === "duplicate" && existing ? text("importedTo", { path: existing }) : null,
    item.status === "deleted"
      ? existing ? text("deletedFrom", { path: existing }) : text("deletedBefore")
      : null,
    item.status === "in_immich" && immichMatch
      ? `${text("inImmichAt", { path: immichMatch.originalPath })}\n${text(immichMatch.verified ? "matchedContents" : "matchedDetails")}`
      : null,
    item.status !== "in_immich" && immichMatch
      ? text("alsoInImmichAt", { path: immichMatch.originalPath })
      : null,
    ...(["duplicate", "in_immich", "in_destination"].includes(item.status)
      ? item.files
          .filter((f) => f.status === "new")
          .map((f) => text("differs", { name: f.name }))
      : []),
    outcome?.error && errorText(text, outcome.error),
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <div
      className={`im-tile group ${isHighlighted ? "on" : ""}`}
      style={{ width: size }}
      data-tile
      onContextMenu={(e) => onContextMenu(e, item)}
      title={title}
      onClick={(e) =>
        highlight(item.id, e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "add" : "single", visibleIds)
      }
      onDoubleClick={() => onOpenLightbox(item.id)}
    >
      <div className="im-tile-head">
        <span className="im-tile-name">{item.name.replace(/\.[^.]+$/, "")}</span>
        <span className="im-tag">
          {item.kind === "video" ? (
            <>
              <Play size={8} fill="currentColor" />
              {[exts, item.durationSecs != null ? formatClipLength(item.durationSecs) : null, resolutionLabel(item.width, item.height)]
                .filter(Boolean)
                .join(" · ")}
            </>
          ) : (
            exts
          )}
        </span>
      </div>

      <div className="relative" style={{ height: size }}>
        <div className="h-full w-full px-2 py-1">
          {item.thumb ? (
            <img
              src={thumbUrl(item.thumb)}
              alt=""
              draggable={false}
              loading="lazy"
              decoding="async"
              className={`h-full w-full object-contain transition-opacity ${dimmed ? "opacity-35" : ""}`}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-text-tertiary">
              {item.thumbFailed ? (
                item.kind === "video" ? <Film size={26} /> : <ImageOff size={22} />
              ) : (
                <Loader2 size={18} className="animate-spin opacity-50" />
              )}
            </div>
          )}
        </div>

        {canSelect && (
          <button
            type="button"
            role="checkbox"
            aria-checked={isSelected}
            aria-label={labels.includeInImport}
            title={text(isHighlighted ? "checkHighlighted" : isSelected ? "uncheckOne" : "checkOne")}
            onClick={(e) => {
              e.stopPropagation();
              toggleCheck(item.id, visibleIds);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="im-check absolute start-2 top-1"
          >
            <Check size={13} strokeWidth={3.5} />
          </button>
        )}

        <div className="absolute end-2 top-1 flex items-center gap-1">
          {item.status === "manually_imported" && <Badge icon={<Check size={11} />} text={labels.marked} />}
          {item.status === "in_destination" && <Badge icon={<Copy size={11} />} text={text("badgeLibrary")} />}
          {item.status === "duplicate" && <Badge icon={<Copy size={11} />} text={text("badgeImported")} />}
          {item.status === "deleted" && <Badge icon={<Trash2 size={11} />} text={text("badgeDeleted")} />}
          {immichMatch && (
            <button
              type="button"
              title={text("openImmich")}
              aria-label={text("openImmich")}
              onClick={(e) => {
                e.stopPropagation();
                if (immichUrl) openUrl(`${immichUrl.replace(/\/+$/, "")}/photos/${immichMatch.assetId}`);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              className="flex"
            >
              <Badge
                icon={immichMatch.verified ? <Check size={11} strokeWidth={3} /> : <Cloud size={11} />}
                text={item.status === "in_immich" ? text("badgeImmich") : ""}
              />
            </button>
          )}
          {item.status === "in_immich" && !immichMatch && <Badge icon={<Cloud size={11} />} text={text("badgeImmich")} />}
        </div>

        <button
          type="button"
          title={labels.preview}
          aria-label={labels.preview}
          onClick={(e) => {
            e.stopPropagation();
            onOpenLightbox(item.id);
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          className="absolute bottom-1 start-2 flex opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
        >
          <span className="im-badge"><Maximize2 size={11} /></span>
        </button>

        {outcome && outcome.outcome !== "skipped" && (
          <span className={`absolute bottom-1 end-2 flex h-6 w-6 items-center justify-center rounded-full text-button-text ${outcome.outcome === "failed" ? "bg-danger" : "bg-success"}`}>
            {outcome.outcome === "failed" ? <CircleAlert size={15} /> : <Check size={15} strokeWidth={3} />}
          </span>
        )}
      </div>

      <div className="im-tile-foot">
        {item.dateSource && item.dateSource !== "exif" && (
          <span title={text(item.dateSource === "modified" ? "noExifModified" : "noExifCreated")}>
            <AlertTriangle size={10} className="text-warning" />
          </span>
        )}
        <span className="min-w-0 flex-1 truncate">{item.capture ? formatCapture(item.capture) : <Clock size={10} />}</span>
        {item.flag !== "reject" && item.rating > 0 && (
          <span title={labels.stars(item.rating)} className="flex text-text-primary">
            {Array.from({ length: item.rating }, (_, n) => <Star key={n} size={10} fill="currentColor" />)}
          </span>
        )}
        {item.flag === "pick" && <span title={labels.pick} className="im-mark-pick"><Flag size={11} fill="currentColor" /></span>}
        {item.flag === "reject" && <span title={labels.reject} className="im-mark-reject"><Ban size={11} /></span>}
      </div>
    </div>
  );
}

function Badge({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <span className="im-badge">
      {icon}
      {text}
    </span>
  );
}

export default memo(PhotoTile);
