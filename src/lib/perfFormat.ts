export const CHART_MONO_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Microsoft YaHei UI", monospace';

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatLatencyMs(ms: number, invalid = '—'): string {
  if (!Number.isFinite(ms) || ms < 0) return invalid;
  if (ms < 10) return `${Number(ms.toFixed(1))} ms`;
  return `${Math.round(ms).toLocaleString('en-US')} ms`;
}

export function formatDurationMs(ms: number): string {
  const { num, unit } = splitDurationParts(ms);
  return unit ? num + ' ' + unit : num;
}

export function splitDurationParts(ms: number): { num: string; unit: string } {
  if (!Number.isFinite(ms) || ms < 0) return { num: '—', unit: '' };
  if (ms < 10) return { num: String(Number(ms.toFixed(1))), unit: 'ms' };
  if (ms < 1000) return { num: String(Math.round(ms)), unit: 'ms' };
  if (ms < 59_950) {
    const sec = ms / 1000;
    return {
      num: String(sec < 10 ? Number(sec.toFixed(2)) : Number(sec.toFixed(1))),
      unit: 's',
    };
  }
  return { num: formatLongDuration(Math.round(ms / 1000)), unit: '' };
}

function formatLongDuration(totalSec: number): string {
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return hours > 0 ? `${days}天 ${hours}小时` : `${days}天`;
  if (hours > 0) return mins > 0 ? `${hours}小时 ${mins}分` : `${hours}小时`;
  return secs > 0 ? `${mins}分 ${secs}秒` : `${mins}分`;
}
