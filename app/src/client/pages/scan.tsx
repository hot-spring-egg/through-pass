import jsQR from "jsqr";
import { render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ChildWindow, Level } from "../../shared/judge";
import { api, ApiError, errorText } from "../lib/api";
import { goLogin } from "../lib/passkey";
import "../style.css";

// 受付：保護者のQRを読み取って判定する

type Me = { label: string; role: string; school: string };
type Ev = { id: string; name: string; date: string; exitCheck: boolean };
type ScanResult = {
  level: Level;
  codes: string[];
  messages: string[];
  children: string[];
  windows: ChildWindow[];
  slotNo: number | null;
  pendingId: string | null;
  recorded: boolean;
};
type Stats = { slots: { id: string; label: string; exitTime: string; entered: number; inside: number; overdue: string[] }[]; exitCheck: boolean };

const HEAD: Record<Level, string> = { ok: "✅ 入校可", warn: "⚠ 確認してください", ng: "❌ 入校不可" };

type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };

function useScanner(onCode: (text: string) => void, paused: boolean, active: boolean) {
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

function Scan() {
  const [me, setMe] = useState<Me | null>(null);
  const [events, setEvents] = useState<Ev[] | null>(null);
  const [eventId, setEventId] = useState<string>("");
  const [mode, setMode] = useState<"entry" | "exit">("entry");
  const [result, setResult] = useState<ScanResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const lastCode = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    api<Me>("/api/staff/me")
      .then((m) => {
        setMe(m);
        return api<{ events: Ev[] }>("/api/scan/events");
      })
      .then((r) => {
        setEvents(r.events);
        if (r.events.length === 1) setEventId(r.events[0].id);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) goLogin();
        else setError(errorText(e));
      });
  }, []);

  const event = events?.find((e) => e.id === eventId) ?? null;

  const loadStats = useCallback(() => {
    if (!eventId) return;
    api<Stats>(`/api/scan/events/${eventId}/stats`).then(setStats).catch(() => {});
  }, [eventId]);
  useEffect(() => {
    loadStats();
    const t = setInterval(loadStats, 30_000);
    return () => clearInterval(t);
  }, [loadStats]);

  const clearResult = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    setResult(null);
    setError("");
  }, []);

  const onCode = useCallback(
    async (text: string) => {
      if (!eventId || busy || result) return;
      const now = Date.now();
      if (lastCode.current.text === text && now - lastCode.current.at < 5000) return;
      lastCode.current = { text, at: now };
      setBusy(true);
      try {
        const r = await api<ScanResult>("/api/scan", { body: { token: text, eventId, mode } });
        setResult(r);
        navigator.vibrate?.(r.level === "ok" ? 80 : [80, 60, 80]);
        if (r.level === "ok") timer.current = setTimeout(clearResult, 2500);
        if (r.recorded) loadStats();
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) goLogin();
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    [eventId, mode, busy, result, clearResult, loadStats],
  );

  const { videoRef, camError } = useScanner(onCode, !!result || busy, !!eventId);

  async function confirmPending() {
    if (!result?.pendingId) return;
    setBusy(true);
    try {
      await api("/api/scan/confirm", { body: { pendingId: result.pendingId } });
      loadStats();
      clearResult();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header class="bar">
        <h1>受付{event ? `：${event.name}` : ""}</h1>
        {me && <span class="muted small">{me.label}</span>}
      </header>
      <main>
        {events && events.length === 0 && <div class="notice info">今日の公開中の行事はありません。</div>}
        {events && events.length > 1 && (
          <label class="field">
            <span>行事</span>
            <select value={eventId} onChange={(e) => setEventId((e.target as HTMLSelectElement).value)} style="width:100%">
              <option value="">選んでください</option>
              {events.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {event?.exitCheck && (
          <div class="tabs" style="margin:8px 0">
            <button class={mode === "entry" ? "active" : ""} onClick={() => setMode("entry")}>
              入場
            </button>
            <button class={mode === "exit" ? "active" : ""} onClick={() => setMode("exit")}>
              退場
            </button>
          </div>
        )}

        {eventId && (
          <>
            <video ref={videoRef} class="scanner" playsInline muted />
            {camError && <div class="notice ng">{camError}</div>}
            {!result && !camError && <p class="muted center small">{mode === "exit" ? "【退場】" : "【入場】"}保護者のQRをカメラに向けてください</p>}
          </>
        )}

        {result && (
          <div class={`result ${result.level}`} data-testid="scan-result">
            <div class="head">{mode === "exit" && result.level === "ok" ? "✅ 退場を記録しました" : HEAD[result.level]}</div>
            {result.level !== "ok" && result.messages.map((m) => <div key={m}>{m}</div>)}
            {result.codes.includes("reentry") && <div>再入場です</div>}
            {result.children.length > 0 && (
              <div style="margin-top:8px">
                <strong>{result.children.join("・")}</strong>
                {result.slotNo !== null && <span>　家族{result.slotNo}</span>}
              </div>
            )}
            {result.windows.length > 1 && (
              <div class="small">
                {result.windows.map((w) => (
                  <div key={w.child}>
                    {w.child.split(" ")[0]}：{w.entryOpen}〜{w.exitTime}
                  </div>
                ))}
              </div>
            )}
            <div class="row" style="margin-top:12px">
              {result.level === "warn" && result.pendingId && (
                <button disabled={busy} onClick={confirmPending}>
                  許可して記録
                </button>
              )}
              <button class="secondary" onClick={clearResult}>
                {result.level === "warn" ? "入校不可（記録しない）" : "次へ"}
              </button>
            </div>
          </div>
        )}
        {error && <div class="notice ng">{error}</div>}

        {stats && (
          <div class="card">
            <h3 style="margin-top:0">時間枠ごとの状況</h3>
            <table>
              <thead>
                <tr>
                  <th>時間枠</th>
                  <th>入場</th>
                  <th>校内</th>
                  {stats.exitCheck && <th>退場時刻超過</th>}
                </tr>
              </thead>
              <tbody>
                {stats.slots.map((s) => (
                  <tr key={s.id}>
                    <td>
                      {s.label}
                      <div class="muted small">退場 {s.exitTime}</div>
                    </td>
                    <td>{s.entered}</td>
                    <td>{s.inside}</td>
                    {stats.exitCheck && (
                      <td>
                        {s.overdue.length}
                        {s.overdue.length > 0 && <div class="small">{s.overdue.join("、")}</div>}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p class="center small">
          <a href="/staff">アカウント</a>
        </p>
      </main>
    </>
  );
}

render(<Scan />, document.getElementById("app")!);
