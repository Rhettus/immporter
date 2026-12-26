import { useContext, useEffect, useMemo, useState } from "react";
import { Cloud, CloudOff, Database, FolderInput, Loader2, RefreshCw, Settings } from "lucide-react";
import { api } from "../api";
import { formatBytes, formatNumber } from "../format";
import { errorText, type ImportTextKey } from "../importTexts";
import { useStore } from "../store";
import { TokenPattern } from "./TokenPattern";
import { ImportLabelsContext } from "../importLabels";
import { Card, Toggle } from "./ui";

const FOLDER_PRESETS: { label: ImportTextKey; value: string }[] = [
  { label: "folderMonthName", value: "{YYYY}/{MMMM}" },
  { label: "folderMonth", value: "{YYYY}/{MM}" },
  { label: "folderDate", value: "{YYYY}/{YYYY}-{MM}-{DD}" },
  { label: "folderDay", value: "{YYYY}/{MM}/{DD}" },
  { label: "folderFlat", value: "" },
];

const NAME_PRESETS: { label: ImportTextKey; value: string }[] = [
  { label: "nameOriginal", value: "{original}" },
  { label: "nameDateTime", value: "{YYYY}{MM}{DD}_{HH}{mm}{ss}" },
  { label: "nameDateOriginal", value: "{YYYY}{MM}{DD}-{original}" },
  { label: "nameDateSequence", value: "{YYYY}-{MM}-{DD}_{seq}" },
];

const TOKENS = ["filename", "datecaptured", "timecaptured", "year", "month", "day",
  "camera", "lens", "focal_length", "aperture", "speed", "seq", "counter",
  "YYYY", "YY", "MMMM", "MMM", "MM", "M", "DD", "D", "HH", "mm", "ss", "make", "original", "999", "9999"];

