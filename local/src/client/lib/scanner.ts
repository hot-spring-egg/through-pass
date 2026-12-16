import jsQR from "jsqr";
import { useEffect, useRef, useState } from "preact/hooks";

// カメラでQRを読み取る（BarcodeDetector があれば使い、なければ jsQR）

type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };

export function useScanner(onCode: (text: string) => void, paused: boolean, active: boolean) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [camError, setCamError] = useState("");
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const cbRef = useRef(onCode);
  cbRef.current = onCode;

  useEffect(() => {
    if (!active) return;
    let stream: MediaStream | null = null;
    let stop = false;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    const BD = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
    const detector = BD ? new BD({ formats: ["qr_code"] }) : null;

    async function loop() {
      if (stop) return;
      const v = videoRef.current;
      if (v && v.readyState >= 2 && !pausedRef.current) {
        try {
          let text: string | null = null;
          if (detector) {
            const found = await detector.detect(v);
            text = found[0]?.rawValue ?? null;
          } else {
            const w = 640;
            const h = Math.round((v.videoHeight / v.videoWidth) * w) || 480;
            canvas.width = w;
            canvas.height = h;
            ctx.drawImage(v, 0, 0, w, h);
            const img = ctx.getImageData(0, 0, w, h);
            text = jsQR(img.data, w, h, { inversionAttempts: "dontInvert" })?.data ?? null;
          }
          if (text) cbRef.current(text);
        } catch {
          /* 次のフレームで再試行 */
        }
      }
      setTimeout(loop, 200);
    }

    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
      .then((s) => {
        // 起動を待っている間に止められていたら、すぐ止める（カメラが動いたままにならないように）
        if (stop) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        if (videoRef.current) {
          videoRef.current.srcObject = s;
          videoRef.current.play().catch(() => {});
        }
        loop();
      })
      .catch(() => setCamError("カメラを使えません。ブラウザの設定でカメラを許可してください。"));
    if (!navigator.mediaDevices) setCamError("このブラウザではカメラを使えません（https で開いてください）。");
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [active]);

  return { videoRef, camError };
}

