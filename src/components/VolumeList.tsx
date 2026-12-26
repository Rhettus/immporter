import { useContext, useEffect, useState } from "react";
import { Camera, CardSim, ChevronRight, Folder, FolderOpen, HardDrive } from "lucide-react";
import { api, FolderEntry, formatBytes, Volume } from "../api";
import { ImportLabelsContext } from "../importLabels";
import { useStore } from "../store";

export default function VolumeList() {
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
    const dir = await api.pickSource();
    if (dir) openSource(dir);
  };

  const onAnyVolume = source !== null && volumes.some((v) => source === v.mountPoint || source.startsWith(v.mountPoint + "/"));

  return (
    <aside className="flex w-64 shrink-0 flex-col bg-bg-secondary">
      <div className="px-4 pb-2 pt-5">
        <h2 className="section-title">Source</h2>
      </div>
      <div className="flex-1 space-y-1 overflow-y-auto px-2">
        {volumes.length === 0 && (
          <p className="px-2 py-3 text-text-secondary">Insert an SD card or connect a camera.</p>
        )}
        {volumes.map((v) => (
          <VolumeNode key={v.mountPoint} volume={v} disabled={busy} />
        ))}
        {source && !onAnyVolume && (
          <div className="flex items-start gap-3 rounded-md bg-card-active px-3 py-2.5">
            <FolderOpen size={18} className="mt-0.5 shrink-0" />
            <div className="min-w-0 break-all text-[12px]">{source}</div>
          </div>
        )}
      </div>
      <div className="space-y-2 border-t border-border-color p-3">
        <Check
          label="Include subfolders"
          title="When a folder is picked, also show photos in the folders inside it. Picking a whole card always includes everything."
          checked={includeSubfolders}
          disabled={busy}
          onChange={(v) => update({ includeSubfolders: v })}
        />
        <Check
          label="Include videos"
          title="Show and import video clips (MOV, MP4, MTS, AVI), including Sony's PRIVATE/M4ROOT folder."
          checked={includeVideos}
          disabled={busy}
          onChange={(v) => update({ includeVideos: v })}
        />
        <Check
          label="Skip _Rejected folders"
          title="Leave out FastRawViewer's _Rejected folders. Picking _Rejected itself still shows its photos."
          checked={skipRejected}
          disabled={busy}
          onChange={(v) => update({ skipRejected: v })}
        />
        <button
          onClick={chooseFolder}
          disabled={busy}
          className="flex w-full items-center justify-center gap-2 rounded-md border border-border-color bg-surface px-3 py-2 text-text-secondary transition-colors hover:bg-card-active hover:text-text-primary disabled:opacity-50"
        >
          <FolderOpen size={15} /> Choose folder…
        </button>
      </div>
    </aside>
  );
}

function VolumeNode({ volume: v, disabled }: { volume: Volume; disabled: boolean }) {
  const source = useStore((s) => s.source);
  const openSource = useStore((s) => s.openSource);
  const labels = useContext(ImportLabelsContext);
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
        className={`group flex w-full items-start gap-1 rounded-md py-2.5 pl-1 pr-3 transition-colors ${
          active ? "bg-card-active" : "hover:bg-surface"
        } ${disabled ? "pointer-events-none opacity-50" : ""}`}
      >
        <Chevron expanded={expanded} onClick={() => setExpanded(!expanded)} />
        <button className="flex min-w-0 flex-1 items-start gap-2.5 text-left" onClick={() => openSource(v.mountPoint)}>
          <Icon size={18} className={`mt-0.5 shrink-0 ${active ? "text-accent" : "text-text-secondary"}`} />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium" title={isCamera ? title : undefined}>{title}</div>
            {v.total > 0 || !isCamera ? (
              <>
                <div className="mt-0.5 text-[11px] text-text-secondary">
                  {formatBytes(v.total - v.available)} of {formatBytes(v.total)}
                  {v.hasDcim && " · DCIM"}
                </div>
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-bg-primary">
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
    return <div className="py-1 text-[11px] text-text-secondary" style={{ paddingLeft: depth * 14 + 22 }}>…</div>;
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
        className={`flex items-center gap-1 rounded-md py-1 pr-2 transition-colors ${
          active ? "bg-card-active text-text-primary" : "text-text-secondary hover:bg-surface hover:text-text-primary"
        } ${disabled ? "pointer-events-none opacity-50" : ""}`}
        style={{ paddingLeft: depth * 14 }}
      >
        {f.hasChildren ? (
          <Chevron expanded={expanded} onClick={() => setExpanded(!expanded)} />
        ) : (
          <span className="w-5 shrink-0" />
        )}
        <button className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => openSource(f.path)}>
          <Folder size={14} className={`shrink-0 ${active ? "text-accent" : ""}`} />
          <span className="truncate text-[12px]">{f.name}</span>
          {f.photos > 0 && <span className="ml-auto text-[11px] text-text-secondary">{f.photos}</span>}
        </button>
      </div>
      {expanded && (
        <FolderChildren path={f.path} depth={depth + 1} disabled={disabled} auto={isDcim ? "camera" : undefined} />
      )}
    </div>
  );
}

function Chevron({ expanded, onClick }: { expanded: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:text-text-primary"
      title={expanded ? "Collapse" : "Show folders"}
    >
      <ChevronRight size={14} className={`transition-transform ${expanded ? "rotate-90" : ""}`} />
    </button>
  );
}

function Check({
  label,
  title,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  title: string;
  checked: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label title={title} className={`flex cursor-pointer items-center gap-2 px-1 text-[12px] text-text-secondary ${disabled ? "opacity-50" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="h-3.5 w-3.5 accent-[var(--app-accent)]"
      />
      {label}
    </label>
  );
}
