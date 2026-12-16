import { render, type ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import "../style.css";
import { certId, EVENT_PREFIX, verifyScanned, type CardInfo } from "../../shared/crypto";
import { recordsToCsv } from "../../shared/csv";
import { eventYear, targetLabel } from "../../shared/event";
import { judge, type EntryRecord, type JudgeResult, type Method, type Mode } from "../../shared/judge";
import { CLASSES, NUMBERS } from "../../shared/roster";
import { GRADES } from "../../school";
import { randomId } from "../../shared/b64";
import { formatJpDate, jstNow } from "../../shared/time";
import { downloadText, offlineReady, registerServiceWorker, requestPersistentStorage } from "../lib/env";
import {
  addRecord,
  deleteEvent,
  deviceLabel,
  eventRecords,
  listEvents,
  loadEventToken,
  markExported,
  NeedsKeyTrust,
  setDeviceLabel,
  type LoadedEvent,
} from "../lib/reception-store";
import { schoolPublicKey, setStoredSchoolKey, storedFingerprint } from "../lib/school-key";
import { useScanner } from "../lib/scanner";
import { useKeyboardScanner } from "../lib/keyboard-scanner";
import { scanCandidates } from "../../shared/scan-text";

// 受付の画面：通信せずに、この端末の中だけで判定して記録する。

type Pending = { result: JudgeResult; record: EntryRecord; recorded: boolean };

const NO_CAMERA_KEY = "through-pass:reception-no-camera";
const noCameraSaved = () => localStorage.getItem(NO_CAMERA_KEY) === "1";

const STATUS_TEXT = { new: "読み込みました", updated: "新しい設定に更新しました", same: "同じ設定を読み込み済みです", older: "この端末には、もっと新しい設定が入っています" };

function LoadEvent({ onLoaded, onCancel }: { onLoaded: (e: LoadedEvent, msg: string) => void; onCancel?: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [camera, setCamera] = useState(false);
  const [trust, setTrust] = useState<NeedsKeyTrust | null>(null);
  async function load(token: string, trustKey = false) {
    setBusy(true);
    setError("");
    try {
      const { event, status } = await loadEventToken(token, { trustKey });
      setTrust(null);
      onLoaded(event, `「${event.config.name}」の設定を${STATUS_TEXT[status]}。`);
    } catch (e) {
      if (e instanceof NeedsKeyTrust) setTrust(e);
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (trust)
    return (
      <div class="card" data-testid="trust-key">
        <h2 style="margin-top:0">この端末に学校の鍵を登録します</h2>
        <p>最初の1回だけ必要です。管理用パソコンの「受付用の設定」の画面に出ている確認番号と、同じかどうか確かめてください。</p>
        <p class="big center" data-testid="fingerprint">
          {trust.fingerprint}
        </p>
        <div class="row">
          <button disabled={busy} onClick={() => load(trust.token, true)}>
            同じなので登録する
          </button>
          <button class="secondary" onClick={() => setTrust(null)}>
            違うのでやめる
          </button>
        </div>
        <p class="muted small">違うときは登録しないでください。学校が作った設定ではない可能性があります。</p>
      </div>
    );
  const onCode = (raw: string) => {
    const t = scanCandidates(raw).find((c) => c.startsWith(`${EVENT_PREFIX}.`));
    if (t) load(t);
    else setError("行事設定のQRではありません。");
  };
  const { videoRef, camError } = useScanner(onCode, busy || !camera, camera);
  // バーコードリーダーでも読み取れる
  useKeyboardScanner((t) => !busy && onCode(t), !trust);
  return (
    <div class="card" data-testid="load-event">
      <h2 style="margin-top:0">行事の設定を読み込む</h2>
      <p class="muted">管理画面の「行事」で表示した「受付用の行事設定」のQRを読み取るか（カメラまたはバーコードリーダー）、書き出したファイルを選んでください。</p>
      {camera ? (
        <>
          <video ref={videoRef} class="scanner" playsInline muted />
          {camError && <div class="notice ng">{camError}</div>}
        </>
      ) : (
        <button class="block" onClick={() => setCamera(true)}>
          カメラでQRを読み取る
        </button>
      )}
      <label class="field">
        <span>ファイルから読み込む</span>
        <input
          type="file"
          accept=".txt,text/plain"
          name="eventFile"
          onChange={async (e) => {
            const f = (e.target as HTMLInputElement).files?.[0];
            if (f) load(await f.text());
          }}
        />
      </label>
      <details>
        <summary class="muted small">文字列を貼り付ける</summary>
        <textarea name="eventToken" value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
        <button class="secondary" disabled={!text.trim() || busy} onClick={() => load(text)}>
          読み込む
        </button>
      </details>
      {error && <div class="notice ng">{error}</div>}
      {onCancel && (
        <button class="link" onClick={onCancel}>
          戻る
        </button>
      )}
    </div>
  );
}

function ResultView({ p, onRecord, onNext }: { p: Pending; onRecord: () => void; onNext: () => void }) {
  const r = p.result;
  return (
    <div class={`result ${r.level}`} data-testid="scan-result">
      <div class="head">{p.recorded ? (p.record.mode === "entry" ? "入場を記録しました" : "退場を記録しました") : r.head}</div>
      <div class="big">{r.child}</div>
      <div>{r.guardian}</div>
      {r.window && (
        <div class="small">
          {r.window.label}：入場 {r.window.open}〜{r.window.close ?? r.window.exit}／退場 {r.window.exit}
        </div>
      )}
      {r.messages.map((m) => (
        <div class="small" key={m}>
          ・{m}
        </div>
      ))}
      <div class="row" style="margin-top:12px">
        {!p.recorded && r.recordable && r.level === "warn" && (
          <button onClick={onRecord}>{p.record.mode === "entry" ? "確かめたので入場を記録する" : "退場を記録する"}</button>
        )}
        <button class="secondary" onClick={onNext}>
          {p.recorded ? "次の人" : "記録しないで次へ"}
        </button>
      </div>
    </div>
  );
}

function Manual({ onJudge }: { onJudge: (card: CardInfo, method: Method) => void }) {
  const [g, setG] = useState(1);
  const [c, setC] = useState(1);
  const [n, setN] = useState(1);
  return (
    <div class="card" data-testid="manual">
      <h3 style="margin-top:0">番号で記録する（スマホやカードがないとき）</h3>
      <div class="row">
        <select name="grade" value={g} onChange={(e) => setG(Number((e.target as HTMLSelectElement).value))}>
          {GRADES.map((x) => (
            <option value={x}>{x}年</option>
          ))}
        </select>
        <select name="class" value={c} onChange={(e) => setC(Number((e.target as HTMLSelectElement).value))}>
          {CLASSES.map((x) => (
            <option value={x}>{x}組</option>
          ))}
        </select>
        <select name="number" value={n} onChange={(e) => setN(Number((e.target as HTMLSelectElement).value))}>
          {NUMBERS.map((x) => (
            <option value={x}>{x}番</option>
          ))}
        </select>
        <button class="secondary" onClick={() => onJudge({ year: 0, grade: g, class: c, number: n, slot: 0, issued: 0 }, "manual")}>
          確認する
        </button>
      </div>
      <p class="muted small">保護者であることを、学校の名簿などで確かめてから記録してください。</p>
    </div>
  );
}

function Reception({
  ev,
  onChange,
  onSwitch,
  onLoad,
  status,
  initialNotice = "",
}: {
  ev: LoadedEvent;
  onChange: () => void;
  onSwitch: () => void;
  onLoad: () => void;
  status?: ComponentChildren;
  initialNotice?: string;
}) {
  const [mode, setMode] = useState<Mode>("entry");
  const [records, setRecords] = useState<EntryRecord[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState(initialNotice);
  const [tab, setTab] = useState<"scan" | "manual" | "records">("scan");
  const [device, setDevice] = useState(deviceLabel());
  const [fingerprint, setFingerprint] = useState("");
  const [noCamera, setNoCamera] = useState(noCameraSaved());
  const busy = useRef(false);
  const cfg = ev.config;
  const today = jstNow().date;

  async function reloadRecords() {
    setRecords(await eventRecords(ev.id));
  }
  useEffect(() => {
    reloadRecords();
    storedFingerprint().then((f) => setFingerprint(f ?? ""));
  }, [ev.id]);

  async function save(p: Pending) {
    await addRecord(p.record);
    await reloadRecords();
    setPending({ ...p, recorded: true });
  }

  async function check(card: CardInfo, method: Method, passId: string, qrTs: number | null) {
    const now = new Date();
    const current = await eventRecords(ev.id);
    const year = method === "manual" ? eventYear(cfg) : card.year;
    const c = { ...card, year };
    const result = judge({ mode, now, event: cfg, card: c, passId, method, qrTs, records: current });
    const record: EntryRecord = {
      id: randomId("r", 16),
      eventId: ev.id,
      at: now.toISOString(),
      mode,
      year,
      grade: c.grade,
      class: c.class,
      number: c.number,
      slot: c.slot,
      passId,
      method,
      level: result.level,
      qrTs,
      note: result.level === "ok" ? "" : [result.head, ...result.messages].join(" / "),
      device,
    };
    const p: Pending = { result, record, recorded: false };
    if (result.level === "ok") await save(p);
    else setPending(p);
  }

  async function onCode(raw: string) {
    if (busy.current) return;
    busy.current = true;
    try {
      const candidates = scanCandidates(raw);
      const eventToken = candidates.find((c) => c.startsWith(`${EVENT_PREFIX}.`));
      if (eventToken) {
        const { event, status } = await loadEventToken(eventToken);
        setNotice(`「${event.config.name}」の設定を${STATUS_TEXT[status]}。`);
        onChange();
        return;
      }
      const pub = await schoolPublicKey();
      let scanned = null;
      for (const c of candidates) if ((scanned = await verifyScanned(pub, c))) break;
      if (!scanned) {
          setPending({
            result: { level: "ng", head: "来校パスではありません", messages: ["学校が発行したQRではないか、読み取りに失敗しました。もう一度読み取ってください。"], child: "", guardian: "", window: null, recordable: false, duplicate: false },
            record: {} as EntryRecord,
            recorded: false,
          });
        return;
      }
      await check(scanned.cert, scanned.kind, await certId(scanned.cert.bytes), scanned.ts);
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      busy.current = false;
    }
  }

  // 画面が隠れている間（ふたを閉じた、ほかのアプリを開いた）はカメラを止めて、電池を節約する
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const on = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  const chooseReader = (v: boolean) => {
    localStorage.setItem(NO_CAMERA_KEY, v ? "1" : "0");
    setNoCamera(v);
  };
  const cameraOn = tab === "scan" && !noCamera && visible;
  const { videoRef, camError } = useScanner(onCode, pending !== null || tab !== "scan", cameraOn);

  // バーコードリーダー：結果を出していても、次の人を読み取れば次へ進む。
  // ただし「確かめて記録する」かどうか決めていない人がいるときは進まない。
  useKeyboardScanner((text) => {
    if (busy.current) return;
    if (pending && !pending.recorded && pending.result.recordable && pending.result.level === "warn") {
      setNotice("前の人の確認が終わっていません。「記録する」か「記録しないで次へ」を押してから読み取ってください。");
      return;
    }
    setPending(null);
    setNotice("");
    setTab("scan");
    onCode(text);
  }, true);

  const entered = new Set(records.filter((r) => r.mode === "entry").map((r) => r.passId));
  const inside = new Map<string, EntryRecord>();
  for (const r of records) {
    if (r.mode === "entry") inside.set(r.passId, r);
    else inside.delete(r.passId);
  }
  const unexported = records.length - ev.exportedCount;

  // 書き出していない記録があるのに画面を閉じようとしたら、確かめる
  useEffect(() => {
    if (unexported <= 0) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unexported]);

  // 横長の画面（Chromebook など）では、左に操作、右に結果を並べ、スクロールしなくても全部見えるようにする。
  // 縦長の画面（スマホなど）では、上から順に並ぶ。
  return (
    <div class={`rc${pending ? " rc-pending" : ""}`}>
      <div class="card rc-top">
        <div class="rc-ev">
          <div class="big">{cfg.name}</div>
          <div class="muted small">
            {formatJpDate(cfg.date)}　{cfg.windows.map((w) => `${w.label}（${w.targets.map(targetLabel).join("・")}）${w.open}〜${w.exit}`).join("／")}
          </div>
        </div>
        <div class="rc-count" data-testid="counts">
          入場 <strong>{entered.size}</strong>人・校内 <strong>{inside.size}</strong>人<span class="muted small">（この端末）</span>
        </div>
        <div class="rc-links">
          <button class="link" onClick={onSwitch}>
            行事を切り替える
          </button>
          <button class="link" onClick={onLoad} data-testid="load-more">
            行事の設定を読み込む
          </button>
        </div>
        {status}
        {cfg.date !== today && <div class="notice warn rc-full">この行事は今日（{formatJpDate(today)}）ではありません。</div>}
      </div>
      <div class="rc-side">
        <div class="tabs">
          <button class={tab === "scan" ? "active" : ""} onClick={() => setTab("scan")}>
            読み取り
          </button>
          <button class={tab === "manual" ? "active" : ""} onClick={() => setTab("manual")}>
            番号で記録
          </button>
          <button class={tab === "records" ? "active" : ""} onClick={() => setTab("records")}>
            記録（{records.length}）
          </button>
        </div>
        {tab !== "records" && (
          <div class="tabs rc-mode">
            <button class={mode === "entry" ? "active" : ""} onClick={() => setMode("entry")} data-testid="mode-entry">
              入場
            </button>
            <button class={mode === "exit" ? "active" : ""} onClick={() => setMode("exit")} data-testid="mode-exit">
              退場
            </button>
          </div>
        )}
        {tab === "scan" && (
          <div class="tabs rc-input" role="group" aria-label="読み取りに使うもの">
            <button class={noCamera ? "" : "active"} onClick={() => chooseReader(false)} data-testid="input-camera">
              カメラ
            </button>
            <button class={noCamera ? "active" : ""} onClick={() => chooseReader(true)} data-testid="input-reader">
              バーコードリーダー
            </button>
          </div>
        )}
        {tab === "scan" && (
          // 結果を出している間も video は残す（カメラの映像をつなぎ直さないため）
          <div class="rc-cam">
            {noCamera ? (
              <div class="rc-reader" data-testid="reader-only">
                <div class="rc-reader-h">バーコードリーダー使用中</div>
                <div>リーダーで、保護者のスマホのQRか、紙の登録カードのQRを読み取ってください。</div>
                <div class="muted small">カメラは止めています（電池の節約）。カメラで読み取るときは、上の「カメラ」を押します。</div>
              </div>
            ) : (
              <>
                <video ref={videoRef} class="scanner" playsInline muted />
                {camError && <div class="notice ng">{camError}</div>}
                <p class="muted small">保護者のスマホのQR、または紙の登録カードのQRをカメラに向けてもらいます。バーコードリーダーを使うときは、上の「バーコードリーダー」を押すとカメラが止まります。</p>
              </>
            )}
          </div>
        )}
        {tab === "manual" && <Manual onJudge={(card, method) => check(card, method, `manual-${randomId("", 10)}`, null)} />}
        {tab === "records" && (
          <div class="card rc-settings">
              <div class="row">
                <button
                  onClick={async () => {
                    const all = await eventRecords(ev.id);
                    downloadText(`入校記録_${cfg.date}_${cfg.name}_${device}.csv`, recordsToCsv(all), "text/csv");
                    await markExported(ev.id, all.length);
                    onChange();
                  }}
                  disabled={records.length === 0}
                >
                  記録をCSVに書き出す
                </button>
                <span class="muted small">{ev.exportedAt ? `書き出し済み ${ev.exportedCount}件${unexported > 0 ? `（その後 ${unexported}件）` : ""}` : "まだ書き出していません"}</span>
              </div>
              <p class="muted small">書き出したファイルを、管理用のパソコンの「記録」で取り込んでください。</p>
              <h3>この端末の設定</h3>
              <label class="field">
                <span>受付の名前（記録に残る。例：正門）</span>
                <input
                  name="device"
                  value={device}
                  onChange={(e) => {
                    setDeviceLabel((e.target as HTMLInputElement).value);
                    setDevice(deviceLabel());
                  }}
                />
              </label>
              <p class="muted small">
                登録した学校の鍵の確認番号：<strong data-testid="stored-fingerprint">{fingerprint}</strong>{" "}
                <button
                  class="link"
                  onClick={() => {
                    if (!confirm("学校の鍵の登録を消しますか？（学校の鍵を作り直したときだけ使います。次に読み込む行事設定で登録し直します）")) return;
                    setStoredSchoolKey(null);
                    onSwitch();
                  }}
                >
                  登録を消す
                </button>
              </p>
              <button
                class="danger"
                onClick={async () => {
                  const msg =
                    unexported > 0
                      ? `まだ書き出していない記録が${unexported}件あります。消すと元に戻せません。本当に消しますか？`
                      : `「${cfg.name}」の設定と記録を、この端末から消しますか？`;
                  if (!confirm(msg)) return;
                  await deleteEvent(ev.id);
                  onSwitch();
                  onChange();
                }}
              >
                この行事の設定と記録を端末から消す
              </button>
          </div>
        )}
      </div>
      <div class="rc-main">
        {notice && (
          <div class="notice info" onClick={() => setNotice("")} data-testid="notice">
            {notice}
          </div>
        )}
        {tab === "records" ? (
          <div class="card rc-records">
              <table>
                <tbody>
                  {[...records].reverse().slice(0, 100).map((r) => (
                    <tr key={r.id}>
                      <td>{jstNow(new Date(r.at)).hhmm}</td>
                      <td>{r.mode === "entry" ? "入場" : "退場"}</td>
                      <td>
                        {r.grade}年{r.class}組{r.number}番{r.slot ? ` 保護者${r.slot}` : " 手動"}
                      </td>
                      <td>{r.level !== "ok" && <span class={`pill ${r.level}`}>要確認</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            {records.length === 0 && <p class="muted">まだ記録はありません。</p>}
          </div>
        ) : pending ? (
          <ResultView
            p={pending}
            onRecord={() => save(pending)}
            onNext={() => {
              setPending(null);
              setNotice("");
            }}
          />
        ) : (
          <div class={`rc-idle ${mode}`}>
            <div class="rc-idle-mode">{mode === "entry" ? "入場" : "退場"}の受付</div>
            <div class="rc-idle-say">{tab === "manual" ? "左で番号を選んで「確認する」を押してください" : noCamera ? "バーコードリーダーでQRを読み取ってください" : "QRを読み取ってください"}</div>
            <div class="muted small">結果はここに大きく出ます。</div>
          </div>
        )}
      </div>
    </div>
  );
}

/** 外（通信のない場所）で使えるかどうか */
function Readiness({ events, compact }: { events: LoadedEvent[]; compact?: boolean }) {
  const [ready, setReady] = useState<boolean | null>(null);
  const [fp, setFp] = useState<string | null>(null);
  const [online, setOnline] = useState(navigator.onLine);
  // 行事設定を読み込むと学校の鍵が登録されるので、行事の一覧が変わるたびに読み直す
  useEffect(() => {
    storedFingerprint().then(setFp);
  }, [events]);
  useEffect(() => {
    offlineReady().then(setReady);
    const on = () => setOnline(navigator.onLine);
    window.addEventListener("online", on);
    window.addEventListener("offline", on);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", on);
    };
  }, []);
  const today = jstNow().date;
  const todays = events.filter((e) => e.config.date === today);
  const allOk = ready === true && !!fp && todays.length > 0;
  if (compact)
    return (
      <p class="muted small" data-testid="readiness">
        {online ? "通信あり" : "通信なし"}・{ready ? "画面は端末に保存済み（通信なしで使えます）" : ready === false ? "画面がこの端末に保存されていません。Wi-Fi のある場所で開き直してください" : "確認中…"}
      </p>
    );
  return (
    <div class={`notice ${allOk ? "ok" : ready === null ? "info" : "warn"}`} data-testid="readiness">
      <strong>外（Wi-Fi のない場所）で使う準備</strong>
      {"\n"}
      {ready === null ? "… 確認中" : ready ? "✓ 受付の画面をこの端末に保存しました" : "✗ 受付の画面がまだこの端末に保存されていません。Wi-Fi のある場所で、この画面を開き直してください"}
      {"\n"}
      {fp ? `✓ 学校の鍵を登録済み（確認番号 ${fp}）` : "✗ 学校の鍵が未登録です（行事設定を読み込むと登録します）"}
      {"\n"}
      {todays.length ? `✓ 今日の行事の設定：${todays.map((e) => e.config.name).join("、")}` : "・今日の行事の設定はまだありません（前日までに読み込んでおけます）"}
      {"\n"}判定と記録に通信は使いません。{online ? "" : "今は通信なしで動いています。"}
    </div>
  );
}

function App() {
  const [events, setEvents] = useState<LoadedEvent[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState("");
  const today = jstNow().date;

  async function reload(select?: string) {
    const list = await listEvents();
    setEvents(list);
    setSelected((cur) => select ?? (cur && list.some((e) => e.id === cur) ? cur : (list.find((e) => e.config.date === today)?.id ?? null)));
  }
  useEffect(() => {
    registerServiceWorker();
    requestPersistentStorage();
    reload();
  }, []);

  const ev = events?.find((e) => e.id === selected) ?? null;
  if (events && ev && !loading)
    return (
      <div class="rc-page">
        <header class="bar">
          <h1>来校パス 受付</h1>
        </header>
        <main class="rc-wrap">
          <Reception
            key={ev.id}
            ev={ev}
            initialNotice={msg}
            status={<Readiness events={events} compact />}
            onChange={() => {
              setMsg("");
              reload();
            }}
            onSwitch={() => {
              setMsg("");
              setSelected(null);
            }}
            onLoad={() => {
              setMsg("");
              setSelected(null);
              setLoading(true);
            }}
          />
        </main>
      </div>
    );
  return (
    <>
      <header class="bar">
        <h1>来校パス 受付</h1>
      </header>
      <main class="rc-setup">
        {events === null ? (
          <p class="muted">読み込み中…</p>
        ) : (
          <>
            <div>
              {msg && <div class="notice ok">{msg}</div>}
              <Readiness events={events} />
            </div>
            <div>
              {(loading || events.length === 0) && (
                <LoadEvent
                  onLoaded={(e, m) => {
                    setMsg(m);
                    setLoading(false);
                    reload(e.id);
                  }}
                  onCancel={events.length ? () => setLoading(false) : undefined}
                />
              )}
              {!loading && events.length > 0 && (
                <div class="card">
                  <h2 style="margin-top:0">行事を選ぶ</h2>
                  {events.map((e) => (
                    <div class="row" key={e.id} style="margin:6px 0">
                      <button class={e.config.date === today ? "" : "secondary"} onClick={() => setSelected(e.id)}>
                        {formatJpDate(e.config.date)} {e.config.name}
                      </button>
                    </div>
                  ))}
                  <button class="link" onClick={() => setLoading(true)}>
                    ほかの行事の設定を読み込む
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </main>
    </>
  );
}

render(<App />, document.getElementById("app")!);
