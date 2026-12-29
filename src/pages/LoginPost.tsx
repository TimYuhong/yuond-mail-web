import { useEffect, useRef } from 'react';
import balloon from '@/assets/yuond-balloon.webp';

export function LoginPost() {
  const flight = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sync = () => flight.current?.toggleAttribute('data-paused', document.hidden);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  return (
    <div className="ym-flight" ref={flight} aria-hidden="true">
      <div className="ym-drift">
        <img src={balloon} alt="" width="1040" height="1512" fetchPriority="high" />
      </div>
    </div>
  );
}

// The landscape print changes with the theme. The cancellation stays in place.
export function PostageStamp() {
  return (
    <div className="ym-postage" aria-hidden="true">
      <svg className="ym-stamp" viewBox="0 0 60 72" focusable="false">
        <path fill="var(--ym-stamp-sky)" d="M0 0h60v72H0z" />
        <circle className="ym-sun" cx="41" cy="20" r="11" fill="#ffdb8b" />
        <path className="ym-moon" fill="#ffe8af" d="M44 8a11 11 0 1 0 9 16A11 11 0 0 1 44 8Z" />
        <path stroke="#fff5dd" strokeWidth="1.4" strokeLinecap="round" fill="none"
          d="M4 16h10m-7 3h13m10-9 3 1 3-2m8 24 3 1 4-3" />
        <path fill="#498eae" d="M0 44 12 37 20 40 37 37 45 39 60 34v38H0z" />
        <path fill="#105582" d="M0 44h60v28H0z" />
        <path stroke="#aedfde" strokeWidth="1.1" d="M34 46h21m-20 3h8m-5 4h18m-8 3h12M2 56h19" />
        <path fill="#183a55" d="M0 48 9 44 17 43 21 39 29 40 39 49 46 52 0 58Z" />
        <path fill="#ffb069" d="m0 47 12-6 13 1-7 4-10 1-8 4Z" />
        <path fill="#fff4d7" d="m18 43 3-21h6l3 21Z" />
        <path fill="#ed4d29" d="M20 29h8l1 6H19Zm-2-9 6-6 6 6Z" />
        <path fill="#173551" d="M20 20h8v5h-8zm-2 5h12v2H18zm5 14h3v4h-3z" />
        <path fill="#ffdb8b" d="M22 21h4v3h-4z" />
        <path stroke="#fff3da" d="M0 59h60" />
        <path fill="#112f4f" d="M0 60h60v12H0z" />
        <text x="30" y="69" fill="#fff6df" textAnchor="middle" fontSize="7.6"
          fontFamily="Public Sans, sans-serif" fontWeight="700" letterSpacing="1.6">YUOND</text>
      </svg>
      <svg className="ym-postmark" viewBox="0 0 80 36" fill="none" stroke="currentColor" focusable="false">
        {[6, 12, 18, 24].map(y => (
          <path key={y} transform={`translate(0 ${y})`} d="M1 4Q10-3 20 4T40 4T60 4T79 4" />
        ))}
      </svg>
    </div>
  );
}
