import { render } from "preact";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { defaultRsvpDeadline, formatJstStamp, schoolYearOf, jstNow, toMinutes, isHhmm } from "../../shared/time";
import { api } from "../lib/api";
import { critical, goLogin } from "../lib/passkey";
import { qrSvg } from "../lib/qr";
import { useAsync } from "../lib/use-async";
import { CardsTab, PrintContext, useIssuer } from "./admin-cards";
import { ProcedureTab, RenewalTab } from "./admin-year";
import { ExceptionsPanel } from "./admin-exceptions";
import { clearOfflineData } from "../lib/offline-store";
import "../style.css";

// 管理画面

type Role = "sysadmin" | "admin" | "reception";
type Me = { id: string; label: string; role: Role; school: string };
type Target = { grade: number | null; class: string | null };
type SlotForm = { label: string; entryOpen: string; entryClose: string; exitTime: string; targets: Target[] };
type EventForm = {
  id?: string;
  name: string;
  category: string;
  date: string;
  maxPerFamily: string;
  allowReentry: boolean;
  exitCheck: boolean;
  requiresRsvp: boolean;
  rsvpDeadline: string;
  status: "draft" | "published" | "closed";
  timeSlots: SlotForm[];
};
type EventRow = { id: string; name: string; category: string; date: string; status: EventForm["status"]; requiresRsvp: number };

const STATUS: Record<EventForm["status"], string> = { draft: "下書き", published: "公開", closed: "終了" };
const STATUS_PILL: Record<EventForm["status"], string> = { draft: "", published: "ok", closed: "" };


// ---------------------------------------------------------------- 行事

function targetText(t: Target): string {
  if (t.grade === null) return "全校";
  return t.class === null ? `${t.grade}年` : `${t.grade}年${/^\d+$/.test(t.class) ? `${t.class}組` : t.class}`;
}

function parseTargets(text: string): Target[] | null {
  const out: Target[] = [];
  for (const part of text.split(/[、,\s]+/).filter(Boolean)) {
    if (part === "全校") out.push({ grade: null, class: null });
    else {
      const m = /^([1-6])年(?:(.+?)組?)?$/.exec(part) ?? /^([1-6])(?:-(.+))?$/.exec(part);
      if (!m) return null;
      out.push({ grade: Number(m[1]), class: m[2] ? m[2].replace(/組$/, "") : null });
    }
  }
  return out;
}

const blankSlot = (label: string, targets: Target[]): SlotForm => ({ label, entryOpen: "09:00", entryClose: "", exitTime: "12:00", targets });

function templateFor(category: string): Partial<EventForm> {
  switch (category) {
    case "全校公開":
      return { maxPerFamily: "", requiresRsvp: false, timeSlots: [blankSlot("全校", [{ grade: null, class: null }])] };
    case "学年公開":
      return { maxPerFamily: "", requiresRsvp: false, timeSlots: [blankSlot("1・2年", [{ grade: 1, class: null }, { grade: 2, class: null }])] };
    case "学級公開":
      return { maxPerFamily: "", requiresRsvp: false, timeSlots: [blankSlot("1年1組", [{ grade: 1, class: "1" }])] };
    case "人数制限":
      return { maxPerFamily: "2", requiresRsvp: true, timeSlots: [blankSlot("6年", [{ grade: 6, class: null }])] };
    default:
      return { maxPerFamily: "", requiresRsvp: true, timeSlots: [blankSlot("全校", [{ grade: null, class: null }])] };
  }
}

function newEvent(): EventForm {
  return { name: "", category: "全校公開", date: jstNow().date, allowReentry: true, exitCheck: false, status: "draft", maxPerFamily: "", rsvpDeadline: "", ...templateFor("全校公開") } as EventForm;
}

function Timeline({ slots }: { slots: SlotForm[] }) {
  const valid = slots.filter((s) => isHhmm(s.entryOpen) && isHhmm(s.exitTime));
  if (valid.length === 0) return null;
  const start = Math.min(...valid.map((s) => toMinutes(s.entryOpen))) - 15;
  const end = Math.max(...valid.map((s) => toMinutes(s.exitTime))) + 15;
  const pct = (m: number) => `${((m - start) / (end - start)) * 100}%`;
  return (
    <div class="timeline">
      {valid.map((s, i) => {
        const open = toMinutes(s.entryOpen);
        const close = isHhmm(s.entryClose) ? toMinutes(s.entryClose) : toMinutes(s.exitTime);
        const exit = toMinutes(s.exitTime);
        return (
          <div class="tl-row" key={i}>
            <div class="tl-label">{s.label || `時間枠${i + 1}`}</div>
            <div class="tl-track">
              <div class="tl-bar" style={`left:${pct(open)};width:calc(${pct(close)} - ${pct(open)})`} title="受付" />
              <div class="tl-bar late" style={`left:${pct(close)};width:calc(${pct(exit)} - ${pct(close)})`} title="受付締切後" />
            </div>
          </div>
        );
      })}
      <div class="muted small">
        {`${Math.floor((start + 15) / 60)}:${String((start + 15) % 60).padStart(2, "0")}`} 〜 {`${Math.floor((end - 15) / 60)}:${String((end - 15) % 60).padStart(2, "0")}`}　青：受付中　黄：受付締切後（職員判断）
      </div>
    </div>
  );
}

