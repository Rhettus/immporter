import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { CheckCircle2, CircleAlert, FolderOpen, X } from "lucide-react";
import { useContext } from "react";
import { api } from "../api";
import { formatBytes, formatDuration, formatNumber } from "../format";
import { ImportLabelsContext } from "../importLabels";
import { errorText } from "../importTexts";
import { useStore } from "../store";
import { Overlay } from "./ui";

export default function ImportProgressDialog() {
  const importing = useStore((s) => s.importing);
  const progress = useStore((s) => s.progress);
  const summary = useStore((s) => s.summary);
  const showImported = useStore((s) => s.showImported);
  const outcomes = useStore((s) => s.outcomes);
  const items = useStore((s) => s.items);
  const destRoot = useStore((s) => s.settings.destRoot);
  const startImport = useStore((s) => s.startImport);
  const dismiss = useStore((s) => s.dismissSummary);
  const labels = useContext(ImportLabelsContext);
  const { text } = labels;
  const backupFailures = useStore((s) => s.backupFailures);

  if (!importing && !summary) return null;

  if (importing) {
    const p = progress;
    const frac = p && p.bytesTotal > 0 ? p.bytesDone / p.bytesTotal : 0;
    const eta = p && p.bytesPerSec > 0 ? (p.bytesTotal - p.bytesDone) / p.bytesPerSec : NaN;
    return (
      <Overlay>
        <h2>{text("importingTitle")}</h2>
        <p className="mt-1 truncate text-text-secondary">{p?.current ? text("copying", { file: p.current }) : text("preparing")}</p>
        <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-surface">
          <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${frac * 100}%` }} />
        </div>
        <div className="mt-2 flex justify-between text-[12px] text-text-secondary">
          <span>
            {text("filesProgress", {
              done: formatNumber(p?.filesDone ?? 0), total: formatNumber(p?.filesTotal ?? 0),
              bytes: formatBytes(p?.bytesDone ?? 0), bytesTotal: formatBytes(p?.bytesTotal ?? 0),
            })}
          </span>
          <span>
            {p && text("timeLeft", { speed: formatBytes(p.bytesPerSec), time: formatDuration(eta) })}
          </span>
        </div>
        <div className="im-modal-foot">
          <button className="im-btn" onClick={() => api.cancelImport()}>
            {text("cancel")}
          </button>
        </div>
      </Overlay>
    );
  }

  const s = summary!;
  const failed = [...outcomes.entries()].filter(([, o]) => o.outcome === "failed");
  return (
    <Overlay>
      <div className="flex items-start gap-3">
        {s.failed > 0 ? (
          <CircleAlert className="mt-0.5 shrink-0 text-danger" size={22} />
        ) : (
          <CheckCircle2 className="mt-0.5 shrink-0 text-success" size={22} />
        )}
        <div className="flex-1">
          <h2>
            {text(s.cancelled ? "cancelled" : s.failed > 0 ? "finishedErrors" : "complete")}
          </h2>
          <p className="mt-1 text-text-secondary">
            {text("took", { bytes: formatBytes(s.bytes), time: formatDuration(s.seconds) })}
            <br />
            {text("verified")}
          </p>
        </div>
        <button type="button" aria-label={text("close")} className="im-tool" onClick={dismiss}>
          <X size={18} />
        </button>
      </div>
      <div className="mt-4 grid grid-cols-4 gap-2 text-center">
        <Stat n={s.imported} label={text("statImported")} />
        <Stat n={s.alreadyPresent} label={text("statPresent")} />
        <Stat n={s.skipped} label={text("statSkipped")} />
        <Stat n={s.failed} label={text("statFailed")} danger={s.failed > 0} />
      </div>
      {(s.backupCopied > 0 || s.backupFailed > 0) && (
        <p className={`mt-3 text-[12px] ${s.backupFailed > 0 ? "text-danger" : "text-text-secondary"}`}>
          {s.backupFailed > 0 ? labels.backupFailed(s.backupFailed) : labels.backupCopied(s.backupCopied)}
        </p>
      )}
      {backupFailures.size > 0 && (
        <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto rounded-[9px] bg-surface p-2 text-[12px]">
          {[...backupFailures.entries()].map(([id, e]) => (
            <li key={id}>
              <span className="font-medium">{items[id]?.name}</span>
              <span className="text-text-secondary"> — {labels.backupFailedFile}: {errorText(text, e)}</span>
            </li>
          ))}
        </ul>
      )}
      {failed.length > 0 && (
        <ul className="mt-4 max-h-40 space-y-1 overflow-y-auto rounded-[9px] bg-surface p-2 text-[12px]">
          {failed.map(([id, o]) => (
            <li key={id}>
              <span className="font-medium">{items[id]?.name}</span>
              <span className="text-text-secondary"> — {errorText(text, o.error ?? "")}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="im-modal-foot">
        {destRoot && (
          <button
            className="im-btn"
            onClick={() => revealItemInDir(destRoot)}
          >
            <FolderOpen size={14} /> {text("showInFolder")}
          </button>
        )}
        {s.failedItems.length > 0 && (
          <button
            className="im-btn"
            onClick={() => startImport(s.failedItems)}
          >
            {text("retryFailed")}
          </button>
        )}
        {showImported && s.imported + s.alreadyPresent > 0 ? (
          <button
            className="im-btn primary"
            onClick={() => {
              dismiss();
              showImported();
            }}
          >
            {text("showInHost")}
          </button>
        ) : (
          <button className="im-btn primary" onClick={dismiss}>
            {text("done")}
          </button>
        )}
      </div>
    </Overlay>
  );
}


function Stat({ n, label, danger }: { n: number; label: string; danger?: boolean }) {
  return (
    <div className="im-stat">
      <div className={`text-lg font-semibold ${danger ? "text-danger" : ""}`}>{formatNumber(n)}</div>
      <div className="text-[12px] text-text-secondary">{label}</div>
    </div>
  );
}
