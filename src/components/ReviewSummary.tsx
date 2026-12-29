export function ReviewSummary({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="op-card-recessed console-lift grid gap-1 p-3 text-xs leading-relaxed text-[var(--op-text-2)] [overflow-wrap:anywhere]" role="status">
      <span>{label}</span>
      <strong className="text-[13px] font-semibold text-[var(--op-text-1)]">{value}</strong>
      <span>{hint}</span>
    </div>
  );
}