function EventEditor({ initial, onDone }: { initial: EventForm; onDone: () => void }) {
  const [f, setF] = useState<EventForm>(initial);
  const [targetTexts, setTargetTexts] = useState(initial.timeSlots.map((s) => s.targets.map(targetText).join("、")));
  const { error, busy, run } = useAsync();
  const set = (patch: Partial<EventForm>) => setF({ ...f, ...patch });
  const setSlot = (i: number, patch: Partial<SlotForm>) => set({ timeSlots: f.timeSlots.map((s, j) => (j === i ? { ...s, ...patch } : s)) });

  function applyTemplate(category: string) {
    const t = templateFor(category);
    set({ category, ...t, rsvpDeadline: t.requiresRsvp && !f.rsvpDeadline ? defaultRsvpDeadline(f.date) : f.rsvpDeadline });
    setTargetTexts((t.timeSlots ?? []).map((s) => s.targets.map(targetText).join("、")));
  }

  async function save() {
    const timeSlots = f.timeSlots.map((s, i) => ({ ...s, targets: parseTargets(targetTexts[i] ?? "") ?? [] }));
    const bad = targetTexts.findIndex((t) => parseTargets(t) === null);
    if (bad >= 0) {
      alert(`時間枠${bad + 1}の対象の書き方が正しくありません。例：全校／3年／3年2組（「、」で区切る）`);
      return;
    }
    const body = {
      ...f,
      maxPerFamily: f.maxPerFamily === "" ? null : Number(f.maxPerFamily),
      rsvpDeadline: f.requiresRsvp ? f.rsvpDeadline : null,
      timeSlots,
    };
    const ok = await run(() => (f.id ? api(`/api/admin/events/${f.id}`, { method: "PUT", body }) : api("/api/admin/events", { body })));
    if (ok) onDone();
  }

  async function remove() {
    if (!f.id || !confirm("この行事を削除しますか？")) return;
    const ok = await run(() => api(`/api/admin/events/${f.id}`, { method: "DELETE" }));
    if (ok) onDone();
  }

  return (
    <div class="card">
      <h2 style="margin-top:0">{f.id ? "行事の編集" : "行事の作成"}</h2>
      <div class="row">
        <label class="field grow">
          <span>行事名</span>
          <input value={f.name} onInput={(e) => set({ name: (e.target as HTMLInputElement).value })} style="width:100%" />
        </label>
        <label class="field">
          <span>日付</span>
          <input type="date" value={f.date} onInput={(e) => set({ date: (e.target as HTMLInputElement).value })} />
        </label>
      </div>
      <div class="row">
        <label class="field">
          <span>区分（選ぶと時間枠の初期値が入ります）</span>
          <select value={f.category} onChange={(e) => applyTemplate((e.target as HTMLSelectElement).value)}>
            {["全校公開", "学年公開", "学級公開", "人数制限", "申込制"].map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label class="field">
          <span>1家族あたりの入校上限</span>
          <select value={f.maxPerFamily} onChange={(e) => set({ maxPerFamily: (e.target as HTMLSelectElement).value })}>
            <option value="">なし</option>
            {[1, 2, 3, 4, 5, 6].map((n) => (
              <option key={n} value={String(n)}>
                {n}人
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          <span>状態</span>
          <select value={f.status} onChange={(e) => set({ status: (e.target as HTMLSelectElement).value as EventForm["status"] })}>
            {(Object.keys(STATUS) as EventForm["status"][]).map((s) => (
              <option key={s} value={s}>
                {STATUS[s]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div class="row">
        <label>
          <input type="checkbox" checked={f.allowReentry} onChange={(e) => set({ allowReentry: (e.target as HTMLInputElement).checked })} /> 再入場を許可する
        </label>
        <label>
          <input type="checkbox" checked={f.exitCheck} onChange={(e) => set({ exitCheck: (e.target as HTMLInputElement).checked })} /> 退場時にもスキャンする（退場確認）
        </label>
      </div>
      <div class="row">
        <label>
          <input
            type="checkbox"
            checked={f.requiresRsvp}
            onChange={(e) => {
              const on = (e.target as HTMLInputElement).checked;
              set({ requiresRsvp: on, rsvpDeadline: on && !f.rsvpDeadline ? defaultRsvpDeadline(f.date) : f.rsvpDeadline });
            }}
          />{" "}
          事前申込が必要（保護者がアプリで「参加する／しない」を選ぶ）
        </label>
        {f.requiresRsvp && (
          <label>
            締切{" "}
            <input
              type="datetime-local"
              name="rsvpDeadline"
              value={f.rsvpDeadline}
              onInput={(e) => set({ rsvpDeadline: (e.target as HTMLInputElement).value })}
            />
          </label>
        )}
      </div>
      {f.requiresRsvp && (
        <p class="muted small">
          申込がない家族や「参加しない」の家族が来たときは、受付で ⚠（職員判断）になります。人数は「1家族あたりの入校上限」まで選べます（上限なしのときは6人まで）。
        </p>
      )}

      <h3>時間枠</h3>
      <p class="muted small">対象の書き方：全校／3年／3年2組（複数は「、」で区切る）。同じ学年に学年と学級の両方の時間枠があるときは、学級の時間枠が優先されます。</p>
      <table>
        <thead>
          <tr>
            <th>名前</th>
            <th>対象</th>
            <th>受付開始</th>
            <th>受付締切</th>
            <th>退場時刻</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {f.timeSlots.map((s, i) => (
            <tr key={i}>
              <td>
                <input value={s.label} onInput={(e) => setSlot(i, { label: (e.target as HTMLInputElement).value })} style="width:100px" />
              </td>
              <td>
                <input
                  value={targetTexts[i] ?? ""}
                  onInput={(e) => setTargetTexts(targetTexts.map((t, j) => (j === i ? (e.target as HTMLInputElement).value : t)))}
                  style="width:180px"
                />
              </td>
              <td>
                <input type="time" value={s.entryOpen} onInput={(e) => setSlot(i, { entryOpen: (e.target as HTMLInputElement).value })} />
              </td>
              <td>
                <input type="time" value={s.entryClose} onInput={(e) => setSlot(i, { entryClose: (e.target as HTMLInputElement).value })} />
              </td>
              <td>
                <input type="time" value={s.exitTime} onInput={(e) => setSlot(i, { exitTime: (e.target as HTMLInputElement).value })} />
              </td>
              <td>
                {f.timeSlots.length > 1 && (
                  <button
                    class="secondary"
                    onClick={() => {
                      set({ timeSlots: f.timeSlots.filter((_, j) => j !== i) });
                      setTargetTexts(targetTexts.filter((_, j) => j !== i));
                    }}
                  >
                    削除
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div class="row" style="margin:8px 0">
        <button
          class="secondary"
          onClick={() => {
            set({ timeSlots: [...f.timeSlots, blankSlot(`時間枠${f.timeSlots.length + 1}`, [])] });
            setTargetTexts([...targetTexts, ""]);
          }}
        >
          時間枠を追加
        </button>
      </div>
      <Timeline slots={f.timeSlots} />
      {error && <div class="notice ng">{error}</div>}
      <div class="row" style="margin-top:12px">
        <button disabled={busy} onClick={save}>
          保存
        </button>
        <button class="secondary" onClick={onDone}>
          キャンセル
        </button>
        <span class="grow" />
        {f.id && (
          <button class="danger" disabled={busy} onClick={remove}>
            削除
          </button>
        )}
      </div>
    </div>
  );
}

type Stats = { name: string; exitCheck: boolean; slots: { id: string; label: string; exitTime: string; entered: number; inside: number; overdue: string[] }[] };

function EventStats({ id, onClose }: { id: string; onClose: () => void }) {
  const [s, setS] = useState<Stats | null>(null);
  useEffect(() => {
    api<Stats>(`/api/admin/events/${id}/stats`).then(setS).catch(() => {});
  }, [id]);
  if (!s) return null;
  return (
    <div class="card">
      <div class="row">
        <h3 class="grow" style="margin:0">{s.name}：入校状況</h3>
        <a class="button secondary" href={`/api/admin/events/${id}/entries.csv`}>
          入校記録CSV
        </a>
        <button class="secondary" onClick={onClose}>
          閉じる
        </button>
      </div>
      <table>
        <thead>
          <tr>
            <th>時間枠</th>
            <th>入場</th>
            <th>校内</th>
            {s.exitCheck && <th>退場時刻を過ぎて未退場</th>}
          </tr>
        </thead>
        <tbody>
          {s.slots.map((x) => (
            <tr key={x.id}>
              <td>{x.label}</td>
              <td>{x.entered}</td>
              <td>{x.inside}</td>
              {s.exitCheck && <td>{x.overdue.length > 0 ? x.overdue.join("、") : "0"}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type RsvpSum = { families: number; attending: number; people: number; declined: number; unanswered: number };
type RsvpSummary = { name: string; deadline: string | null; total: RsvpSum; classes: (RsvpSum & { grade: number; class: string })[] };

function EventRsvps({ id, onClose }: { id: string; onClose: () => void }) {
  const [s, setS] = useState<RsvpSummary | null>(null);
  useEffect(() => {
    api<RsvpSummary>(`/api/admin/events/${id}/rsvps`).then(setS).catch(() => {});
  }, [id]);
  if (!s) return null;
  const row = (label: string, x: RsvpSum, key: string) => (
    <tr key={key}>
      <td>{label}</td>
      <td>{x.families}</td>
      <td>{x.attending}</td>
      <td>{x.people}</td>
      <td>{x.declined}</td>
      <td>{x.unanswered > 0 ? <strong>{x.unanswered}</strong> : 0}</td>
    </tr>
  );
  return (
    <div class="card" data-testid="rsvp-summary">
      <div class="row">
        <h3 class="grow" style="margin:0">
          {s.name}：申込状況{s.deadline && <span class="muted small">（締切 {formatJstStamp(s.deadline)}）</span>}
        </h3>
        <a class="button secondary" href={`/api/admin/events/${id}/rsvps.csv`}>
          申込一覧CSV
        </a>
        <button class="secondary" onClick={onClose}>
          閉じる
        </button>
      </div>
      <p class="muted small">家族は、対象の児童のうちいちばん上の子の学級で数えています。CSVには未回答の家族も入ります（児童の番号だけ）。</p>
      <table>
        <thead>
          <tr>
            <th>学級</th>
            <th>対象の家族</th>
            <th>参加</th>
            <th>参加人数</th>
            <th>不参加</th>
            <th>未回答</th>
          </tr>
        </thead>
        <tbody>
          {s.classes.map((c) => row(`${c.grade}年${/^\d+$/.test(c.class) ? `${c.class}組` : c.class}`, c, `${c.grade}|${c.class}`))}
          {row("合計", s.total, "total")}
        </tbody>
      </table>
    </div>
  );
}

function EventsTab({ school }: { school: string }) {
  const [list, setList] = useState<EventRow[]>([]);
  const [excId, setExcId] = useState<string | null>(null);
  const [editing, setEditing] = useState<EventForm | null>(null);
  const [statsId, setStatsId] = useState<string | null>(null);
  const [rsvpId, setRsvpId] = useState<string | null>(null);
  const { error, run } = useAsync();
  const load = () => run(async () => setList((await api<{ events: EventRow[] }>("/api/admin/events")).events));
  useEffect(() => {
    load();
  }, []);

  async function edit(id: string) {
    const e = await run(() =>
      api<EventForm & { maxPerFamily: number | null; rsvpDeadline: string | null; timeSlots: (SlotForm & { entryClose: string | null })[] }>(`/api/admin/events/${id}`),
    );
    if (e)
      setEditing({
        ...e,
        rsvpDeadline: e.rsvpDeadline ?? "",
        maxPerFamily: e.maxPerFamily === null ? "" : String(e.maxPerFamily),
        timeSlots: e.timeSlots.map((s) => ({ ...s, entryClose: s.entryClose ?? "" })) });
  }

  if (editing) {
    return (
      <EventEditor
        initial={editing}
        onDone={() => {
          setEditing(null);
          load();
        }}
      />
    );
  }
  return (
    <>
      <div class="row">
        <h2 class="grow">行事</h2>
        <button onClick={() => setEditing(newEvent())}>行事を作成</button>
      </div>
      {statsId && <EventStats key={statsId} id={statsId} onClose={() => setStatsId(null)} />}
      {rsvpId && <EventRsvps key={rsvpId} id={rsvpId} onClose={() => setRsvpId(null)} />}
      {excId && (
        <ExceptionsPanel key={excId} id={excId} name={list.find((e) => e.id === excId)?.name ?? ""} school={school} onClose={() => setExcId(null)} />
      )}
      {error && <div class="notice ng">{error}</div>}
      <table>
        <thead>
          <tr>
            <th>日付</th>
            <th>行事名</th>
            <th>区分</th>
            <th>状態</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((e) => (
            <tr key={e.id}>
              <td>{e.date}</td>
              <td>{e.name}</td>
              <td>{e.category}</td>
              <td>
                <span class={`pill ${STATUS_PILL[e.status]}`}>{STATUS[e.status]}</span>
              </td>
              <td class="row">
                <button class="secondary" onClick={() => edit(e.id)}>
                  編集
                </button>
                <button class="secondary" onClick={() => setStatsId(e.id)}>
                  入校状況
                </button>
                {e.requiresRsvp ? (
                  <button class="secondary" onClick={() => setRsvpId(e.id)}>
                    申込状況
                  </button>
                ) : null}
                {e.status !== "closed" && (
                  <button class="secondary" onClick={() => setExcId(e.id)}>
                    紙のQR・手動
                  </button>
                )}
              </td>
            </tr>
          ))}
          {list.length === 0 && (
            <tr>
              <td colSpan={5} class="muted">
                行事はまだありません
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

// ---------------------------------------------------------------- 家族枠

type FamilyRow = {
  familyId: string;
  number: number;
  needsCheck: boolean;
  slots: { id: string; slotNo: number; status: string }[];
  siblings: string[];
  links: { id: number; children: string }[];
};
const SLOT_PILL: Record<string, [string, string]> = { active: ["ok", "登録済"], unregistered: ["", "未登録"], disabled: ["ng", "無効"] };

function FamiliesTab({ school }: { school: string }) {
  const [year, setYear] = useState(schoolYearOf(jstNow().date));
  const [classes, setClasses] = useState<{ grade: number; class: string; n: number }[]>([]);
  const [sel, setSel] = useState("");
  const [rows, setRows] = useState<FamilyRow[]>([]);
  const { error, busy, run } = useAsync();

  useEffect(() => {
    run(async () => setClasses((await api<{ classes: { grade: number; class: string; n: number }[] }>(`/api/admin/classes?year=${year}`)).classes));
  }, [year]);
  const load = () => {
    if (!sel) return;
    const [g, k] = sel.split("|");
    run(async () => setRows((await api<{ families: FamilyRow[] }>(`/api/admin/families?year=${year}&grade=${g}&class=${encodeURIComponent(k)}`)).families));
  };
  useEffect(load, [sel, year]);

  const disable = (slotId: string, label: string) => {
    if (!confirm(`${label} を無効にしますか？この家族枠のスマホでは入校できなくなります。`)) return;
    run(() => critical(() => api(`/api/admin/slots/${slotId}/disable`, { body: {} }))).then(load);
  };
  const toggleCheck = (r: FamilyRow) => {
    const msg = r.needsCheck ? "「要確認」を外しますか？" : "この家族を「要確認」にしますか？受付でQRを読み取ると「職員室へ確認」と表示されます。";
    if (!confirm(msg)) return;
    run(() => critical(() => api(`/api/admin/families/${r.familyId}/needs-check`, { body: { value: !r.needsCheck } }))).then(load);
  };

  const unlink = (linkId: number, label: string) => {
    if (!confirm(`${label} との兄弟姉妹の結びつけを解除しますか？\n解除した児童の家族には、登録カードの再発行が必要です。`)) return;
    run(() => critical(() => api(`/api/admin/links/${linkId}/unlink`, { body: {} }))).then(load);
  };

  const issuer = useIssuer(school);
  const reissue = async (r: FamilyRow) => {
    const label = `${g}年${k}組${r.number}番`;
    const t = await run(() =>
      api<{ targets: { slots: unknown[] }[] }>("/api/admin/cards/targets", { body: { year, familyId: r.familyId, reset: true } }),
    );
    if (!t) return;
    const n = t.targets[0].slots.length;
    if (!confirm(`${label} の家族に、未登録・無効の枠の登録カード（${n}枚）を再発行しますか？\n前に発行した未使用のカードは使えなくなります。無効にした枠も、新しいカードで登録できるようになります。`)) return;
    if (await issuer.issue(year, jstNow(new Date(Date.now() + 30 * 86400_000)).date, t.targets as never, { reset: true, label: `再発行 ${label}` })) load();
  };

  const [g, k] = sel.split("|");
  const registered = rows.filter((r) => r.slots.some((s) => s.status === "active")).length;
  return (
    <>
      <h2>家族枠</h2>
      <div class="row">
        <label>
          年度 <input type="number" value={year} onInput={(e) => setYear(Number((e.target as HTMLInputElement).value))} style="width:90px" />
        </label>
        <select value={sel} onChange={(e) => setSel((e.target as HTMLSelectElement).value)}>
          <option value="">学級を選ぶ</option>
          {classes.map((c) => (
            <option key={`${c.grade}|${c.class}`} value={`${c.grade}|${c.class}`}>
              {c.grade}年{/^\d+$/.test(c.class) ? `${c.class}組` : c.class}（{c.n}人）
            </option>
          ))}
        </select>
        {classes.length === 0 && <span class="muted small">この年度の児童データがありません。「取込」から登録してください。</span>}
      </div>
      {error && <div class="notice ng">{error}</div>}
      {issuer.error && <div class="notice ng">{issuer.error}</div>}
      {sel && (
        <>
          <p class="muted small">
            1枠以上登録済みの家族：{registered} / {rows.length}
          </p>
          <table>
            <thead>
              <tr>
                <th>番号</th>
                <th>兄弟姉妹</th>
                <th>家族枠（1〜6）</th>
                <th>要確認</th>
                <th>カード</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.familyId + r.number}>
                  <td>{r.number}番</td>
                  <td class="small">
                    {r.siblings.join("、")}
                    {r.links.map((l) => (
                      <div key={l.id}>
                        <button class="secondary" style="min-height:0;padding:0 6px;font-size:0.75rem" disabled={busy} onClick={() => unlink(l.id, l.children)}>
                          {l.children} の結びつけを解除
                        </button>
                      </div>
                    ))}
                  </td>
                  <td>
                    <div class="row">
                      {r.slots.map((s) => (
                        <span key={s.id} class={`pill ${SLOT_PILL[s.status][0]}`}>
                          {s.slotNo}:{SLOT_PILL[s.status][1]}
                          {s.status !== "disabled" && (
                            <button
                              class="secondary"
                              style="min-height:0;padding:0 6px;margin-left:4px;font-size:0.75rem"
                              disabled={busy}
                              onClick={() => disable(s.id, `${g}年${k}組${r.number}番 家族${s.slotNo}`)}
                            >
                              無効化
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <button class={r.needsCheck ? "danger" : "secondary"} disabled={busy} onClick={() => toggleCheck(r)}>
                      {r.needsCheck ? "要確認" : "なし"}
                    </button>
                  </td>
                  <td>
                    <button class="secondary" disabled={busy || issuer.busy || r.slots.every((s) => s.status === "active")} onClick={() => reissue(r)}>
                      再発行
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- 取込

/** 初年度：名簿CSVから家族を作る（カードは「カード発行」で作る） */
function RosterImport() {
  const [year, setYear] = useState(schoolYearOf(jstNow().date));
  const [csv, setCsv] = useState("");
  const [checked, setChecked] = useState<{ families: number; children: number } | null>(null);
  const [done, setDone] = useState("");
  const { error, busy, run } = useAsync();
  async function check() {
    setChecked(null);
    const r = await run(() => api<{ families: number; children: number }>("/api/admin/roster", { body: { year, csv, dryRun: true } }));
    if (r) setChecked(r);
  }
  async function submit() {
    const r = await run(() => critical(() => api<{ families: number; children: number }>("/api/admin/roster", { body: { year, csv } })));
    if (r) {
      setDone(`登録しました：児童 ${r.children}人・家族 ${r.families}（各6枠）。続けて「カード発行」で登録カードを作ってください。`);
      setChecked(null);
      setCsv("");
    }
  }
  return (
    <>
      <h2>名簿から始める（初年度）</h2>
      <div class="card">
        <p class="small">
          名簿CSV（1行目は <code>年,組,番号,兄弟グループ</code>。氏名は入れない）から、家族と家族枠を作ります。兄弟グループに同じ文字を入れた児童は1つの家族になります（空欄なら1人1家族。保護者があとでアプリで結びつけることもできます）。
          2年目からは「年度更新」を使います。
        </p>
        <div class="row">
          <label>
            年度 <input type="number" value={year} onInput={(e) => (setYear(Number((e.target as HTMLInputElement).value)), setChecked(null))} style="width:90px" />
          </label>
          <input
            type="file"
            accept=".csv"
            name="roster"
            onChange={async (e) => {
              const f = (e.target as HTMLInputElement).files?.[0];
              setChecked(null);
              setDone("");
              setCsv(f ? await f.text() : "");
            }}
          />
          <button class="secondary" disabled={busy || !csv} onClick={check}>
            確認する
          </button>
        </div>
        {checked && (
          <div class="notice info">
            {year}年度：児童 {checked.children}人・家族 {checked.families}（各6枠）を作ります。
            <div style="margin-top:6px">
              <button disabled={busy} onClick={submit}>
                登録する
              </button>
            </div>
          </div>
        )}
        {error && <div class="notice ng">{error}</div>}
        {done && <div class="notice ok">{done}</div>}
      </div>
    </>
  );
}

function ImportTab() {
  const [files, setFiles] = useState<Record<string, string>>({});
  const [done, setDone] = useState("");
  const { error, busy, run } = useAsync();
  const names = ["families", "children", "guardian_slots", "invite_codes"];

  async function pick(list: FileList | null) {
    const out: Record<string, string> = { ...files };
    for (const f of Array.from(list ?? [])) {
      const key = f.name.replace(/\.csv$/, "");
      if (names.includes(key)) out[key] = await f.text();
    }
    setFiles(out);
  }

  async function submit() {
    const r = await run(() => critical(() => api<{ families: number; children: number; slots: number; codes: number }>("/api/admin/import", { body: files })));
    if (r) {
      setDone(`取り込みました：家族 ${r.families}、児童 ${r.children}、家族枠 ${r.slots}、登録コード ${r.codes}`);
      setFiles({});
    }
  }

  return (
    <>
      <RosterImport />
      <h2>登録カード作成ツールのデータを取り込む</h2>
      <div class="card">
        <p>
          登録カード作成ツール（<code>tools/issue_cards</code>）が出力した <code>import</code> フォルダの4つのCSVを選んでください。
        </p>
        <input type="file" accept=".csv" multiple onChange={(e) => pick((e.target as HTMLInputElement).files)} />
        <ul class="small">
          {names.map((n) => (
            <li key={n}>
              {n}.csv：{files[n] ? `${files[n].split(/\r?\n/).filter(Boolean).length - 1}行` : <span class="muted">未選択</span>}
            </li>
          ))}
        </ul>
        <p class="muted small">取り込みの前に、もう一度本人確認（指紋・顔認証）を行います。登録コードはハッシュだけが保存されます。</p>
        <button disabled={busy || names.some((n) => !files[n])} onClick={submit}>
          取り込む
        </button>
        {error && <div class="notice ng">{error}</div>}
        {done && <div class="notice ok">{done}</div>}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- 職員

type StaffRow = {
  id: string;
  label: string;
  role: Role;
  status: "active" | "suspended";
  created_at: string;
  last_login: string | null;
  event_days_only: number;
};
const ROLE: Record<Role, string> = { sysadmin: "システム管理者", admin: "管理者", reception: "受付" };

function StaffTab({ me }: { me: Me }) {
  const [list, setList] = useState<StaffRow[]>([]);
  const [role, setRole] = useState<Role>("reception");
  const [label, setLabel] = useState("");
  const [invite, setInvite] = useState<{ url: string; expiresAt: string } | null>(null);
  const [eventDaysOnly, setEventDaysOnly] = useState(true);
  const { error, busy, run } = useAsync();
  const load = () => run(async () => setList((await api<{ staff: StaffRow[] }>("/api/admin/staff")).staff));
  useEffect(() => {
    load();
  }, []);

  async function create() {
    const r = await run(() => critical(() => api<{ url: string; expiresAt: string }>("/api/admin/staff/invites", { body: { role, label, eventDaysOnly } })));
    if (r) {
      setInvite(r);
      setLabel("");
    }
  }
  const setStatus = (s: StaffRow, status: "active" | "suspended") => {
    if (!confirm(`${s.label} を${status === "suspended" ? "停止" : "再開"}しますか？`)) return;
    run(() => critical(() => api(`/api/admin/staff/${s.id}/status`, { body: { status } }))).then(load);
  };
  const setEventDays = (s: StaffRow, on: boolean) =>
    run(() => critical(() => api(`/api/admin/staff/${s.id}/event-days`, { body: { on } }))).then(load);
  const roles: Role[] = me.role === "sysadmin" ? ["reception", "admin", "sysadmin"] : ["reception"];

  return (
    <>
      <h2>職員アカウント</h2>
      <div class="card">
        <h3 style="margin-top:0">アカウントを発行する</h3>
        <p class="muted small">個人名は入れず、「受付端末1」「管理者2」のような名前にしてください。発行すると招待QRが表示されます（10分で無効）。</p>
        <div class="row">
          <select value={role} onChange={(e) => setRole((e.target as HTMLSelectElement).value as Role)}>
            {roles.map((r) => (
              <option key={r} value={r}>
                {ROLE[r]}
              </option>
            ))}
          </select>
          <input placeholder="アカウント名" value={label} onInput={(e) => setLabel((e.target as HTMLInputElement).value)} />
          <button disabled={busy || !label.trim()} onClick={create}>
            招待QRを発行
          </button>
        </div>
        {role === "reception" && (
          <label class="small">
            <input type="checkbox" name="eventDaysOnly" checked={eventDaysOnly} onChange={(e) => setEventDaysOnly((e.target as HTMLInputElement).checked)} />{" "}
            行事のある日だけ使える（公開中の行事がない日は、ログインも受付もできない）
          </label>
        )}
        {invite && (
          <div class="center">
            <div class="qr" style="max-width:240px" dangerouslySetInnerHTML={{ __html: qrSvg(invite.url) }} />
            <p class="small">
              登録する端末のカメラで読み取ってください（{new Date(invite.expiresAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}まで有効）
            </p>
            <details class="small">
              <summary>URLを表示</summary>
              <code style="word-break:break-all">{invite.url}</code>
            </details>
          </div>
        )}
      </div>
      {error && <div class="notice ng">{error}</div>}
      <table>
        <thead>
          <tr>
            <th>アカウント</th>
            <th>役割</th>
            <th>状態</th>
            <th>使える日</th>
            <th>最終ログイン</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((s) => (
            <tr key={s.id}>
              <td>
                {s.label}
                {s.id === me.id && <span class="muted small">（自分）</span>}
              </td>
              <td>{ROLE[s.role]}</td>
              <td>{s.status === "active" ? <span class="pill ok">有効</span> : <span class="pill ng">停止</span>}</td>
              <td class="small">
                {s.role !== "reception" ? (
                  "—"
                ) : (
                  <>
                    {s.event_days_only ? "行事の日だけ" : "いつでも"}
                    {(me.role === "sysadmin" || me.role === "admin") && (
                      <button class="link small" disabled={busy} onClick={() => setEventDays(s, !s.event_days_only)}>
                        {s.event_days_only ? "いつでも使えるようにする" : "行事の日だけにする"}
                      </button>
                    )}
                  </>
                )}
              </td>
              <td class="small">{s.last_login ? new Date(s.last_login).toLocaleString("ja-JP") : "—"}</td>
              <td>
                {s.id !== me.id && (me.role === "sysadmin" || s.role === "reception") && (
                  <button class="secondary" disabled={busy} onClick={() => setStatus(s, s.status === "active" ? "suspended" : "active")}>
                    {s.status === "active" ? "停止" : "再開"}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

// ---------------------------------------------------------------- 操作ログ

const ACTION: Record<string, string> = {
  "staff.setup": "初期設定",
  "staff.invite": "職員の招待",
  "staff.invite_accepted": "職員の登録",
  "staff.login": "ログイン",
  "staff.login_failed": "ログイン失敗",
  "staff.login_new_device": "ログイン（新しい端末）",
  "staff.event_days_on": "受付アカウントを行事の日だけに",
  "staff.event_days_off": "受付アカウントをいつでも使えるように",
  "security.ack": "ログインのお知らせの確認",
  "staff.suspend": "職員の停止",
  "staff.resume": "職員の再開",
  "event.create": "行事の作成",
  "event.update": "行事の更新",
  "event.delete": "行事の削除",
  "event.export": "入校記録の出力",
  "event.rsvp_export": "申込一覧の出力",
  "import.cards": "登録カードの取込",
  "import.roster": "名簿の登録（初年度）",
  "slot.disable": "家族枠の無効化",
  "family.needs_check_on": "要確認の設定",
  "family.needs_check_off": "要確認の解除",
  "family.unlink": "兄弟姉妹の結びつけ解除",
  "cards.issue": "登録カードの発行",
  "paper.issue": "紙のQRの発行",
  "retention.purge": "保存期間を過ぎた入校記録の削除（自動）",
  "settings.retention": "入校記録の保存期間の変更",
  "entry.manual": "手動の入退校記録",
  "cards.reissue": "登録カードの再発行",
  "renewal.apply": "年度更新の確定",
  "renewal.undo": "年度更新の取り消し",
  "renewal.finalize": "年度更新の反映（4月1日）",
  "procedure.update": "手続き期間の設定",
  "procedure.print": "未完了一覧の印刷",
  "parent.slot_release": "保護者：家族枠の解除",
  "parent.invite": "保護者：家族の招待",
  "parent.transfer": "保護者：機種変更の引き継ぎ",
  "parent.link_sibling": "保護者：兄弟姉妹の結びつけ",
  "scan.offline": "受付：オフライン用データの取り込み",
  "scan.sync": "受付：オフラインの記録の送信",
  "push.plan": "通知の送信（自動）",
};

const ymdJp = (d: string) => {
  const [y, m, day] = d.split("-").map(Number);
  return `${y}年${m}月${day}日`;
};

/** データの保持（設計書 10章）：入校記録の保存期間 */
function RetentionSetting() {
  const [r, setR] = useState<{ years: number; cutoff: string; oldest: string | null } | null>(null);
  const [years, setYears] = useState(1);
  const [saved, setSaved] = useState(false);
  const { error, busy, run } = useAsync();
  const load = () =>
    api<{ years: number; cutoff: string; oldest: string | null }>("/api/admin/settings/retention")
      .then((x) => {
        setR(x);
        setYears(x.years);
      })
      .catch(() => {});
  useEffect(() => {
    load();
  }, []);
  if (!r) return null;
  const save = () =>
    run(async () => {
      await critical(() => api("/api/admin/settings/retention", { method: "PUT", body: { years } }));
      setSaved(true);
      await load();
    });
  return (
    <div class="card" data-testid="retention">
      <h3 style="margin-top:0">入校記録の保存期間</h3>
      <p class="small">
        入校記録（と、その行事の事前申込・紙のQR）は、年度末から決めた年数がたつと自動で削除します。行事の名前と日付は残ります。
        {"\n"}今の設定では、<strong>{ymdJp(r.cutoff)}より前</strong>の行事の記録を削除します。
        {r.oldest ? `（残っている最も古い記録：${ymdJp(r.oldest)}）` : "（入校記録はまだありません）"}
      </p>
      <div class="row">
        <label>
          年度末から{" "}
          <select name="retentionYears" value={years} onChange={(e) => setYears(Number((e.target as HTMLSelectElement).value))}>
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n}年
              </option>
            ))}
          </select>{" "}
          残す
        </label>
        <button class="secondary" disabled={busy || years === r.years} onClick={save}>
          変更する
        </button>
        {saved && <span class="small">変更しました</span>}
      </div>
      {error && <div class="notice ng">{error}</div>}
    </div>
  );
}

function AuditTab() {
  const [log, setLog] = useState<{ at: string; staff_label: string | null; action: string; detail: string }[]>([]);
  useEffect(() => {
    api<{ log: typeof log }>("/api/admin/audit").then((r) => setLog(r.log)).catch(() => {});
  }, []);
  return (
    <>
      <RetentionSetting />
      <h2>操作ログ</h2>
      <table>
        <thead>
          <tr>
            <th>日時</th>
            <th>アカウント</th>
            <th>操作</th>
            <th>内容</th>
          </tr>
        </thead>
        <tbody>
          {log.map((l, i) => (
            <tr key={i} class={l.action === "staff.login_failed" ? "warn" : ""}>
              <td class="small">{new Date(l.at).toLocaleString("ja-JP")}</td>
              <td>{l.staff_label ?? "—"}</td>
              <td>{ACTION[l.action] ?? l.action}</td>
              <td class="small muted">{l.detail === "{}" ? "" : l.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

// ---------------------------------------------------------------- ログインのお知らせ

type Alert = { id: number; at: string; last_at: string; kind: string; staff_label: string | null; count: number; mine: boolean };

function alertText(a: Alert): string {
  const when = new Date(a.last_at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const times = a.count > 1 ? `${a.count}回、` : "";
  if (a.kind === "new_device") return `「${a.staff_label}」が新しい端末からログインしました（${when}）`;
  if (a.kind === "login_failed") return `「${a.staff_label}」のログインで本人確認に失敗しました（${times}最後は ${when}）`;
  return `登録されていないパスキーでログインしようとした記録があります（${times}最後は ${when}）`;
}

/** 新しい端末からのログインやログインの失敗を、管理者の画面に出す（設計書 12.2） */
function SecurityAlerts() {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const load = () =>
    api<{ alerts: Alert[] }>("/api/admin/security-alerts")
      .then((r) => setAlerts(r.alerts))
      .catch(() => {});
  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);
  if (alerts.length === 0) return null;
  return (
    <div class="notice warn" data-testid="security-alerts">
      <strong>ログインのお知らせ</strong>
      <div class="small">心当たりがない場合は、そのアカウントを「職員」で停止してください。</div>
      {alerts.map((a) => (
        <div key={a.id} class="row" style="margin-top:6px;align-items:center">
          <span>{alertText(a)}</span>
          {a.mine ? (
            <span class="muted small">（自分のアカウントのため、ほかの管理者が確認します）</span>
          ) : (
            <button
              class="secondary small"
              onClick={() =>
                api(`/api/admin/security-alerts/${a.id}/ack`, { body: {} })
                  .then(load)
                  .catch(() => {})
              }
            >
              確認しました
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- 全体

const TABS = [
  ["events", "行事"],
  ["families", "家族枠"],
  ["import", "取込"],
  ["cards", "カード発行"],
  ["renewal", "年度更新"],
  ["procedure", "年度初めの手続き"],
  ["staff", "職員"],
  ["audit", "操作ログ"],
] as const;

function Admin() {
  const [me, setMe] = useState<Me | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("events");
  const [printDoc, setPrintDoc] = useState<ComponentChildren | null>(null);
  useEffect(() => {
    api<Me>("/api/staff/me")
      .then((m) => (m.role === "reception" ? (location.href = "/scan") : setMe(m)))
      .catch(goLogin);
  }, []);
  if (!me) return <main class="muted">読み込んでいます…</main>;
  // 印刷画面（登録カードなど）は、管理画面全体に代えて表示する
  if (printDoc) return <PrintContext.Provider value={setPrintDoc}>{printDoc}</PrintContext.Provider>;
  return (
    <PrintContext.Provider value={setPrintDoc}>
      <header class="bar">
        <h1>来校パス 管理画面（{me.school}）</h1>
        <span class="muted small">{me.label}</span>
        <a class="button secondary" href="/scan">
          受付
        </a>
        <button
          class="secondary"
          onClick={async () => {
            await api("/api/staff/logout", { body: {} });
            await clearOfflineData().catch(() => {});
            location.href = "/staff";
          }}
        >
          ログアウト
        </button>
      </header>
      <main class="wide">
        <SecurityAlerts />
        <div class="tabs">
          {TABS.map(([k, v]) => (
            <button key={k} class={tab === k ? "active" : ""} onClick={() => setTab(k)}>
              {v}
            </button>
          ))}
        </div>
        {tab === "events" && <EventsTab school={me.school} />}
        {tab === "families" && <FamiliesTab school={me.school} />}
        {tab === "import" && <ImportTab />}
        {tab === "cards" && <CardsTab school={me.school} />}
        {tab === "renewal" && <RenewalTab />}
        {tab === "procedure" && <ProcedureTab />}
        {tab === "staff" && <StaffTab me={me} />}
        {tab === "audit" && <AuditTab />}
      </main>
    </PrintContext.Provider>
  );
}

render(<Admin />, document.getElementById("app")!);
