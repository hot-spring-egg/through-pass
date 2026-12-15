import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import "../style.css";
import { GRADES } from "../../school";
import { keyFingerprint } from "../../shared/crypto";
import { recordsToCsv, csvToRecords } from "../../shared/csv";
import type { EntryRecord } from "../../shared/judge";
import { createSchoolKey, MIN_PASSWORD_LENGTH, parseKeyFile, unlockKeyFile, type KeyFile } from "../../shared/keyfile";
import { ALL_GUARDIAN_SLOTS, CLASSES, NUMBERS, seatLabel } from "../../shared/roster";
import { formatJpDate, jstNow, retentionCutoff, schoolYearOf, secToJst } from "../../shared/time";
import { randomId } from "../../shared/b64";
import {
  allRecords,
  deleteEventRecords,
  importRecords,
  loadEvents,
  loadKeyFile,
  loadRevocations,
  loadSettings,
  makeBackup,
  purgeRecordsBefore,
  removeKeyFile,
  restoreBackup,
  saveKeyFile,
  saveRevocations,
  saveSettings,
  type AdminEvent,
  type AdminRevocation,
} from "../lib/admin-store";
import { downloadText, isLocalFile } from "../lib/env";
import { ManualTab } from "./admin-manual";
import { CardSheets, CardsTab, type ChildCards } from "./admin-cards";
import { EventsTab } from "./admin-events";

// 管理用パソコンの画面。データはこのパソコンのブラウザの中だけに保存し、どこにも送らない。

const IDLE_LOCK_MS = 30 * 60 * 1000;

function keyFileName(f: KeyFile) {
  return `学校の鍵_${f.createdAt.slice(0, 10)}.json`;
}

