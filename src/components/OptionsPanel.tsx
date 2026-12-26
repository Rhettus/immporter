import { useContext, useEffect, useMemo, useState } from "react";
import { Cloud, CloudOff, Database, FolderInput, Loader2, RefreshCw, Settings } from "lucide-react";
import { api, formatBytes } from "../api";
import { useStore } from "../store";
import { TokenPattern } from "./TokenPattern";
import { ImportLabelsContext } from "../importLabels";
import { Card, Toggle } from "./ui";

const FOLDER_PRESETS = [
  { label: "Year / Month name", value: "{YYYY}/{MMMM}", hint: "2026/October" },
  { label: "Year / Month", value: "{YYYY}/{MM}", hint: "2026/10" },
  { label: "Year / Date", value: "{YYYY}/{YYYY}-{MM}-{DD}", hint: "2026/2026-10-05" },
  { label: "Year / Month / Day", value: "{YYYY}/{MM}/{DD}", hint: "2026/10/05" },
  { label: "Flat (no folders)", value: "", hint: "" },
];

const NAME_PRESETS = [
  { label: "Original name", value: "{original}" },
  { label: "Date_Time", value: "{YYYY}{MM}{DD}_{HH}{mm}{ss}" },
  { label: "Date-Original", value: "{YYYY}{MM}{DD}-{original}" },
  { label: "Date_Sequence", value: "{YYYY}-{MM}-{DD}_{seq}" },
];

const TOKENS = ["filename", "datecaptured", "timecaptured", "year", "month", "day",
  "camera", "lens", "focal_length", "aperture", "speed", "seq", "counter",
  "YYYY", "YY", "MMMM", "MMM", "MM", "M", "DD", "D", "HH", "mm", "ss", "make", "original", "999", "9999"];

