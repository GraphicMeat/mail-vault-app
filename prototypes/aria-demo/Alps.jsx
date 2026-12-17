import React from 'react';

// Original illustration for the sample newsletter.
export default function Alps() {
  return (
    <svg
      className="alps"
      viewBox="0 0 900 340"
      role="img"
      aria-label="Sunset over an alpine lake in the Dolomites"
    >
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor="#574b92" />
          <stop offset=".36" stopColor="#d586aa" />
          <stop offset=".62" stopColor="#ffba89" />
          <stop offset=".73" stopColor="#ffdc99" />
          <stop offset="1" stopColor="#735d9d" />
        </linearGradient>
        <filter id="grain">
          <feTurbulence baseFrequency=".54" numOctaves="3" stitchTiles="stitch" />
        </filter>
        <path
          id="pine"
          d="M0 0l-6 22 3-2-7 15 5-2-9 17 7-3-10 18 14-4v12h6V61l13 4-9-18 7 3-9-17 5 2-7-15 3 2Z"
        />
      </defs>
      <rect width="900" height="340" fill="url(#sky)" />
      <circle cx="755" cy="110" r="52" fill="#fff1ba" />
      <path
        fill="#ffc8ac"
        opacity=".54"
        d="M470 116l90-6 25 3 120 2-119 3ZM678 92l124-8 98 6-115 3ZM0 100l126 4 120 8-246-4Z"
      />
      <path
        fill="#b17293"
        d="M0 136l243 24 74-22 41 13 61-19 62 37 46-14 40 14 29-8 48 30 55-38 15 4 98-54 88 53v81H0Z"
      />
      <path
        fill="#795785"
        d="M0 92l76 33 60-13 79 56 70-12 73 43 47-17 42 17 78-22 17-11 60 41 31 7 96-55 17-1 48-40 106-39v155H0Z"
      />
      <path
        fill="#483b70"
        d="M0 62l56 31 16-2 68 49 32 10 54 35 73 7 41 14 77 17 99 16H0ZM900 125l-46 5-32 31-37 5-33 23-25 3-64 27-102 18h339Z"
      />
      <path fill="#302952" d="M0 150l146 43 48 28 141 24-335 10ZM900 186l-65 12-55 25-97 19 217 11Z" />
      {Array.from({ length: 55 }, (_, i) => (
        <rect
          key={i}
          x={735 + Math.sin(i * 74) * (12 + i)}
          y={240 + i * 1.8}
          width={8 + (i % 8) * 4}
          height="1.3"
          fill="#ffe4ac"
          opacity=".65"
        />
      ))}
      <g fill="#191933">
        <path d="M0 204l140 42 149 53 196 41H0ZM900 225l-85 35-70 54-96 26h251Z" />
        {Array.from({ length: 105 }, (_, i) => {
          const x = i * 3.4,
            scale = (1 - x / 365) * (0.45 + Math.sin(23 * i) ** 2 * 1.7);
          return (
            <use
              key={i}
              href="#pine"
              transform={`translate(${x} ${218 + x * 0.33 - 63 * scale}) scale(${scale})`}
            />
          );
        })}
        {Array.from({ length: 60 }, (_, i) => {
          const scale = (1 - i / 61) * (0.4 + Math.sin(14 * i) ** 2 * 1.4);
          return (
            <use
              key={i}
              href="#pine"
              transform={`translate(${900 - i * 3.4} ${241 + i * 1.9 - 63 * scale}) scale(${scale})`}
            />
          );
        })}
      </g>
      <rect width="100%" height="100%" filter="url(#grain)" opacity=".14" />
      <g fill="#fff9ee" textAnchor="middle">
        <text x="450" y="84" fontSize="15" fontWeight="600" letterSpacing="5">
          FIELD NOTES / 08
        </text>
        <text
          x="450"
          y="166"
          style={{ filter: 'drop-shadow(0 2px 6px #50244780)' }}
          fontFamily="Georgia, serif"
          fontSize="78"
          letterSpacing="-3"
        >
          The Dolomites
        </text>
      </g>
    </svg>
  );
}
