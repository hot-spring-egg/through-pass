import { useEffect, useState } from "preact/hooks";
import { GRADES } from "../../school";
import { keyFingerprint, signPayload } from "../../shared/crypto";
import { eventToJson, eventYear, targetLabel, validateEvent, type EventConfig, type Target, type TimeWindow } from "../../shared/event";
import { ALL_GUARDIAN_SLOTS, CLASSES } from "../../shared/roster";
import { formatJpDate, jstNow } from "../../shared/time";
import { randomId } from "../../shared/b64";
import { loadEvents, loadRevocations, saveEvents, type AdminEvent } from "../lib/admin-store";
import { downloadText } from "../lib/env";
import { qrSvg } from "../lib/qr";

// 行事の設定と、受付の端末に読み込ませる「行事設定」（学校の鍵で署名）

function newWindow(): TimeWindow {
  return { label: "全校", open: "09:00", close: null, exit: "12:00", targets: [{ grade: null, class: null }] };
}

function newEvent(): AdminEvent {
  return {
    id: randomId("", 12),
    name: "",
    date: jstNow().date,
    maxPerChild: 2,
    allowReentry: false,
    windows: [newWindow()],
    updatedAt: new Date().toISOString(),
  };
}

function hasTarget(w: TimeWindow, t: Target) {
  return w.targets.some((x) => x.grade === t.grade && x.class === t.class);
}

function toggleTarget(w: TimeWindow, t: Target, on: boolean): TimeWindow {
  let targets = w.targets.filter((x) => !(x.grade === t.grade && x.class === t.class));
  if (on) {
    if (t.grade === null) targets = [];
    else if (t.class === null) targets = targets.filter((x) => x.grade !== null && x.grade !== t.grade);
    else targets = targets.filter((x) => x.grade !== null && !(x.grade === t.grade && x.class === null));
    targets.push(t);
  }
  return { ...w, targets };
}

