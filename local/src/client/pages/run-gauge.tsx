// QRの残り時間のゲージ：子どもが学校に向かって走っていき、学校に着くと新しいQRに変わる。
// 子どもと学校の間の道のりが、残りの時間。

function School() {
  return (
    <svg class="run-school" viewBox="0 0 32 32" aria-hidden="true">
      <path d="M16 2v6" stroke="#1c2433" stroke-width="1.2" />
      <path d="M16 2.2h5l-1.3 1.4 1.3 1.4h-5z" fill="#e5484d" />
      <rect x="2" y="15" width="28" height="15" rx="1" fill="#fff3d6" stroke="#1c2433" stroke-width="1.3" />
      <path d="M1.5 15.5h29" stroke="#c2410c" stroke-width="2.2" stroke-linecap="round" />
      <path d="M10 30V13l6-5 6 5v17z" fill="#fde7c2" stroke="#1c2433" stroke-width="1.3" stroke-linejoin="round" />
      <path d="M9 13.4l7-5.9 7 5.9" fill="none" stroke="#c2410c" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
      <circle cx="16" cy="15.5" r="2.4" fill="#fff" stroke="#1c2433" stroke-width="1" />
      <path d="M16 14.2v1.4h1.1" fill="none" stroke="#1c2433" stroke-width="0.8" stroke-linecap="round" />
      <rect x="4" y="18.5" width="3.5" height="3" fill="#7cc4f2" />
      <rect x="4" y="24" width="3.5" height="3" fill="#7cc4f2" />
      <rect x="24.5" y="18.5" width="3.5" height="3" fill="#7cc4f2" />
      <rect x="24.5" y="24" width="3.5" height="3" fill="#7cc4f2" />
      <rect x="13.6" y="23" width="4.8" height="7" rx="0.6" fill="#8a5a2b" />
    </svg>
  );
}

/** 右を向いて走る子ども（黄色い帽子とランドセル）。足は2つの形を交互に出して走っているように見せる */
function Kid() {
  const ink = "#1c2433";
  const skin = "#ffd9b8";
  return (
    <svg class="run-kid-svg" viewBox="0 0 36 40" aria-hidden="true">
      {/* 足（2コマ） */}
      <g class="run-legs-a" stroke={ink} stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <path d="M19 26l5 4.5-1 5" stroke="#3a4a6b" />
        <path d="M17 26l-4 5-4.5 0.5" stroke="#3a4a6b" />
        <path d="M21.5 35.5h3" stroke={ink} stroke-width="3" />
        <path d="M8 31.5v-2.5" stroke={ink} stroke-width="3" />
      </g>
      <g class="run-legs-b" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" fill="none">
        <path d="M18.5 26l2.5 5.5-0.5 4.5" stroke="#3a4a6b" />
        <path d="M17.5 26l-1.5 5.5-2.5 4" stroke="#3a4a6b" />
        <path d="M19.5 36h3" stroke={ink} stroke-width="3" />
        <path d="M11.5 35.5h3" stroke={ink} stroke-width="3" />
      </g>
      {/* うしろの腕 */}
      <path d="M17 18.5l-4 3.5 1 3" stroke={skin} stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none" />
      {/* ランドセル */}
      <rect x="9" y="15" width="7.5" height="9.5" rx="2.2" fill="#e5484d" stroke={ink} stroke-width="1.1" />
      <path d="M9.6 18.2h6.3" stroke="#b42318" stroke-width="1" />
      {/* 体（体操服） */}
      <path d="M15 16.5c1.5-1.5 5-1.6 6.5 0l1 9.5h-9z" fill="#fff" stroke={ink} stroke-width="1.2" stroke-linejoin="round" />
      <path d="M13.5 24.5h9.2v2.2h-9.2z" fill="#3a4a6b" />
      {/* 前の腕 */}
      <path d="M20 18l4.5 2 2-3" stroke={skin} stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none" />
      {/* 顔 */}
      <circle cx="20" cy="9.6" r="6.8" fill={skin} stroke={ink} stroke-width="1.1" />
      <circle cx="23.4" cy="9.8" r="1" fill={ink} />
      <circle cx="24" cy="12.4" r="1.3" fill="#ff9fa0" opacity="0.8" />
      <path d="M22.4 13.9q1 .8 2 0" stroke={ink} stroke-width="0.8" fill="none" stroke-linecap="round" />
      {/* 黄色い通学帽 */}
      <path d="M13.2 8.6a6.9 6.9 0 0 1 13.4-.8z" fill="#ffd21f" stroke={ink} stroke-width="1.1" stroke-linejoin="round" />
      <path d="M25.6 7.8h4.2" stroke={ink} stroke-width="1.6" stroke-linecap="round" />
      {/* 風の線 */}
      <path d="M2.5 14h4M1 18h4.5M3 22h3" stroke="#9aa6b8" stroke-width="1.2" stroke-linecap="round" class="run-wind" />
    </svg>
  );
}

export function RunGauge({ left, total }: { left: number; total: number }) {
  const p = Math.min(1, Math.max(0, (total - left) / total)); // 走った道のり（0〜1）
  // 新しいQRになったら、子どもはスタートに戻る（後ろ向きに走って見えないよう、動きを付けずに戻す）
  const jump = left >= total;
  const pos = { "--p": String(p), transition: jump ? "none" : undefined } as Record<string, string | undefined>;
  return (
    <div class="run" aria-hidden="true">
      <div class="run-track">
        <div class="run-road" />
        <div class="run-rest" style={pos} />
        <div class="run-kid" style={pos}>
          <Kid />
        </div>
      </div>
      <School />
    </div>
  );
}
