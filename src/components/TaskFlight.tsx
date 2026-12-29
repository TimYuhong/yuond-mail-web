import { useId } from 'react';

// The original paper plane uses the active accent for its fold and trail.
export function TaskFlight() {
  const id = useId();
  return (
    <svg className="task-flight hidden @2xl:block" viewBox="0 0 225 115" aria-hidden="true">
      <defs>
        <linearGradient id={id} x2=".65" y2="1">
          <stop stopColor="white" />
          <stop offset="1" stopColor="color-mix(in srgb, currentColor 28%, white)" />
        </linearGradient>
      </defs>
      <path d="M2 91C95 136 107 56 69 69S71 128 162 55" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" strokeDasharray="4 6" opacity=".55" />
      <g transform="rotate(-12 152 54)" fill={`url(#${id})`}>
        <path d="M102 35 207 23 144 91 142 59Z" fill="currentColor" />
        <path d="M142 59 207 23 144 91Z" fill="var(--op-action)" />
        <path d="M102 35 207 23 142 59Z" />
        <path d="M151 65 207 23 185 95Z" />
        <path d="m144 91 7-26 13 12Z" fill="currentColor" opacity=".45" />
      </g>
    </svg>
  );
}
