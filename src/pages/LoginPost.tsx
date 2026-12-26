import { memo } from 'react';
import { YuondMark } from '@/components/YuondMark';

// A single folded sheet. The moving insert stays behind both side folds.
export const LoginPost = memo(function LoginPost() {
  return (
    <svg className="ym-post" viewBox="0 0 520 560" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="ym-lining" x2=".2" y2="1">
          <stop stopColor="#ffab69" /><stop offset=".45" stopColor="#df5e25" />
          <stop offset="1" stopColor="#873411" />
        </linearGradient>
        <linearGradient id="ym-paper" x1=".3" y1=".1" x2=".48" y2=".8">
          <stop stopColor="#fffefa" /><stop offset=".53" stopColor="#fff9ea" />
          <stop offset=".8" stopColor="#e9c59e" /><stop offset="1" stopColor="#ab6640" />
        </linearGradient>
        <linearGradient id="ym-wing" x1=".1" y1="0" x2=".9" y2="1">
          <stop stopColor="#ffbf7f" /><stop offset=".36" stopColor="#ff8b46" />
          <stop offset=".78" stopColor="#e25c21" /><stop offset="1" stopColor="#a43713" />
        </linearGradient>
        <linearGradient id="ym-right" x1="1" y1=".2" x2=".24" y2=".88">
          <stop stopColor="#ff9d55" /><stop offset=".46" stopColor="#f0712d" />
          <stop offset="1" stopColor="#aa3710" />
        </linearGradient>
        <linearGradient id="ym-face" x1=".12" y1=".2" x2=".67" y2="1">
          <stop stopColor="#ffa962" /><stop offset=".5" stopColor="#f87935" />
          <stop offset="1" stopColor="#df501c" />
        </linearGradient>
        <filter id="ym-lift" x="-50%" y="-50%" width="200%" height="220%">
          <feDropShadow dx="1" dy="8" stdDeviation="7" floodColor="#512b0b" floodOpacity=".17" />
          <feDropShadow dx="0" dy="2" stdDeviation="1" floodColor="#522f0b" floodOpacity=".12" />
        </filter>
        <filter id="ym-fibre" x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency=".72" numOctaves="3" stitchTiles="stitch" />
          <feColorMatrix type="saturate" values="0" />
        </filter>
        <pattern id="ym-grain" patternUnits="userSpaceOnUse" width="108" height="108">
          <rect width="108" height="108" filter="url(#ym-fibre)" />
        </pattern>
        <filter id="ym-shadow" x="-50%" y="-60%" width="200%" height="240%">
          <feDropShadow dx="-5" dy="24" stdDeviation="18" floodColor="#7c3c12" floodOpacity=".32" />
          <feDropShadow dx="0" dy="5" stdDeviation="4" floodColor="#70351b" floodOpacity=".21" />
        </filter>
        <filter id="ym-seam" x="-30%" y="-30%" width="160%" height="160%">
          <feDropShadow dx="0" dy="-3" stdDeviation="4" floodColor="#702504" floodOpacity=".35" />
        </filter>
        <pattern id="ym-airmail" width="42" height="10" patternUnits="userSpaceOnUse" patternTransform="skewX(-30)">
          <path fill="#597867" d="M0 0h13v10H0z" /><path fill="#d46037" d="M21 0h13v10H21z" />
        </pattern>
        <mask id="ym-perfs">
          <path fill="white" d="M0 0h64v80H0z" />
          <path fill="none" stroke="black" strokeLinecap="round" strokeWidth="4.6" strokeDasharray=".01 7.99"
            d="M4 0h56M4 80h56M0 4v72M64 4v72" />
        </mask>
        <clipPath id="ym-pocket">
          <path d="M80 70H440V438Q440 457 421 457H99Q80 457 80 438Z" />
        </clipPath>
        <path id="ym-arc" d="M-37 0a37 37 0 1 1 74 0" />
        <path id="ym-waves" d="M40 0c25 0 28-13 53-13s33 13 55 12" />
      </defs>

      <g className="ym-route" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
        <path strokeDasharray="5 8" d="M-740 312C-400 98-89 485-101 292C-108 192-291 295-92 422S249 546 424 383C596 223 367 188 403 277C449 393 632 222 498 111" />
      </g>
      <g className="ym-flight" transform="translate(446 40) rotate(9 39 30)" filter="url(#ym-lift)">
        <path fill="#fffef4" stroke="#dcceb4" strokeWidth=".7" d="M0 22 82 0 43 65 30 36Z" />
        <path fill="#baaa91" d="M22 33 82 0 31 38 20 54Z" />
        <path fill="#877661" d="m20 54 11-16 5 8Z" />
        <path fill="#f4e7ce" d="M31 38 82 0 43 65Z" />
        <path fill="none" stroke="#fffdf1" strokeWidth="1.4" d="M31 38 80 1" />
      </g>

      {/* A two-ink landscape print tucked behind the flap. */}
      <g transform="translate(-36 46) rotate(13 171 116)">
        <rect width="357" height="232" rx="5" y="2" fill="#ba9f77" filter="url(#ym-lift)" />
        <rect width="357" height="232" rx="5" fill="#fff4db" stroke="#e0cbab" />
        <path d="M5 5H352V13H5zM5 219H352V227H5z" fill="url(#ym-airmail)" />
        <g transform="translate(18 24)">
          <rect width="210" height="184" fill="#b6c5aa" />
          <path fill="#e1d9ae" d="M0 48Q67 40 120 48T210 47V141H0Z" />
          <circle cx="83" cy="59" r="31" fill="#e57742" />
          <path d="M0 68 14 66 43 51 66 75 81 76 120 51 141 61 181 34 210 56V160H0Z" fill="#93a081" />
          <path d="M0 111 33 85 48 89 83 70 103 83 154 61 210 96V145H0Z" fill="#637e69" />
          <path d="M0 122 35 117 76 94 100 103 135 85 210 124V184H0Z" fill="#416054" />
          <path d="M0 144 101 118 210 127V184H0Z" fill="#c3cab1" />
          <path d="M6 148h86m-42-9h68m-81 17h70m-94 8h57M4 64h82M17 59h48M109 33h70M115 29h39" fill="none" stroke="#fff0c9" opacity=".78" strokeWidth="1.4" />
          <path fill="#2d5147" d="M0 150 16 141 23 148 65 164 123 178 210 168V184H0Z" />
          {[7, 18, 32, 43, 61].map((x, i) => (
            <path key={x} transform={`translate(${x} ${150 + i * 5}) scale(${[.9, 1.5, 1.1, .72, .55][i]})`}
              fill="#2d5147" d="M0 0v-6h-8l5-10h-3l5-9h-3l5-15 5 15H3l5 9H5l6 10H2V0Z" />
          ))}
          <path d="M26 31q6-1 9 4 2-6 8-7m3-10q4 0 6 3 1-4 6-5" stroke="#46594c" strokeWidth="1.6" fill="none" />
          <rect x="5" y="5" width="200" height="174" fill="none" stroke="#fff3d7" opacity=".72" />
        </g>
        <path d="M241 24v183M255 115h80m-80 17h80m-80 17h80" stroke="#b4a182" fill="none" />
        <rect x="292" y="25" width="45" height="54" fill="none" stroke="#9a9e7c" strokeDasharray="3 2" />
        <rect width="357" height="232" rx="5" fill="url(#ym-grain)" opacity=".23" />
      </g>

      <g transform="rotate(-9 260 300)">
        <g filter="url(#ym-shadow)">
          <path d="M80 253Q80 243 92 234L239 118Q260 101 281 118L428 234Q440 243 440 253V440Q440 460 420 460H100Q80 460 80 440Z"
            fill="url(#ym-lining)" stroke="#b94619" strokeWidth="1.5" />
          <path d="M81 250Q82 243 93 235L240 119Q260 103 280 119L427 235Q438 243 439 250"
            fill="none" stroke="#ffda98" strokeWidth="2.5" />
          <path d="M84 252 245 128Q260 116 275 128L436 252" fill="none" stroke="#8b380e" opacity=".38" />
          <path d="M81 250H439V422H81Z" fill="#7e2c0b" opacity=".33" />
        </g>

        <g clipPath="url(#ym-pocket)">
          <g className="ym-insert">
            <g transform="rotate(4 260 270)">
              <rect x="115" y="150" width="292" height="276" rx="13" fill="#6f3415" opacity=".25" />
              <rect x="112" y="143" width="292" height="276" rx="12" fill="url(#ym-paper)" stroke="#fff" strokeWidth="2" />
              <path d="M115 158Q115 146 127 146H390" fill="none" stroke="#fff" strokeWidth="3" />
              <path d="M135 173h60m-60 10h39" fill="none" stroke="#d1bea4" strokeWidth="4" strokeLinecap="round" />
              <path d="M133 282h250m-250 1h250" fill="none" stroke="#9e704c" opacity=".15" />
              <path d="M133 284h250" stroke="#fff" />
              <rect x="112" y="143" width="292" height="276" rx="12" fill="url(#ym-grain)" opacity=".095" />
              <g transform="translate(204 178)" color="#c14720">
                <YuondMark size={108} />
              </g>
              <g transform="translate(327 156) rotate(7 32 40)">
                <g mask="url(#ym-perfs)">
                  <path fill="#d04c26" d="M0 0h64v80H0z" />
                  <path fill="none" stroke="#ffe4cb" d="M6 6h52v68H6z" />
                  <circle cx="39" cy="29" r="12" fill="#ffd199" />
                  <path fill="#fff1d8" d="M9 53 24 32 35 44 45 37 55 53Z" />
                  <path d="M10 57h44M10 61h30" stroke="#ffdaba" strokeWidth="2" />
                  <path d="M12 15h11" stroke="#fff1db" strokeWidth="3" />
                </g>
              </g>
            </g>
          </g>
          <path d="M80 244 282 374 119 470H80Z" fill="url(#ym-wing)" filter="url(#ym-seam)" />
          <path d="M440 244 238 374 401 470H440Z" fill="url(#ym-right)" filter="url(#ym-seam)" />
          <path d="M81 245 260 360 439 245" stroke="#ffce94" strokeWidth="2" fill="none" />
          <path d="M81 248V440Q81 456 100 456H420Q439 456 439 440V248" fill="none" stroke="#ffedca" opacity=".52" strokeWidth="2" />
          <path d="M74 457 238 341Q260 325 282 341L446 457V470H74Z" fill="url(#ym-face)" filter="url(#ym-seam)" />
          <path d="M84 451 238 342Q260 326 282 342L436 451" fill="none" stroke="#ffca92" strokeWidth="2" />
          <path d="M91 450 240 345Q260 331 280 345L429 450" fill="none" stroke="#fff2d7" opacity=".34" />
          <path d="M96 455H424" stroke="#ffa16a" strokeWidth="2" />
          <path d="M80 244 260 359 440 244V460H80Z" fill="url(#ym-grain)" opacity=".19" />
        </g>
      </g>

      <g transform="translate(435 447) rotate(-17)" className="ym-postmark">
        <g fill="none" stroke="currentColor">
          <circle r="51" strokeWidth="2.4" /><circle r="46" /><circle r="30" strokeWidth="1.6" />
          <g strokeWidth="2">
            <use href="#ym-waves" y="-10" /><use href="#ym-waves" /><use href="#ym-waves" y="10" />
          </g>
          <path d="M-18 0H18M-12 6H12M-6 12H6M-6-10H6" strokeWidth="3" />
        </g>
        <g fill="currentColor" fontFamily="Arial, sans-serif" fontSize="10" fontWeight="700" letterSpacing="1.8" textAnchor="middle">
          <text><textPath href="#ym-arc" startOffset="50%">YUOND MAIL</textPath></text>
          <text transform="rotate(180)"><textPath href="#ym-arc" startOffset="50%">AIR MAIL</textPath></text>
        </g>
      </g>
    </svg>
  );
});
