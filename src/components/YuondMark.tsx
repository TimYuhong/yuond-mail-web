// The open seams between the flap and the two wings draw the Y.
export function YuondMark({ size, className }: { size: number; className?: string }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size}
      viewBox="0 0 32 32" className={className} fill="currentColor">
      <path d="M4 7 27 3 16 14Z M0 9 14 18 12 29 5 24Z M32 4 18 18 16 29 26 23Z" />
      <path d="M32 4 18 18 16 29Z" fill="white" fillOpacity=".28" />
    </svg>
  );
}