export default function OptionsPanel() {
  const labels = useContext(ImportLabelsContext);
  const { text } = labels;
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
    const dir = await api.pickDestination(text("pickDestTitle"), settings.destRoot);
    if (!dir) return;
    await refreshGranted();
    setDest(dir);
  };

  const chooseBackup = async () => {
    const dir = await api.pickDestination(text("pickBackupTitle"), settings.backupRoot ?? settings.destRoot);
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
        <Card title={text("destination")} action={
          <button type="button" title={text("settings")} aria-label={text("settings")} onClick={openSettings} className="im-tool">
            <Settings size={16} />
          </button>
        }>
          <div className="flex gap-2">
            <select
              className="im-field"
              value={settings.destRoot ?? ""}
              onChange={(e) => (e.target.value === "__browse" ? chooseDest() : setDest(e.target.value))}
            >
              {!settings.destRoot && <option value="">{text("chooseDest")}</option>}
              {grantedDests.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
              <option value="__browse">{text("browseMore")}</option>
            </select>
            <IconButton title={text("browse")} onClick={chooseDest}>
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
                <option value="__browse">{text("browseMore")}</option>
              </select>
              <IconButton title={labels.backupBrowse} onClick={chooseBackup}>
                <FolderInput size={15} />
              </IconButton>
            </div>
          )}
        </Card>

        <Card title={text("folderStructure")}>
          <select
            className="im-field"
            value={folderPreset ? settings.folderTpl : "__custom"}
            onChange={(e) => e.target.value !== "__custom" && update({ folderTpl: e.target.value })}
          >
            {FOLDER_PRESETS.map((p) => (
              <option key={p.label} value={p.value}>
                {text(p.label)}
              </option>
            ))}
            <option value="__custom">{text("custom")}</option>
          </select>
          <TemplateInput value={settings.folderTpl} onChange={(v) => update({ folderTpl: v })} placeholder="{YYYY}/{MMMM}" label={labels.folder} suggestionsLabel={labels.suggestions} />
        </Card>

        <Card title={text("fileNaming")}>
          <select
            className="im-field"
            value={namePreset ? settings.nameTpl : "__custom"}
            onChange={(e) => e.target.value !== "__custom" && update({ nameTpl: e.target.value })}
          >
            {NAME_PRESETS.map((p) => (
              <option key={p.label} value={p.value}>
                {text(p.label)}
              </option>
            ))}
            <option value="__custom">{text("custom")}</option>
          </select>
          <TemplateInput value={settings.nameTpl} onChange={(v) => update({ nameTpl: v })} placeholder="{original}" label={labels.filename} suggestionsLabel={labels.suggestions} />
          <div>
            <div className="im-label mb-1">{text("example")}</div>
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

        <Card title={text("duplicates")}>
          <Toggle
            label={text("importDuplicates")}
            hint={text("importDuplicatesHint")}
            checked={settings.importDuplicates}
            onChange={(v) => update({ importDuplicates: v })}
          />
          <Toggle
            label={text("importDeleted")}
            hint={text("importDeletedHint")}
            checked={settings.importDeleted}
            onChange={(v) => update({ importDeleted: v })}
          />
          <Toggle
            label={text("paranoid")}
            hint={text("paranoidHint")}
            checked={settings.paranoid}
            onChange={(v) => update({ paranoid: v })}
          />
          <ImmichStatusLine />
        </Card>
      </div>

      <div className="im-panel-foot">
        {importError && <p className="mb-2 px-1 text-[12px] text-danger">{errorText(text, importError)}</p>}
        <button type="button" disabled={!canImport} onClick={() => startImport()} className="im-btn primary w-full">
          {importing ? text("importing") : pendingSelected > 0 ? text("checkingWait", { count: formatNumber(pendingSelected) }) : text("import")}{" "}
          {!importing && pendingSelected === 0 && selected.size > 0 && (
            <span className="font-medium opacity-65">{formatNumber(selected.size)} · {formatBytes(selectedBytes)}</span>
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
  const { text } = useContext(ImportLabelsContext);
  const status = useStore((s) => s.immichStatus);
  const immich = useStore((s) => s.immich);
  const openSettings = useStore((s) => s.openSettings);
  const loadImmich = useStore((s) => s.loadImmich);
  let icon = <CloudOff size={12} />;
  let line = text("immichOff");
  let tone = "text-text-secondary";
  if (immich?.enabled) {
    if (status.state === "testing") {
      icon = <Loader2 size={12} className="animate-spin" />;
      line = text("immichConnecting");
    } else if (status.state === "ok") {
      icon = <Cloud size={12} />;
      line = `${text("immichOn")}${status.version ? ` · v${status.version}` : ""}`;
    } else if (status.state === "error") {
      line = text("immichError", { error: status.error ? errorText(text, status.error) : text("errUnknown") });
      tone = "text-danger";
    }
  }
  return (
    <div className={`flex items-start gap-2 pt-1 text-[12px] ${tone}`}>
      <span className="mt-px">{icon}</span>
      <span className="flex-1">{line}</span>
      {status.state === "error" && immich?.enabled && (
        <button className="im-link" onClick={() => loadImmich()}>
          {text("retry")}
        </button>
      )}
      <button className="im-link" onClick={openSettings}>
        {text(immich?.enabled ? "settings" : "setUp")}
      </button>
    </div>
  );
}

function DestStatus() {
  const { text } = useContext(ImportLabelsContext);
  const destIndex = useStore((s) => s.destIndex);
  const destRoot = useStore((s) => s.settings.destRoot);
  if (!destRoot) return <p className="text-[12px] text-text-secondary">{text("destNeeded")}</p>;
  const busy = destIndex && (destIndex.phase === "walking" || destIndex.phase === "hashing");
  let line = "";
  if (!destIndex) line = text("indexing");
  else if (destIndex.phase === "walking") line = text("indexingCount", { n: destIndex.done, count: formatNumber(destIndex.done) });
  else if (destIndex.phase === "hashing") line = text("hashing", { done: formatNumber(destIndex.done), total: formatNumber(destIndex.total) });
  else if (destIndex.phase === "ready") line = text("inLibrary", { n: destIndex.total, count: formatNumber(destIndex.total) });
  else if (destIndex.phase === "missing") line = text("folderMissing");
  else line = destIndex.error ? errorText(text, destIndex.error) : text("indexError");
  return (
    <div className="flex items-center gap-2 text-[12px] text-text-tertiary">
      {busy || !destIndex ? <Loader2 size={12} className="animate-spin" /> : <Database size={12} />}
      <span className="flex-1">{line}</span>
      <button
        className="im-link flex items-center gap-1"
        disabled={!!busy}
        title={text("rebuildHint")}
        onClick={() => api.rebuildDestIndex()}
      >
        <RefreshCw size={11} /> {text("rebuild")}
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
