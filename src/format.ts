// Numbers, sizes, times and dates as the user's language writes them.
// The host app sets its language; on its own the importer uses the system's.
let locale: string | undefined;
let numbers = new Intl.NumberFormat();
let dates = dateFormat();

function dateFormat() {
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function setLocale(next: string | undefined) {
  if (next === locale) return;
  locale = next;
  numbers = new Intl.NumberFormat(locale);
  dates = dateFormat();
}

export const formatNumber = (n: number) => numbers.format(n);

export const formatCapture = (iso: string | null) => (iso ? dates.format(new Date(iso)) : "");

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = v < 10 ? 1 : 0;
  return `${v.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${units[i]}`;
}

const unit = (n: number, name: string) => n.toLocaleString(locale, { style: "unit", unit: name, unitDisplay: "narrow" });

export function formatDuration(secs: number): string {
  if (!isFinite(secs) || secs < 0) return "–";
  const s = Math.round(secs);
  if (s < 60) return unit(s, "second");
  const m = Math.floor(s / 60);
  if (m < 60) return `${unit(m, "minute")} ${unit(s % 60, "second")}`;
  return `${unit(Math.floor(m / 60), "hour")} ${unit(m % 60, "minute")}`;
}