export default function OptionsPanel() {
  const labels = useContext(ImportLabelsContext);
  const updatingMarks = useStore((s) => s.updatingMarks);
  const settings = useStore((s) => s.settings);
  const update = useStore((s) => s.updateSettings);
  const selected = useStore((s) => s.selected);
  const items = useStore((s) => s.items);
  const importing = useStore((s) => s.importing);
  const startImport = useStore((s) => s.startImport);
  const importError = useStore((s) => s.importError);
  const openSettings = useStore((s) => s.openSettings);
  const grantedDests = useStore((s) => s.grantedDests);
  const refreshGranted = useStore((s) => s.refreshGranted);
  const firstSelected = useMemo(() => (selected.size ? Math.min(...selected) : null), [selected]);
  const [example, setExample] = useState("");

  useEffect(() => {
    const t = setTimeout(() => {
      api.examplePath(settings.folderTpl, settings.nameTpl, firstSelected).then((e) => setExample(e.path));
    }, 120);
    return () => clearTimeout(t);
  }, [settings.folderTpl, settings.nameTpl, firstSelected, items.length]);

  const chooseDest = async () => {
    const dir = await api.pickDestination(settings.destRoot);
    if (!dir) return;
    await refreshGranted();
    setDest(dir);
  };

  const chooseBackup = async () => {
    const dir = await api.pickDestination(settings.backupRoot ?? settings.destRoot);
    if (!dir) return;
    await refreshGranted();
    update({ backupRoot: dir });
  };

  const setDest = (dir: string) => update({ destRoot: dir });

  const selectedBytes = useMemo(() => {
    let n = 0;
    for (const id of selected) n += items[id]?.size ?? 0;
    return n;
  }, [selected, items]);

  const folderPreset = FOLDER_PRESETS.find((p) => p.value === settings.folderTpl);
  const namePreset = NAME_PRESETS.find((p) => p.value === settings.nameTpl);
  // Wait until duplicate detection has finished for the selection.
  const pendingSelected = useMemo(() => {
    let n = 0;
    for (const id of selected) if (items[id]?.status === "pending") n++;
    return n;
  }, [selected, items]);
  const canImport = !!settings.destRoot && (!settings.backupEnabled || !!settings.backupRoot) && selected.size > 0 && !importing && !updatingMarks && pendingSelected === 0;
  const sep = example.includes("\\") ? "\\" : "/";

  return (
    <aside className="im-panel w-80 shrink-0">
      <div className="im-scroll">
        <Card title="Destination" action={
          <button type="button" title="Settings" aria-label="Settings" onClick={openSettings} className="im-tool">
            <Settings size={16} />
          </button>
        }>
          <div className="flex gap-2">
            <select
              className="im-field"
              value={settings.destRoot ?? ""}
              onChange={(e) => (e.target.value === "__browse" ? chooseDest() : setDest(e.target.value))}
            >
              {!settings.destRoot && <option value="">Choose a folder…</option>}
              {grantedDests.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
              <option value="__browse">Browse…</option>
            </select>
            <IconButton title="Browse" onClick={chooseDest}>
              <FolderInput size={15} />
            </IconButton>
          </div>
          <DestStatus />
          <Toggle
            label={labels.backup}
            hint={labels.backupHint}
            checked={settings.backupEnabled}
            onChange={(v) => update({ backupEnabled: v })}
          />
          {settings.backupEnabled && (
            <div className="flex gap-2">
              <select
                aria-label={labels.backup}
                className="im-field"
                value={settings.backupRoot ?? ""}
                onChange={(e) => (e.target.value === "__browse" ? chooseBackup() : update({ backupRoot: e.target.value }))}
              >
                {!settings.backupRoot && <option value="">{labels.backupChoose}</option>}
                {grantedDests
                  .filter((d) => d !== settings.destRoot)
                  .map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                <option value="__browse">Browse…</option>
              </select>
              <IconButton title={labels.backupBrowse} onClick={chooseBackup}>
                <FolderInput size={15} />
              </IconButton>
            </div>
          )}
        </Card>

        <Card title="Folder structure">
          <select
            className="im-field"
            value={folderPreset ? settings.folderTpl : "__custom"}
            onChange={(e) => e.target.value !== "__custom" && update({ folderTpl: e.target.value })}
          >
            {FOLDER_PRESETS.map((p) => (
              <option key={p.label} value={p.value}>
                {p.label}
              </option>
            ))}
            <option value="__custom">Custom…</option>
          </select>
          <TemplateInput value={settings.folderTpl} onChange={(v) => update({ folderTpl: v })} placeholder="{YYYY}/{MMMM}" label={labels.folder} suggestionsLabel={labels.suggestions} />
        </Card>

        <Card title="File naming">
          <select
            className="im-field"
            value={namePreset ? settings.nameTpl : "__custom"}
            onChange={(e) => e.target.value !== "__custom" && update({ nameTpl: e.target.value })}
          >
            {NAME_PRESETS.map((p) => (
              <option key={p.label} value={p.value}>
                {p.label}
              </option>
            ))}
            <option value="__custom">Custom…</option>
          </select>
          <TemplateInput value={settings.nameTpl} onChange={(v) => update({ nameTpl: v })} placeholder="{original}" label={labels.filename} suggestionsLabel={labels.suggestions} />
          <div>
            <div className="im-label mb-1">Example</div>
            <div className="im-hint [overflow-wrap:anywhere]">
              {settings.destRoot ? wrapAtSeparators(settings.destRoot + sep, sep) : null}
              <span className="text-text-primary">{wrapAtSeparators(example, sep)}</span>
            </div>
          </div>
        </Card>

        <Card title={labels.precullSection}>
          <Toggle
            label={labels.importOnlyMarked}
            hint={labels.importOnlyMarkedHint}
            checked={settings.importOnlyMarked}
            onChange={(v) => update({ importOnlyMarked: v })}
          />
        </Card>

        <Card title="Duplicates">
          <Toggle
            label="Import duplicates"
            hint="Import photos found in Immich, or imported before to a folder that still has them. Photos already in the destination are never copied twice."
            checked={settings.importDuplicates}
            onChange={(v) => update({ importDuplicates: v })}
          />
          <Toggle
            label="Import previously deleted"
            hint="Photos imported before whose copy is gone and that aren't in your library or Immich were probably deleted on purpose. Turn on to import them again."
            checked={settings.importDeleted}
            onChange={(v) => update({ importDeleted: v })}
          />
          <Toggle
            label="Paranoid verification"
            hint="Read every source file twice and compare, to catch flaky card reads. Slower."
            checked={settings.paranoid}
            onChange={(v) => update({ paranoid: v })}
          />
          <ImmichStatusLine />
        </Card>
      </div>

      <div className="im-panel-foot">
        {importError && <p className="mb-2 px-1 text-[12px] text-danger">{importError}</p>}
        <button type="button" disabled={!canImport} onClick={() => startImport()} className="im-btn primary w-full">
          {importing ? "Importing…" : pendingSelected > 0 ? `Checking ${pendingSelected}…` : "Import"}{" "}
          {!importing && pendingSelected === 0 && selected.size > 0 && (
            <span className="font-medium opacity-65">{selected.size.toLocaleString()} · {formatBytes(selectedBytes)}</span>
          )}
        </button>
      </div>
    </aside>
  );
}

/** Allow line breaks only after path separators, not mid-word. */
function wrapAtSeparators(path: string, sep: string) {
  return path.split(sep).map((part, i, all) => (
    <span key={i} className="whitespace-nowrap">
      {part}
      {i < all.length - 1 && sep}
      {i < all.length - 1 && <wbr />}
    </span>
  ));
}

function ImmichStatusLine() {
  const status = useStore((s) => s.immichStatus);
  const immich = useStore((s) => s.immich);
  const openSettings = useStore((s) => s.openSettings);
  const loadImmich = useStore((s) => s.loadImmich);
  let icon = <CloudOff size={12} />;
  let text = "Immich: not set up";
  let tone = "text-text-secondary";
  if (immich?.enabled) {
    if (status.state === "testing") {
      icon = <Loader2 size={12} className="animate-spin" />;
      text = "Immich: connecting…";
    } else if (status.state === "ok") {
      icon = <Cloud size={12} />;
      text = `Immich: connected${status.version ? ` · v${status.version}` : ""}`;
    } else if (status.state === "error") {
      text = `Immich: ${status.error}`;
      tone = "text-danger";
    }
  }
  return (
    <div className={`flex items-start gap-2 pt-1 text-[12px] ${tone}`}>
      <span className="mt-px">{icon}</span>
      <span className="flex-1">{text}</span>
      {status.state === "error" && immich?.enabled && (
        <button className="im-link" onClick={() => loadImmich()}>
          Retry
        </button>
      )}
      <button className="im-link" onClick={openSettings}>
        {immich?.enabled ? "Settings" : "Set up"}
      </button>
    </div>
  );
}

function DestStatus() {
  const destIndex = useStore((s) => s.destIndex);
  const destRoot = useStore((s) => s.settings.destRoot);
  if (!destRoot) return <p className="text-[12px] text-text-secondary">Choose where photos will be copied to.</p>;
  const busy = destIndex && (destIndex.phase === "walking" || destIndex.phase === "hashing");
  let text = "";
  if (!destIndex) text = "Indexing library…";
  else if (destIndex.phase === "walking") text = `Indexing library… ${destIndex.done.toLocaleString()} photos`;
  else if (destIndex.phase === "hashing") text = `Hashing library ${destIndex.done.toLocaleString()} / ${destIndex.total.toLocaleString()}`;
  else if (destIndex.phase === "ready") text = `${destIndex.total.toLocaleString()} photos in library`;
  else if (destIndex.phase === "missing") text = "Folder not found";
  else text = destIndex.error ?? "Index error";
  return (
    <div className="flex items-center gap-2 text-[12px] text-text-tertiary">
      {busy || !destIndex ? <Loader2 size={12} className="animate-spin" /> : <Database size={12} />}
      <span className="flex-1">{text}</span>
      <button
        className="im-link flex items-center gap-1"
        disabled={!!busy}
        title="Re-scan and hash every photo in the destination"
        onClick={() => api.rebuildDestIndex()}
      >
        <RefreshCw size={11} /> Rebuild
      </button>
    </div>
  );
}


function TemplateInput(props: Pick<React.ComponentProps<typeof TokenPattern>,
  "value" | "onChange" | "placeholder" | "label" | "suggestionsLabel">) {
  const labels = useContext(ImportLabelsContext);
  return (
    <TokenPattern {...props} tokens={TOKENS} tokenNames={labels.tokenNames}
      wrapperClass="relative"
      inputClass="im-field"
      listClass="im-menu absolute z-20 max-h-56 w-full overflow-auto"
      optionClass="items-baseline justify-between gap-2"
      codeClass="shrink-0"
      descriptionClass="truncate text-[11px] text-text-secondary" />
  );
}

function IconButton({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" aria-label={props.title} {...props} className="im-tool h-auto">{children}</button>;
}
