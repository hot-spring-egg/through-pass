import { useLayoutEffect, useRef } from "preact/hooks";

// USB・Bluetooth のバーコードリーダーは、読み取った文字をキーボードとして素早く打ち込む。
// 文字入力欄の外で、短い間隔で続けて打ち込まれた文字をまとめて受け取る。

const GAP_MS = 200; // これより間があいたら、別の入力として始め直す
const MIN_WITH_ENTER = 30; // 最後に Enter（または Tab）が来たときの最短の長さ
const MIN_WITHOUT_ENTER = 100; // Enter を送らない設定のリーダーのとき
const IDLE_MS = 300;
const NOT_TEXT = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"]);

export function useKeyboardScanner(onText: (text: string) => void, enabled: boolean) {
  const cb = useRef(onText);
  cb.current = onText;
  // 画面に出た時点で受け付けられるよう、描画と同時に（useLayoutEffect で）聞き始める
  useLayoutEffect(() => {
    if (!enabled) return;
    let buf = "";
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = (min: number) => {
      const t = buf;
      buf = "";
      clearTimeout(timer);
      if (t.length >= min) cb.current(t);
    };
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      // 文字を打つ欄（受付の名前など）では、ふつうに入力できるようにする
      if (el && (el.isContentEditable || el.tagName === "TEXTAREA" || (el instanceof HTMLInputElement && !NOT_TEXT.has(el.type)))) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const now = performance.now();
      if (now - last > GAP_MS) buf = "";
      last = now;
      if (e.key === "Enter" || e.key === "Tab") {
        // 読み取りの最後の Enter で、選んでいるボタンが押されないようにする
        if (buf.length >= MIN_WITH_ENTER) {
          e.preventDefault();
          e.stopPropagation();
          flush(MIN_WITH_ENTER);
        } else buf = "";
        return;
      }
      if (e.key.length !== 1) return;
      e.preventDefault();
      buf += e.key;
      clearTimeout(timer);
      timer = setTimeout(() => flush(MIN_WITHOUT_ENTER), IDLE_MS);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      clearTimeout(timer);
    };
  }, [enabled]);
}
