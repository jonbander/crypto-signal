'use client';

import { useMemo } from 'react';

export interface ChartCandle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  let prev = values[0];
  const out = [prev];
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** رسم شموع يابانية + متوسطان + أعمدة حجم */
export default function Chart({ candles }: { candles: ChartCandle[] }) {
  const view = useMemo(() => {
    if (!candles || candles.length < 2) return null;
    const W = 360;
    const H = 210;
    const priceH = 158;
    const volH = 38;
    const n = candles.length;
    const step = W / n;
    const bodyW = Math.max(1.5, step * 0.62);

    let min = Infinity;
    let max = -Infinity;
    for (const c of candles) {
      if (c.l < min) min = c.l;
      if (c.h > max) max = c.h;
    }
    const pad = (max - min) * 0.06 || max * 0.01;
    min -= pad;
    max += pad;
    const y = (p: number) => priceH - ((p - min) / (max - min)) * priceH + 4;

    const closes = candles.map((c) => c.c);
    const e9 = ema(closes, 9);
    const e21 = ema(closes, 21);
    const line = (arr: number[]) =>
      arr.map((v, i) => `${(i * step + step / 2).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

    const maxVol = Math.max(...candles.map((c) => c.v), 1);
    const vy = (v: number) => H - (v / maxVol) * volH;

    // خطوط الشبكة السعرية (5 مستويات)
    const grid: number[] = [];
    for (let g = 0; g <= 4; g++) {
      grid.push(min + ((max - min) * g) / 4);
    }

    return { W, H, step, bodyW, y, vy, grid, e9line: line(e9), e21line: line(e21), min, max };
  }, [candles]);

  if (!view) return <div className="empty">لا تتوفر بيانات للرسم</div>;

  const fmt = (p: number) => {
    if (p >= 1000) return p.toFixed(0);
    if (p >= 10) return p.toFixed(2);
    if (p >= 0.1) return p.toFixed(3);
    return p.toFixed(5);
  };

  const last = candles[candles.length - 1];

  return (
    <svg viewBox={`0 0 ${view.W} ${view.H}`} style={{ width: '100%', display: 'block' }} preserveAspectRatio="none">
      {/* شبكة السعر */}
      {view.grid.map((g, i) => (
        <line key={i} x1="0" x2={view.W} y1={view.y(g)} y2={view.y(g)} stroke="#20252c" strokeWidth="0.8" strokeDasharray="2 3" />
      ))}
      {/* أعمدة الحجم */}
      {candles.map((c, i) => (
        <rect
          key={`v${i}`}
          x={i * view.step + (view.step - view.bodyW) / 2}
          y={view.vy(c.v)}
          width={view.bodyW}
          height={view.H - view.vy(c.v)}
          fill={c.c >= c.o ? '#0ecb81' : '#f6465d'}
          opacity="0.28"
        />
      ))}
      {/* الشموع */}
      {candles.map((c, i) => {
        const up = c.c >= c.o;
        const color = up ? '#0ecb81' : '#f6465d';
        const x = i * view.step + view.step / 2;
        const bodyTop = view.y(Math.max(c.o, c.c));
        const bodyH = Math.max(1, view.y(Math.min(c.o, c.c)) - bodyTop);
        return (
          <g key={i}>
            <line x1={x} x2={x} y1={view.y(c.h)} y2={view.y(c.l)} stroke={color} strokeWidth="0.9" />
            <rect x={x - view.bodyW / 2} y={bodyTop} width={view.bodyW} height={bodyH} fill={color} rx="0.6" />
          </g>
        );
      })}
      {/* المتوسطان */}
      <polyline points={view.e9line} fill="none" stroke="#f0b90b" strokeWidth="1.3" opacity="0.9" />
      <polyline points={view.e21line} fill="none" stroke="#3273f6" strokeWidth="1.3" opacity="0.8" />
      {/* السعر الأخير */}
      <line x1="0" x2={view.W} y1={view.y(last.c)} y2={view.y(last.c)} stroke="#eaecef" strokeWidth="0.7" strokeDasharray="4 3" opacity="0.5" />
      <rect x={view.W - 46} y={view.y(last.c) - 7} width="46" height="14" rx="3" fill="#eaecef" />
      <text x={view.W - 23} y={view.y(last.c) + 3.5} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#0b0e11">
        {fmt(last.c)}
      </text>
    </svg>
  );
}