function WindowEditor({ w, onChange, onRemove }: { w: TimeWindow; onChange: (w: TimeWindow) => void; onRemove?: () => void }) {
  const whole = hasTarget(w, { grade: null, class: null });
  return (
    <div class="card" data-testid="window">
      <div class="row">
        <input name="wLabel" value={w.label} placeholder="時間帯の名前（例：低学年）" onInput={(e) => onChange({ ...w, label: (e.target as HTMLInputElement).value })} />
        {onRemove && (
          <button class="link" onClick={onRemove}>
            この時間帯を消す
          </button>
        )}
      </div>
      <div class="row" style="margin-top:8px">
        <label>
          入場開始 <input type="time" name="wOpen" value={w.open} onInput={(e) => onChange({ ...w, open: (e.target as HTMLInputElement).value })} />
        </label>
        <label>
          入場の受付終了{" "}
          <input type="time" name="wClose" value={w.close ?? ""} onInput={(e) => onChange({ ...w, close: (e.target as HTMLInputElement).value || null })} />
        </label>
        <label>
          退場 <input type="time" name="wExit" value={w.exit} onInput={(e) => onChange({ ...w, exit: (e.target as HTMLInputElement).value })} />
        </label>
      </div>
      <p class="muted small">入場の受付終了を空にすると、退場時刻まで入場できます。</p>
      <div style="margin-top:8px">
        <label>
          <input type="checkbox" name="tAll" checked={whole} onChange={(e) => onChange(toggleTarget(w, { grade: null, class: null }, (e.target as HTMLInputElement).checked))} /> 全校
        </label>
      </div>
      {!whole && (
        <table style="margin-top:4px">
          <tbody>
            {GRADES.map((g) => {
              const gradeOn = hasTarget(w, { grade: g, class: null });
              return (
                <tr>
                  <th>{g}年</th>
                  <td>
                    <label>
                      <input type="checkbox" name={`t${g}`} checked={gradeOn} onChange={(e) => onChange(toggleTarget(w, { grade: g, class: null }, (e.target as HTMLInputElement).checked))} /> 学年全体
                    </label>
                  </td>
                  {CLASSES.map((c) => (
                    <td>
                      <label>
                        <input
                          type="checkbox"
                          name={`t${g}-${c}`}
                          disabled={gradeOn}
                          checked={gradeOn || hasTarget(w, { grade: g, class: c })}
                          onChange={(e) => onChange(toggleTarget(w, { grade: g, class: c }, (e.target as HTMLInputElement).checked))}
                        />{" "}
                        {c}組
                      </label>
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

function EventForm({ initial, onSave, onCancel }: { initial: AdminEvent; onSave: (e: AdminEvent) => void; onCancel: () => void }) {
  const [e, setE] = useState(initial);
  const [error, setError] = useState("");
  function submit() {
    const err = validateEvent({ v: 1, ...e, revoked: [], madeAt: 0 });
    if (err) return setError(err);
    onSave({ ...e, name: e.name.trim(), updatedAt: new Date().toISOString() });
  }
  return (
    <div data-testid="event-form">
      <div class="card">
        <label class="field">
          <span>行事の名前</span>
          <input name="name" value={e.name} style="width:100%" onInput={(x) => setE({ ...e, name: (x.target as HTMLInputElement).value })} />
        </label>
        <label class="field">
          <span>日付</span>
          <input type="date" name="date" value={e.date} onInput={(x) => setE({ ...e, date: (x.target as HTMLInputElement).value })} />
        </label>
        <label class="field">
          <span>1人の子につき入場できる保護者の数</span>
          <select
            name="maxPerChild"
            value={e.maxPerChild ?? 0}
            onChange={(x) => {
              const v = Number((x.target as HTMLSelectElement).value);
              setE({ ...e, maxPerChild: v || null });
            }}
          >
            <option value={0}>決めない</option>
            {ALL_GUARDIAN_SLOTS.map((n) => (
              <option value={n}>{n}人まで</option>
            ))}
          </select>
        </label>
        <label>
          <input type="checkbox" name="allowReentry" checked={e.allowReentry} onChange={(x) => setE({ ...e, allowReentry: (x.target as HTMLInputElement).checked })} /> 退場した後の再入場を認める
        </label>
      </div>
      <h3>時間帯と対象</h3>
      <p class="muted small">学年や組ごとに時間が違うときは、時間帯を分けてください。1人の子に複数の時間帯が当てはまるときは、組の指定 → 学年の指定 → 全校 の順に使います。</p>
      {e.windows.map((w, i) => (
        <WindowEditor
          w={w}
          onChange={(nw) => setE({ ...e, windows: e.windows.map((x, j) => (j === i ? nw : x)) })}
          onRemove={e.windows.length > 1 ? () => setE({ ...e, windows: e.windows.filter((_, j) => j !== i) }) : undefined}
        />
      ))}
      <button class="secondary" onClick={() => setE({ ...e, windows: [...e.windows, { ...newWindow(), label: "", targets: [] }] })}>
        時間帯を追加する
      </button>
      {error && <div class="notice ng">{error}</div>}
      <div class="row" style="margin-top:16px">
        <button onClick={submit}>保存する</button>
        <button class="secondary" onClick={onCancel}>
          やめる
        </button>
      </div>
    </div>
  );
}

export type Signer = { key: CryptoKey; publicKey: string };

function EventToken({ ev, signer, onClose }: { ev: AdminEvent; signer: Signer; onClose: () => void }) {
  const [token, setToken] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  const [revokedCount, setRevokedCount] = useState(0);
  useEffect(() => {
    (async () => {
      const year = eventYear(ev);
      // 今年度と前年度のカードの無効化だけを入れる（前年度のカードは4月末まで使えるため）
      const revoked = (await loadRevocations())
        .filter((r) => r.year === year || r.year === year - 1)
        .map(({ year, grade, class: c, number, slot, before }) => ({ year, grade, class: c, number, slot, before }));
      setRevokedCount(revoked.length);
      const cfg: EventConfig = { v: 1, id: ev.id, name: ev.name, date: ev.date, maxPerChild: ev.maxPerChild, allowReentry: ev.allowReentry, windows: ev.windows, revoked, madeAt: Math.floor(Date.now() / 1000) };
      setFingerprint(await keyFingerprint(signer.publicKey));
      setToken(await signPayload(signer.key, signer.publicKey, eventToJson(cfg)));
    })();
  }, [ev.id, ev.updatedAt]);
  if (!token) return <p class="muted">作成中…</p>;
  const tooLong = token.length > 2200;
  return (
    <div class="card" data-testid="event-token">
      <h2 style="margin-top:0">受付用の行事設定：{ev.name}</h2>
      <p>
        受付の端末で「来校パス 受付」の画面を開き、このQRを読み取るか、ファイルを読み込んでください。受付の端末は、当日は通信しなくても判定できます。
      </p>
      {tooLong ? (
        <div class="notice warn">設定が長いため、QRにできません。ファイルで読み込んでください。</div>
      ) : (
        <div class="qr" style="max-width:420px" dangerouslySetInnerHTML={{ __html: qrSvg(token, 4) }} />
      )}
      <div class="notice info">
        学校の鍵の確認番号：<strong data-testid="admin-fingerprint">{fingerprint}</strong>
        {"\n"}初めて使う受付の端末では、この番号が表示されます。同じであることを確かめてから登録してください。
      </div>
      <p class="muted small">無効にしたカード {revokedCount}件を含みます。カードを無効にしたときは、この設定を表示し直して、受付の端末に読み込み直してください。</p>
      <div class="row">
        <button onClick={() => downloadText(`行事設定_${ev.date}_${ev.name}.txt`, token)}>ファイルに保存する</button>
        <button class="secondary" onClick={onClose}>
          閉じる
        </button>
      </div>
      <details style="margin-top:8px">
        <summary class="muted small">文字列で渡す</summary>
        <textarea name="eventToken" readOnly value={token} />
      </details>
    </div>
  );
}

export function EventsTab({ signer }: { signer: Signer | null }) {
  const schoolKey = signer?.key ?? null;
  const [events, setEvents] = useState<AdminEvent[] | null>(null);
  const [editing, setEditing] = useState<AdminEvent | null>(null);
  const [showing, setShowing] = useState<AdminEvent | null>(null);
  useEffect(() => {
    loadEvents().then(setEvents);
  }, []);
  if (!events) return <p class="muted">読み込み中…</p>;
  if (editing)
    return (
      <EventForm
        initial={editing}
        onCancel={() => setEditing(null)}
        onSave={async (e) => {
          const next = [...events.filter((x) => x.id !== e.id), e].sort((a, b) => b.date.localeCompare(a.date));
          await saveEvents(next);
          setEvents(next);
          setEditing(null);
          if (schoolKey) setShowing(e);
        }}
      />
    );
  if (showing && signer) return <EventToken ev={showing} signer={signer} onClose={() => setShowing(null)} />;
  return (
    <>
      <button onClick={() => setEditing(newEvent())}>行事を作る</button>
      {!schoolKey && <div class="notice warn">受付用の行事設定を作るには、「学校の鍵」で鍵を開いてください。</div>}
      <table style="margin-top:12px">
        <thead>
          <tr>
            <th>日付</th>
            <th>行事</th>
            <th>時間帯</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id}>
              <td>{formatJpDate(e.date)}</td>
              <td>{e.name}</td>
              <td class="small">
                {e.windows.map((w) => (
                  <div>
                    {w.label || "時間帯"}（{w.targets.map(targetLabel).join("・")}）{w.open}〜{w.exit}
                  </div>
                ))}
              </td>
              <td style="white-space:nowrap">
                <button disabled={!schoolKey} onClick={() => setShowing(e)}>
                  受付用の設定
                </button>{" "}
                <button class="secondary" onClick={() => setEditing(e)}>
                  変更
                </button>{" "}
                <button
                  class="link"
                  onClick={async () => {
                    if (!confirm(`「${e.name}」を消しますか？（取り込んだ記録は残ります）`)) return;
                    const next = events.filter((x) => x.id !== e.id);
                    await saveEvents(next);
                    setEvents(next);
                  }}
                >
                  消す
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {events.length === 0 && <p class="muted">まだ行事がありません。</p>}
    </>
  );
}
