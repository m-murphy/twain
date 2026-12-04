export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let val = bytes;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
}

/** A transfer rate in bytes per second, auto-scaled to KB/s or MB/s (1024-based, like `formatBytes`). */
export function formatRate(bytesPerSec: number): string {
  const bps = Number.isFinite(bytesPerSec) ? Math.max(0, bytesPerSec) : 0;
  const mb = bps / (1024 * 1024);
  if (mb >= 1) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB/s`;
  const kb = bps / 1024;
  return `${kb === 0 ? "0" : kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB/s`;
}

export function formatDuration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${rem}s`;
}

export function formatRelativeTime(ts: number): string {
  const diffS = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffS < 60) return "just now";
  if (diffS < 3600) return `${Math.floor(diffS / 60)}m ago`;
  if (diffS < 86400) return `${Math.floor(diffS / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function triggerDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
