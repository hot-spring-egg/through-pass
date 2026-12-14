import { render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { useScanner } from "../lib/scanner";
import type { ChildWindow, Level } from "../../shared/judge";
import { judgeOffline } from "../../shared/offline";
import { jstNow } from "../../shared/time";
import { api, ApiError, errorText } from "../lib/api";
import { registerServiceWorker } from "../lib/env";
import {
  downloadPackage,
  enqueue,
  isNetworkError,
  listQueue,
  loadMeta,
  loadPackage,
  newClientId,
  purgeOldPackages,
  saveMeta,
  serverNowSec,
  syncQueue,
} from "../lib/offline-store";
import { goLogin } from "../lib/passkey";
import "../style.css";

// 受付：保護者のQRを読み取って判定する。
// 通信できないときは、取り込んでおいた判定用データで端末の中で判定し、記録は通信が戻ったら送る（設計書 6章）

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
  /** 端末の中で判定した */
  offline?: boolean;
  /** 紙のQR */
  paper?: boolean;
};
type Stats = { slots: { id: string; label: string; exitTime: string; entered: number; inside: number; overdue: string[] }[]; exitCheck: boolean };
type PkgInfo = { fetchedAt: number; families: number };
/** 端末で判定した ⚠ を、許可して記録するための情報 */
type OfflinePending = { token: string; slotId: string; familyId: string; mode: "entry" | "exit" };

const HEAD: Record<Level, string> = { ok: "✅ 入校可", warn: "⚠ 確認してください", ng: "❌ 入校不可" };
const SCAN_TIMEOUT_MS = 6000;
const PACKAGE_REFRESH_MS = 5 * 60_000;

