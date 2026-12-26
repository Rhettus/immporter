import { useContext, useEffect, useState } from "react";
import { Camera, CardSim, ChevronRight, Folder, FolderOpen, HardDrive } from "lucide-react";
import { api, FolderEntry, Volume } from "../api";
import { formatBytes } from "../format";
import { ImportLabelsContext } from "../importLabels";
import { useStore } from "../store";
import { Card, Toggle } from "./ui";

export default function VolumeList() {
  const { text } = useContext(ImportLabelsContext);
  const volumes = useStore((s) => s.volumes);
  const source = useStore((s) => s.source);
  const openSource = useStore((s) => s.openSource);
  const importing = useStore((s) => s.importing);
  const updatingMarks = useStore((s) => s.updatingMarks);
  const busy = importing || updatingMarks;
  const includeSubfolders = useStore((s) => s.settings.includeSubfolders);
  const skipRejected = useStore((s) => s.settings.skipRejected);
  const includeVideos = useStore((s) => s.settings.includeVideos);
  const update = useStore((s) => s.updateSettings);

  const chooseFolder = async () => {
    const dir = await api.pickSource(text("pickSourceTitle"));
    if (dir) openSource(dir);
  };

  const onAnyVolume = source !== null && volumes.some((v) => source === v.mountPoint || source.startsWith(v.mountPoint + "/"));

  return (
    <aside className="im-panel w-64 shrink-0">
      <div className="im-scroll">
        <Card title={text("source")}>
          <div className="-mx-2 space-y-0.5">
            {volumes.length === 0 && <p className="im-hint px-2">{text("insertCard")}</p>}
            {volumes.map((v) => (
              <VolumeNode key={v.mountPoint} volume={v} disabled={busy} />
            ))}
            {source && !onAnyVolume && (
              <div className="im-row active items-start">
                <FolderOpen size={16} className="mt-0.5 shrink-0" />
                <div className="min-w-0 break-all text-[12px]">{source}</div>
              </div>
            )}
          </div>
          <button type="button" onClick={chooseFolder} disabled={busy} className="im-add">
            <FolderOpen size={15} /> {text("chooseFolder")}
          </button>
          <Toggle
            label={text("includeSubfolders")}
            hint={text("includeSubfoldersHint")}
            checked={includeSubfolders}
            disabled={busy}
            onChange={(v) => update({ includeSubfolders: v })}
          />
          <Toggle
            label={text("includeVideos")}
            hint={text("includeVideosHint")}
            checked={includeVideos}
            disabled={busy}
            onChange={(v) => update({ includeVideos: v })}
          />
          <Toggle
            label={text("skipRejected")}
            hint={text("skipRejectedHint")}
            checked={skipRejected}
            disabled={busy}
            onChange={(v) => update({ skipRejected: v })}
          />
        </Card>
      </div>
    </aside>
  );
}

function VolumeNode({ volume: v, disabled }: { volume: Volume; disabled: boolean }) {
  const source = useStore((s) => s.source);
  const openSource = useStore((s) => s.openSource);
  const labels = useContext(ImportLabelsContext);
  const { text } = labels;
  const isGphoto2 = v.fileSystem === "gphoto2";
  const isCamera = Boolean(v.isCamera) || isGphoto2;
  const isCard = v.hasDcim || v.removable;
  // Keep card trees expanded; wait for the user to expand slow gPhoto2 PTP cameras.
  const [expanded, setExpanded] = useState(isCard && !isGphoto2);
  const active = v.mountPoint === source;
  const Icon = isCamera ? Camera : isCard ? CardSim : HardDrive;
  const used = v.total > 0 ? Math.max(0, Math.min(1, 1 - v.available / v.total)) : 0;
  const isUsbAddr = /^\d+,\d+$/.test(v.name);
  const hasCameraName = isCamera && v.name.length > 0 && !isUsbAddr;
  const title = isCamera ? (hasCameraName ? v.name : labels.usbCamera) : v.name;
  const cameraSubtitle = hasCameraName ? labels.usbCamera : v.name;

  return (
    <div>
      <div
        className={`im-row items-start ${active ? "active" : ""} ${disabled ? "disabled" : ""}`}
      >
        <Chevron expanded={expanded} onClick={() => setExpanded(!expanded)} />
        <button className="flex min-w-0 flex-1 items-start gap-2.5 text-start" onClick={() => openSource(v.mountPoint)}>
          <Icon size={18} className={`mt-0.5 shrink-0 ${active ? "text-accent" : "text-text-secondary"}`} />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium" title={isCamera ? title : undefined}>{title}</div>
            {v.total > 0 || !isCamera ? (
              <>
                <div className="mt-0.5 text-[11px] text-text-secondary">
                  {text("usedOf", { used: formatBytes(v.total - v.available), total: formatBytes(v.total) })}
                  {v.hasDcim && " · DCIM"}
                </div>
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface">
                  <div className="h-full rounded-full bg-text-secondary/60" style={{ width: `${used * 100}%` }} />
                </div>
              </>
            ) : (
              cameraSubtitle && (
                <div className="truncate text-[11px] text-text-secondary" title={cameraSubtitle}>{cameraSubtitle}</div>
              )
            )}
          </div>
        </button>
      </div>
      {expanded && <FolderChildren path={v.mountPoint} depth={1} disabled={disabled} auto="dcim" />}
    </div>
  );
}