function KeyTab({ keyFile, unlocked, onKeyFile, onUnlock, onLock }: {
  keyFile: KeyFile | null;
  unlocked: boolean;
  onKeyFile: (f: KeyFile | null) => void;
  onUnlock: (k: CryptoKey) => void;
  onLock: () => void;
}) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState(false);
  const [fingerprint, setFingerprint] = useState("");
  useEffect(() => {
    if (keyFile) keyFingerprint(keyFile.publicKey).then(setFingerprint);
  }, [keyFile?.publicKey]);

  async function create() {
    setError("");
    if (pw.length < MIN_PASSWORD_LENGTH) return setError(`パスワードは${MIN_PASSWORD_LENGTH}文字以上にしてください`);
    if (pw !== pw2) return setError("確認のパスワードが違います");
    setBusy(true);
    try {
      const { file, privateKey } = await createSchoolKey(pw);
      await saveKeyFile(file);
      downloadText(keyFileName(file), JSON.stringify(file, null, 2), "application/json");
      setCreated(true);
      onKeyFile(file);
      onUnlock(privateKey);
      setPw("");
      setPw2("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function unlock() {
    if (!keyFile) return;
    setBusy(true);
    setError("");
    try {
      onUnlock(await unlockKeyFile(keyFile, pw));
      setPw("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {!isLocalFile() && (
        <div class="notice warn" data-testid="offline-download">
          学校の鍵は、校務用パソコンに保存した管理画面で作って使うことをおすすめします（インターネット上の画面を使わずに済むため）。{"\n"}
          <a class="button secondary" href="./admin-offline.html" download="来校パス_管理.html" style="margin-top:8px">
            校務用パソコンに保存する管理画面（1つのファイル）
          </a>
          {"\n"}保存したファイルをダブルクリックすると、インターネットにつながなくても開けます（Chrome または Edge）。
        </div>
      )}
      {!keyFile && (
        <>
          <div class="card">
            <h2 style="margin-top:0">学校の鍵を作る（最初に1回だけ）</h2>
            <p>
              登録カードと受付用の行事設定に「学校の署名」を入れるための鍵です。鍵はパスワードをかけたファイルとして保存されます。
              <strong>パスワードを忘れると、鍵は二度と使えません。</strong>
            </p>
            <label class="field">
              <span>パスワード（{MIN_PASSWORD_LENGTH}文字以上）</span>
              <input type="password" name="newPassword" value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} autocomplete="new-password" />
            </label>
            <label class="field">
              <span>パスワード（確認）</span>
              <input type="password" name="newPassword2" value={pw2} onInput={(e) => setPw2((e.target as HTMLInputElement).value)} autocomplete="new-password" />
            </label>
            <button disabled={busy} onClick={create}>
              学校の鍵を作る
            </button>
          </div>
          <div class="card">
            <h2 style="margin-top:0">保管している鍵ファイルを使う</h2>
            <p class="muted">別のパソコンで作った鍵ファイル（学校の鍵_….json）を、このパソコンに読み込みます。</p>
            <input
              type="file"
              name="keyFile"
              accept=".json,application/json"
              onChange={async (e) => {
                const f = (e.target as HTMLInputElement).files?.[0];
                if (!f) return;
                const kf = parseKeyFile(await f.text());
                if (!kf) return setError("学校の鍵ファイルではありません");
                await saveKeyFile(kf);
                onKeyFile(kf);
              }}
            />
          </div>
        </>
      )}
      {keyFile && !unlocked && (
        <div class="card">
          <h2 style="margin-top:0">学校の鍵を開く</h2>
          <p class="muted">カードの発行と受付用の行事設定の作成に使います。30分操作しないと自動で閉じます。</p>
          <label class="field">
            <span>パスワード</span>
            <input
              type="password"
              name="password"
              value={pw}
              onInput={(e) => setPw((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => e.key === "Enter" && unlock()}
              autocomplete="current-password"
            />
          </label>
          <button disabled={busy || !pw} onClick={unlock}>
            鍵を開く
          </button>
        </div>
      )}
      {error && <div class="notice ng">{error}</div>}
      {keyFile && (
        <div class="card" data-testid="key-info">
          <h2 style="margin-top:0">学校の鍵 {unlocked ? <span class="pill ok">開いています</span> : <span class="pill">閉じています</span>}</h2>
          {created && (
            <div class="notice ok">
              学校の鍵を作り、鍵ファイル（{keyFileName(keyFile)}）を保存しました。USBメモリなど、このパソコン以外の2か所以上に保管してください。
            </div>
          )}
          <p>
            確認番号：<strong class="big" data-testid="key-fingerprint">{fingerprint}</strong>
          </p>
          <p class="muted small">
            受付の端末は、最初に行事設定を読み込んだときに学校の鍵を登録します。そのとき端末に出る確認番号が、この番号と同じか確かめてください。学校の鍵や学校名は、アプリのコードやインターネット上には置きません。
          </p>
          <p class="muted small">作った日：{keyFile.createdAt.slice(0, 10)}</p>
          <div class="row">
            {unlocked && (
              <button class="secondary" onClick={onLock}>
                鍵を閉じる
              </button>
            )}
            <button class="secondary" onClick={() => downloadText(keyFileName(keyFile), JSON.stringify(keyFile, null, 2), "application/json")}>
              鍵ファイルをもう一度保存する
            </button>
            <button
              class="link"
              onClick={async () => {
                if (!confirm("このパソコンから学校の鍵を消しますか？（鍵ファイルを保管していれば、読み込み直せます）")) return;
                await removeKeyFile();
                onLock();
                onKeyFile(null);
              }}
            >
              このパソコンから鍵を消す
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function RevocationsTab() {
  const thisYear = schoolYearOf(jstNow().date);
  const [list, setList] = useState<AdminRevocation[] | null>(null);
  const [f, setF] = useState({ year: thisYear, grade: 1, class: 1, number: 1, slot: 0, note: "" });
  useEffect(() => {
    loadRevocations().then(setList);
  }, []);
  if (!list) return <p class="muted">読み込み中…</p>;
  async function add() {
    const r: AdminRevocation = { id: randomId("rv", 10), ...f, before: Math.floor(Date.now() / 1000), note: f.note.trim(), createdAt: new Date().toISOString() };
    const next = [...list!, r];
    await saveRevocations(next);
    setList(next);
  }
  return (
    <>
      <div class="card" data-testid="revoke-form">
        <h2 style="margin-top:0">カードを無効にする</h2>
        <p class="muted small">
          カードやスマホをなくしたときに使います。今より前に発行したカードが、受付で使えなくなります。新しいカードは「登録カード」の「1人分を発行する」で作ってください（そちらで無効にすることもできます）。
        </p>
        <div class="row">
          <select name="rYear" value={f.year} onChange={(e) => setF({ ...f, year: Number((e.target as HTMLSelectElement).value) })}>
            {[thisYear - 1, thisYear, thisYear + 1].map((y) => (
              <option value={y}>{y}年度</option>
            ))}
          </select>
          <select name="rGrade" value={f.grade} onChange={(e) => setF({ ...f, grade: Number((e.target as HTMLSelectElement).value) })}>
            {GRADES.map((g) => (
              <option value={g}>{g}年</option>
            ))}
          </select>
          <select name="rClass" value={f.class} onChange={(e) => setF({ ...f, class: Number((e.target as HTMLSelectElement).value) })}>
            {CLASSES.map((c) => (
              <option value={c}>{c}組</option>
            ))}
          </select>
          <select name="rNumber" value={f.number} onChange={(e) => setF({ ...f, number: Number((e.target as HTMLSelectElement).value) })}>
            {NUMBERS.map((n) => (
              <option value={n}>{n}番</option>
            ))}
          </select>
          <select name="rSlot" value={f.slot} onChange={(e) => setF({ ...f, slot: Number((e.target as HTMLSelectElement).value) })}>
            <option value={0}>保護者全員</option>
            {ALL_GUARDIAN_SLOTS.map((s) => (
              <option value={s}>保護者{s}</option>
            ))}
          </select>
        </div>
        <label class="field">
          <span>メモ（名前は書かないでください。例：カード紛失）</span>
          <input name="rNote" value={f.note} maxLength={40} onInput={(e) => setF({ ...f, note: (e.target as HTMLInputElement).value })} />
        </label>
        <button class="danger" onClick={add}>
          無効にする
        </button>
        <div class="notice info">受付の端末には、行事の「受付用の設定」を表示し直して読み込んだときから反映されます。</div>
      </div>
      <table>
        <thead>
          <tr>
            <th>カード</th>
            <th>この日時より前に発行したもの</th>
            <th>メモ</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {list.map((r) => (
            <tr key={r.id}>
              <td>
                {r.year}年度 {seatLabel(r)} {r.slot ? `保護者${r.slot}` : "保護者全員"}
              </td>
              <td>{secToJst(r.before)}</td>
              <td>{r.note}</td>
              <td>
                <button
                  class="link"
                  onClick={async () => {
                    if (!confirm("この無効化を取り消しますか？（そのカードがまた使えるようになります）")) return;
                    const next = list.filter((x) => x.id !== r.id);
                    await saveRevocations(next);
                    setList(next);
                  }}
                >
                  取り消す
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {list.length === 0 && <p class="muted">無効にしたカードはありません。</p>}
    </>
  );
}

function RecordsTab() {
  const [records, setRecords] = useState<EntryRecord[] | null>(null);
  const [events, setEvents] = useState<AdminEvent[]>([]);
  const [msg, setMsg] = useState<{ kind: "ok" | "ng"; text: string } | null>(null);
  const [eventId, setEventId] = useState("");
  async function reload() {
    setRecords(await allRecords());
    setEvents(await loadEvents());
  }
  useEffect(() => {
    reload();
  }, []);
  if (!records) return <p class="muted">読み込み中…</p>;

  const names = new Map(events.map((e) => [e.id, e]));
  const ids = [...new Set(records.map((r) => r.eventId))].sort((a, b) => (names.get(b)?.date ?? "").localeCompare(names.get(a)?.date ?? ""));
  const sel = eventId || ids[0] || "";
  const rows = records.filter((r) => r.eventId === sel).sort((a, b) => a.at.localeCompare(b.at));
  const people = new Set(rows.filter((r) => r.mode === "entry").map((r) => r.passId));
  const children = new Set(rows.filter((r) => r.mode === "entry").map((r) => `${r.year}-${r.grade}-${r.class}-${r.number}`));
  const byGrade = GRADES.map((g) => new Set(rows.filter((r) => r.mode === "entry" && r.grade === g).map((r) => r.passId)).size);
  const label = (id: string) => (names.get(id) ? `${formatJpDate(names.get(id)!.date)} ${names.get(id)!.name}` : `行事 ${id}`);

  return (
    <>
      <div class="card">
        <h2 style="margin-top:0">受付の記録を取り込む</h2>
        <p class="muted small">受付の端末で書き出したCSVファイルを選んでください（複数まとめて選べます）。同じ記録は1回だけ取り込みます。</p>
        <input
          type="file"
          name="recordFiles"
          multiple
          accept=".csv,text/csv"
          onChange={async (e) => {
            const files = [...((e.target as HTMLInputElement).files ?? [])];
            try {
              let total = 0;
              let fresh = 0;
              for (const f of files) {
                const list = csvToRecords(await f.text());
                total += list.length;
                fresh += await importRecords(list);
              }
              setMsg({ kind: "ok", text: `${files.length}ファイル・${total}件を読み込みました（新しい記録 ${fresh}件）。` });
              await reload();
            } catch (err) {
              setMsg({ kind: "ng", text: (err as Error).message });
            }
            (e.target as HTMLInputElement).value = "";
          }}
        />
        {msg && (
          <div class={`notice ${msg.kind}`} data-testid="import-result">
            {msg.text}
          </div>
        )}
      </div>
      {ids.length > 0 && (
        <div class="card" data-testid="records">
          <div class="row">
            <select name="recordEvent" value={sel} onChange={(e) => setEventId((e.target as HTMLSelectElement).value)}>
              {ids.map((id) => (
                <option value={id}>{label(id)}</option>
              ))}
            </select>
            <button class="secondary" onClick={() => downloadText(`入校記録_${label(sel)}.csv`, recordsToCsv(rows), "text/csv")}>
              CSVに書き出す
            </button>
            <button
              class="link"
              onClick={async () => {
                if (!confirm(`${label(sel)} の記録（${rows.length}件）をこのパソコンから消しますか？`)) return;
                await deleteEventRecords(sel);
                setEventId("");
                reload();
              }}
            >
              この行事の記録を消す
            </button>
          </div>
          <p data-testid="record-summary">
            入場した保護者 <strong>{people.size}</strong>人（子ども {children.size}人分）／記録 {rows.length}件
          </p>
          <p class="muted small">学年ごと：{GRADES.map((g, i) => `${g}年 ${byGrade[i]}人`).join("、")}</p>
          <table>
            <thead>
              <tr>
                <th>時刻</th>
                <th>入退</th>
                <th>番号</th>
                <th>方法</th>
                <th>受付</th>
                <th>メモ</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{jstNow(new Date(r.at)).hhmm}</td>
                  <td>{r.mode === "entry" ? "入場" : "退場"}</td>
                  <td>
                    {r.year}年度 {seatLabel(r)} {r.slot ? `保護者${r.slot}` : ""}
                  </td>
                  <td>{{ app: "スマホ", card: "紙のカード", manual: "手動" }[r.method]}</td>
                  <td>{r.device}</td>
                  <td class="small">{r.level !== "ok" && r.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function DataTab() {
  const [years, setYears] = useState<number | null>(null);
  const [msg, setMsg] = useState("");
  useEffect(() => {
    loadSettings().then((s) => setYears(s.retentionYears));
  }, []);
  return (
    <>
      <div class="card" data-testid="retention">
        <h2 style="margin-top:0">記録の保存期間</h2>
        <p class="muted small">年度末からこの年数がたった記録は、管理画面を開いたときに自動で消します。</p>
        <select
          name="retentionYears"
          value={years ?? 1}
          onChange={async (e) => {
            const y = Number((e.target as HTMLSelectElement).value);
            await saveSettings({ ...(await loadSettings()), retentionYears: y });
            setYears(y);
            setMsg(`保存期間を${y}年にしました。`);
          }}
        >
          {[1, 2, 3, 4, 5].map((y) => (
            <option value={y}>{y}年</option>
          ))}
        </select>
      </div>
      <div class="card">
        <h2 style="margin-top:0">管理データのバックアップ</h2>
        <p class="muted small">行事・無効にしたカード・クラスの人数・取り込んだ記録を1つのファイルにします（名前などの個人情報は含みません）。学校の鍵は含まないので、鍵ファイルは別に保管してください。</p>
        <div class="row">
          <button
            class="secondary"
            onClick={async () => downloadText(`来校パス_管理データ_${jstNow().date}.json`, JSON.stringify(await makeBackup()), "application/json")}
          >
            バックアップを保存する
          </button>
          <label class="button secondary">
            バックアップから戻す
            <input
              type="file"
              name="backupFile"
              accept=".json,application/json"
              style="display:none"
              onChange={async (e) => {
                const f = (e.target as HTMLInputElement).files?.[0];
                if (!f || !confirm("行事・無効にしたカード・人数の設定を、ファイルの内容に置き換えます。よろしいですか？（記録は追加されます）")) return;
                try {
                  const b = await restoreBackup(await f.text());
                  setMsg(`戻しました（行事 ${b.events.length}件・無効にしたカード ${b.revocations.length}件・記録 ${b.records.length}件）。`);
                } catch (err) {
                  setMsg((err as Error).message);
                }
              }}
            />
          </label>
        </div>
      </div>
      {msg && <div class="notice info">{msg}</div>}
    </>
  );
}

type Tab = "key" | "cards" | "events" | "revocations" | "records" | "data" | "manual";
const TABS: [Tab, string][] = [
  ["key", "学校の鍵"],
  ["cards", "登録カード"],
  ["events", "行事"],
  ["revocations", "カードの無効化"],
  ["records", "記録"],
  ["data", "保存期間・バックアップ"],
  ["manual", "説明書"],
];

function App() {
  const [keyFile, setKeyFile] = useState<KeyFile | null | undefined>(undefined);
  const [schoolKey, setSchoolKey] = useState<CryptoKey | null>(null);
  const [tab, setTab] = useState<Tab>("key");
  const [printing, setPrinting] = useState<{ cards: ChildCards[]; schoolName: string; appUrl: string } | null>(null);
  const [purged, setPurged] = useState(0);
  const lastActive = useRef(Date.now());

  useEffect(() => {
    loadKeyFile().then((f) => setKeyFile(f ?? null));
    (async () => {
      const s = await loadSettings();
      const cutoff = retentionCutoff(jstNow().date, s.retentionYears);
      // 日本時間の cutoff 0時（= 前日15時 UTC）より前
      const iso = new Date(Date.parse(`${cutoff}T00:00:00+09:00`)).toISOString();
      setPurged(await purgeRecordsBefore(iso));
    })();
    const touch = () => (lastActive.current = Date.now());
    window.addEventListener("pointerdown", touch);
    window.addEventListener("keydown", touch);
    const t = setInterval(() => {
      if (Date.now() - lastActive.current > IDLE_LOCK_MS) setSchoolKey(null);
    }, 30_000);
    return () => clearInterval(t);
  }, []);

  if (printing) return <CardSheets children={printing.cards} schoolName={printing.schoolName} appUrl={printing.appUrl} onClose={() => setPrinting(null)} />;

  return (
    <>
      <header class="bar no-print">
        <h1>来校パス 管理{isLocalFile() ? "（校務用パソコン）" : ""}</h1>
        {schoolKey ? <span class="pill ok">鍵を開いています</span> : <span class="pill">鍵は閉じています</span>}
        {!isLocalFile() && (
          <a href="./scan.html" class="small">
            受付の画面
          </a>
        )}
      </header>
      <main class="wide">
        <p class="muted small no-print">
          このパソコンの中だけで動きます。データ（行事・記録など）はこのブラウザに保存され、どこにも送りません。児童の名前は使いません（{GRADES.length}学年×{CLASSES.length}組×1〜{NUMBERS.length}番の番号だけ）。
        </p>
        {purged > 0 && <div class="notice info no-print">保存期間を過ぎた記録を{purged}件消しました。</div>}
        <div class="tabs no-print">
          {TABS.map(([id, label]) => (
            <button class={tab === id ? "active" : ""} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
        <div style="margin-top:12px">
          {keyFile === undefined ? (
            <p class="muted">読み込み中…</p>
          ) : tab === "key" ? (
            <KeyTab keyFile={keyFile} unlocked={!!schoolKey} onKeyFile={setKeyFile} onUnlock={setSchoolKey} onLock={() => setSchoolKey(null)} />
          ) : tab === "cards" ? (
            <CardsTab schoolKey={schoolKey} onPrint={(cards, schoolName, appUrl) => setPrinting({ cards, schoolName, appUrl })} />
          ) : tab === "events" ? (
            <EventsTab signer={schoolKey && keyFile ? { key: schoolKey, publicKey: keyFile.publicKey } : null} />
          ) : tab === "revocations" ? (
            <RevocationsTab />
          ) : tab === "records" ? (
            <RecordsTab />
          ) : tab === "manual" ? (
            <ManualTab />
          ) : (
            <DataTab />
          )}
        </div>
      </main>
    </>
  );
}

render(<App />, document.getElementById("app")!);