function hhmm(ms: number): string {
  return jstNow(new Date(ms)).hhmm;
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
  const [offline, setOffline] = useState(false);
  const [pkgInfo, setPkgInfo] = useState<PkgInfo | null>(null);
  const [pending, setPending] = useState(0);
  const [rejected, setRejected] = useState(0);
  const [needLogin, setNeedLogin] = useState(false);
  const offlinePending = useRef<OfflinePending | null>(null);
  const lastCode = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncing = useRef(false);

  const refreshPending = useCallback(() => {
    listQueue()
      .then((q) => setPending(q.length))
      .catch(() => {});
  }, []);

  useEffect(() => {
    purgeOldPackages().catch(() => {});
    refreshPending();
    (async () => {
      const today = jstNow().date;
      try {
        const m = await api<Me>("/api/staff/me");
        setMe(m);
        const r = await api<{ events: Ev[] }>("/api/scan/events");
        setEvents(r.events);
        if (r.events.length === 1) setEventId(r.events[0].id);
        saveMeta("me", m).catch(() => {});
        saveMeta("events", { date: today, events: r.events }).catch(() => {});
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return goLogin();
        if (!isNetworkError(e)) return setError(errorText(e));
        // 通信できない：前に開いたときの行事のうち、判定用データがあるものだけで受付を続ける
        const m = await loadMeta<Me>("me").catch(() => null);
        const ev = await loadMeta<{ date: string; events: Ev[] }>("events").catch(() => null);
        const usable: Ev[] = [];
        for (const x of ev?.date === today ? ev.events : []) if (await loadPackage(x.id).catch(() => null)) usable.push(x);
        setOffline(true);
        if (!m || usable.length === 0) return setError("通信できません。この端末には今日のオフライン用データがありません");
        setMe(m);
        setEvents(usable);
        if (usable.length === 1) setEventId(usable[0].id);
      }
    })();
  }, [refreshPending]);

  const event = events?.find((e) => e.id === eventId) ?? null;

  // 判定用データ：行事を選んだら取り込み、5分ごとに取り直す（通信できるときだけ）
  useEffect(() => {
    if (!eventId) return;
    let alive = true;
    loadPackage(eventId)
      .then((p) => alive && p && setPkgInfo({ fetchedAt: p.fetchedAt, families: p.pkg.families.length }))
      .catch(() => {});
    let first = true;
    const fetchPkg = () =>
      downloadPackage(eventId, !first)
        .then((p) => {
          first = false;
          if (alive) setPkgInfo({ fetchedAt: p.fetchedAt, families: p.pkg.families.length });
        })
        .catch(() => {});
    fetchPkg();
    const t = setInterval(fetchPkg, PACKAGE_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [eventId]);

  // 時間枠ごとの状況（通信できるかどうかの確認も兼ねる）
  const loadStats = useCallback(() => {
    if (!eventId) return;
    api<Stats>(`/api/scan/events/${eventId}/stats`, { timeoutMs: SCAN_TIMEOUT_MS })
      .then((s) => {
        setStats(s);
        setOffline(false);
      })
      .catch((e) => {
        if (isNetworkError(e)) setOffline(true);
      });
  }, [eventId]);
  useEffect(() => {
    loadStats();
    const t = setInterval(loadStats, 30_000);
    return () => clearInterval(t);
  }, [loadStats]);

  // 送っていない記録を送る
  const sync = useCallback(async () => {
    if (syncing.current) return;
    syncing.current = true;
    try {
      if ((await listQueue()).length === 0) return;
      const r = await syncQueue();
      setOffline(false);
      setNeedLogin(false);
      if (r.rejected > 0) setRejected((n) => n + r.rejected);
      loadStats();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setNeedLogin(true);
      else if (isNetworkError(e)) setOffline(true);
    } finally {
      syncing.current = false;
      refreshPending();
    }
  }, [loadStats, refreshPending]);
  useEffect(() => {
    if (!offline) sync();
  }, [offline, sync]);
  useEffect(() => {
    const goOnline = () => {
      loadStats();
      sync();
    };
    const goOffline = () => setOffline(true);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    const t = setInterval(() => pending > 0 && sync(), 20_000);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
      clearInterval(t);
    };
  }, [loadStats, sync, pending]);

  const clearResult = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    offlinePending.current = null;
    setResult(null);
    setError("");
  }, []);

  const show = useCallback(
    (r: ScanResult) => {
      setResult(r);
      navigator.vibrate?.(r.level === "ok" ? 80 : [80, 60, 80]);
      if (r.level === "ok") timer.current = setTimeout(clearResult, 2500);
    },
    [clearResult],
  );

  /** 端末の中で判定する */
  const scanOffline = useCallback(
    async (text: string) => {
      const p = await loadPackage(eventId);
      if (!p) {
        setError("通信できません。この行事のオフライン用データがないため、判定できません");
        return;
      }
      const r = await judgeOffline(p.pkg, text, mode, serverNowSec(p), await listQueue());
      const res: ScanResult = { ...r, pendingId: null, recorded: false, offline: true };
      if (r.slotId && r.familyId && r.level !== "ng") {
        const rec = { token: text, slotId: r.slotId, familyId: r.familyId, mode };
        if (r.level === "ok") {
          await enqueue({ ...rec, clientId: newClientId(), eventId, at: new Date(serverNowSec(p) * 1000).toISOString(), override: false });
          res.recorded = true;
          refreshPending();
        } else {
          offlinePending.current = rec;
          res.pendingId = "offline";
        }
      }
      show(res);
    },
    [eventId, mode, show, refreshPending],
  );

  const onCode = useCallback(
    async (text: string) => {
      if (!eventId || busy || result) return;
      const now = Date.now();
      if (lastCode.current.text === text && now - lastCode.current.at < 5000) return;
      lastCode.current = { text, at: now };
      setBusy(true);
      try {
        if (!offline) {
          try {
            const r = await api<ScanResult>("/api/scan", { body: { token: text, eventId, mode }, timeoutMs: SCAN_TIMEOUT_MS });
            show(r);
            if (r.recorded) loadStats();
            if (pending > 0) sync();
            return;
          } catch (e) {
            if (e instanceof ApiError && e.status === 401) return goLogin();
            if (!isNetworkError(e)) return setError(errorText(e));
            setOffline(true);
          }
        }
        await scanOffline(text);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    [eventId, mode, busy, result, offline, pending, show, loadStats, sync, scanOffline],
  );

  const { videoRef, camError } = useScanner(onCode, !!result || busy, !!eventId);

  async function confirmPending() {
    if (!result?.pendingId) return;
    setBusy(true);
    try {
      if (result.offline) {
        const rec = offlinePending.current;
        const p = await loadPackage(eventId);
        if (!rec || !p) return;
        await enqueue({ ...rec, clientId: newClientId(), eventId, at: new Date(serverNowSec(p) * 1000).toISOString(), override: true });
        refreshPending();
      } else {
        await api("/api/scan/confirm", { body: { pendingId: result.pendingId } });
        loadStats();
      }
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
        {offline && (
          <span class="badge warn" data-testid="offline-badge">
            オフライン
          </span>
        )}
        {me && <span class="muted small">{me.label}</span>}
      </header>
      <main>
        {eventId && (
          <div class="small muted" data-testid="offline-status" style="margin:4px 0">
            {pkgInfo ? `オフライン用データ：${hhmm(pkgInfo.fetchedAt)} 取得（対象 ${pkgInfo.families}家族）` : "オフライン用データ：まだありません"}
            {offline && "　通信できないため、この端末の中で判定しています"}
          </div>
        )}
        {pending > 0 && (
          <div class="notice info" data-testid="pending-records">
            送信していない記録：{pending}件{offline ? "（通信が戻ったら自動で送ります）" : ""}
            {!offline && (
              <button class="secondary small" style="margin-left:8px" onClick={sync}>
                今すぐ送る
              </button>
            )}
          </div>
        )}
        {needLogin && (
          <div class="notice ng">
            ログインの有効期限が切れたため、記録を送れません。記録はこの端末に残っています。
            <a href="/staff">ログインし直す</a>と送信します。
          </div>
        )}
        {rejected > 0 && <div class="notice ng">受け付けられなかった記録が {rejected}件 ありました（QRが無効、または時刻が合いません）。操作ログに残っています。</div>}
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
            {result.offline && <div class="small">この端末で判定しました（記録は通信が戻ったら送ります）</div>}
            {result.paper && <div class="small">紙のQR（入場は1回だけ）</div>}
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
            {(offline || pending > 0) && <p class="muted small">送信していない記録は含まれていません。</p>}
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
registerServiceWorker();