/** Which folders start expanded when a card's tree first shows: `DCIM`, then
 * the camera folders inside it (e.g. `100OMSYS`), so FastRawViewer's
 * `_Selected` / `_Rejected` are one click away. */
type AutoOpen = "dcim" | "camera" | undefined;

/** Lazily loaded subfolders of `path`. */
function FolderChildren({
  path,
  depth,
  disabled,
  auto,
}: {
  path: string;
  depth: number;
  disabled: boolean;
  auto?: AutoOpen;
}) {
  const refreshSeq = useStore((s) => s.refreshSeq);
  const [folders, setFolders] = useState<FolderEntry[] | null>(null);
  useEffect(() => {
    let live = true;
    api.listFolders(path).then((f) => live && setFolders(f));
    return () => {
      live = false;
    };
  }, [path, refreshSeq]);
  if (folders === null) {
    return <div className="py-1 text-[11px] text-text-secondary" style={{ paddingInlineStart: depth * 14 + 30 }}>…</div>;
  }
  if (folders.length === 0) return null;
  return (
    <>
      {folders.map((f) => (
        <FolderNode key={f.path} folder={f} depth={depth} disabled={disabled} auto={auto} />
      ))}
    </>
  );
}

function FolderNode({
  folder: f,
  depth,
  disabled,
  auto,
}: {
  folder: FolderEntry;
  depth: number;
  disabled: boolean;
  auto?: AutoOpen;
}) {
  const source = useStore((s) => s.source);
  const openSource = useStore((s) => s.openSource);
  const isDcim = auto === "dcim" && f.name.toUpperCase() === "DCIM";
  // Open the tree down to the picked folder, and a card's DCIM/camera folders.
  const [expanded, setExpanded] = useState(
    () => (source?.startsWith(f.path + "/") ?? false) || (f.hasChildren && (isDcim || auto === "camera")),
  );
  const active = source === f.path;

  return (
    <div>
      <div
        className={`im-row ${active ? "active" : ""} ${disabled ? "disabled" : ""}`}
        style={{ paddingInlineStart: depth * 14 + 8 }}
      >
        {f.hasChildren ? (
          <Chevron expanded={expanded} onClick={() => setExpanded(!expanded)} />
        ) : (
          <span className="w-5 shrink-0" />
        )}
        <button className="flex min-w-0 flex-1 items-center gap-2 text-start" onClick={() => openSource(f.path)}>
          <Folder size={14} className={`shrink-0 ${active ? "text-accent" : ""}`} />
          <span className="truncate">{f.name}</span>
          {f.photos > 0 && <span className="ms-auto text-[12px] tabular-nums text-text-tertiary">{f.photos}</span>}
        </button>
      </div>
      {expanded && (
        <FolderChildren path={f.path} depth={depth + 1} disabled={disabled} auto={isDcim ? "camera" : undefined} />
      )}
    </div>
  );
}

function Chevron({ expanded, onClick }: { expanded: boolean; onClick: () => void }) {
  const { text } = useContext(ImportLabelsContext);
  return (
    <button
      onClick={onClick}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:text-text-primary"
      title={text(expanded ? "collapse" : "expand")}
    >
      <ChevronRight size={14} className={`transition-transform ${expanded ? "rotate-90" : "rtl:rotate-180"}`} />
    </button>
  );
}
