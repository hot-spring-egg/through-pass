import { useEffect, useState } from "preact/hooks";
import { formatJpDate, jstNow, schoolYearOf } from "../../shared/time";
import { api } from "../lib/api";
import { critical } from "../lib/passkey";
import { useAsync } from "../lib/use-async";

// 管理画面：年度更新ウィザード（設計書 12.3）と、年度初めの手続き（12.6）

type ProcedureSettings = { startDates: Record<string, string>; deadline: string; notifyHour: number; reminderDays: number[] };
type Counts = { continuing: number; newcomers: number; leaving: number; continuingFamilies: number; newFamilies: number; endingFamilies: number };
type Preview = { errors: string[]; moreErrors: number; warnings: string[]; counts: Counts; leaving: string[] };
type RenewalStatus = {
  toYear: number;
  fromYearChildren: number;
  toYearChildren: number;
  renewal: { status: "applied" | "finalized"; effectiveDate: string; appliedAt: string; appliedBy: string | null; finalizedAt: string | null; counts: Counts } | null;
  procedure: ProcedureSettings;
};

const classLabel = (g: number, k: string) => `${g}年${/^\d+$/.test(k) ? `${k}組` : k}`;

/** 始業式（2〜6年）・入学式（1年）・締切の入力 */
function ProcedureFields({ value, onChange }: { value: ProcedureSettings; onChange: (v: ProcedureSettings) => void }) {
  const opening = value.startDates["2"] ?? "";
  const entrance = value.startDates["1"] ?? "";
  const setOpening = (d: string) => {
    const sd = { ...value.startDates };
    for (let g = 2; g <= 6; g++) sd[String(g)] = d;
    onChange({ ...value, startDates: sd });
  };
  return (
    <div class="row">
      <label class="field">
        <span>始業式の日（2〜6年の開始日）</span>
        <input type="date" name="opening" value={opening} onInput={(e) => setOpening((e.target as HTMLInputElement).value)} />
      </label>
      <label class="field">
        <span>入学式の日（1年の開始日）</span>
        <input
          type="date"
          name="entrance"
          value={entrance}
          onInput={(e) => onChange({ ...value, startDates: { ...value.startDates, "1": (e.target as HTMLInputElement).value } })}
        />
      </label>
      <label class="field">
        <span>手続きの締切</span>
        <input type="date" name="deadline" value={value.deadline} onInput={(e) => onChange({ ...value, deadline: (e.target as HTMLInputElement).value })} />
      </label>
    </div>
  );
}

export function RenewalTab() {
  const now = jstNow();
  // 1〜3月は翌年度、4月以降はその年度を初期値にする
  const [toYear, setToYear] = useState(Number(now.date.slice(5, 7)) < 4 ? schoolYearOf(now.date) + 1 : schoolYearOf(now.date));
  const [status, setStatus] = useState<RenewalStatus | null>(null);
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [proc, setProc] = useState<ProcedureSettings | null>(null);
  const [done, setDone] = useState("");
  const { error, busy, run } = useAsync();

  const load = () =>
    run(async () => {
      const s = await api<RenewalStatus>(`/api/admin/renewal/${toYear}`);
      setStatus(s);
      setProc(s.procedure);
    });
  useEffect(() => {
    setPreview(null);
    setDone("");
    load();
  }, [toYear]);

  async function check() {
    setPreview(null);
    const p = await run(() => api<Preview>(`/api/admin/renewal/${toYear}/preview`, { body: { csv } }));
    if (p) setPreview(p);
  }

  async function apply() {
    if (!proc || !preview) return;
    const c = preview.counts;
    if (!confirm(`${toYear}年度の年度更新を確定しますか？\n継続 ${c.continuing}人 / 新規 ${c.newcomers}人 / 卒業・転出 ${c.leaving}人\n終了する家族の枠は ${toYear}年4月1日に無効になります。`)) return;
    const r = await run(() => critical(() => api<{ counts: Counts }>(`/api/admin/renewal/${toYear}/apply`, { body: { csv, ...proc } })));
    if (r) {
      setDone(`確定しました。新しい家族 ${r.counts.newFamilies} の登録カードを「カード発行」で作ってください。`);
      setPreview(null);
      setCsv("");
      setFileName("");
      load();
    }
  }

  async function undo() {
    if (!confirm(`${toYear}年度の年度更新を取り消しますか？新しく作った家族と、${toYear}年度の番号が消えます。`)) return;
    const r = await run(() => critical(() => api(`/api/admin/renewal/${toYear}/undo`, { body: {} })));
    if (r) {
      setDone("取り消しました。");
      load();
    }
  }

  const r = status?.renewal;
  return (
    <>
      <div class="row">
        <h2 class="grow">年度更新</h2>
        <label>
          更新後の年度{" "}
          <input type="number" value={toYear} onInput={(e) => setToYear(Number((e.target as HTMLInputElement).value))} style="width:90px" />
        </label>
      </div>
      {error && <div class="notice ng">{error}</div>}
      {done && <div class="notice ok">{done}</div>}
      {status && r && (
        <div class="card" data-testid="renewal-status">
          <h3 style="margin-top:0">
            {toYear}年度の年度更新：{r.status === "finalized" ? "反映済み" : `確定済み（${formatJpDate(r.effectiveDate)}に反映）`}
          </h3>
          <p>
            継続 {r.counts.continuing}人 / 新規 {r.counts.newcomers}人 / 卒業・転出 {r.counts.leaving}人 / 終了する家族 {r.counts.endingFamilies}
          </p>
          <p class="muted small">
            確定：{new Date(r.appliedAt).toLocaleString("ja-JP")}（{r.appliedBy ?? "—"}）
            {r.finalizedAt && ` ／ 反映：${new Date(r.finalizedAt).toLocaleString("ja-JP")}`}
          </p>
          {r.status === "applied" && (
            <>
              <p class="small">反映日までは取り消せます（新しい家族がまだ登録していない場合）。</p>
              <button class="danger" disabled={busy} onClick={undo}>
                確定を取り消す
              </button>
            </>
          )}
        </div>
      )}
      {status && !r && (
        <>
          <div class="card">
            <h3 style="margin-top:0">① 進級名簿CSVを選ぶ</h3>
            <p class="small">
              {toYear - 1}年度の児童 {status.fromYearChildren}人 → {toYear}年度。CSVの1行目は <code>旧年,旧組,旧番号,新年,新組,新番号</code>（氏名は入れない）。
              新1年生と転入生は旧の3つを空にします。兄弟関係は入力しません（保護者がアプリで結びつけます）。
            </p>
            {status.fromYearChildren === 0 && <div class="notice warn">{toYear - 1}年度の児童データがありません。最初の年度は「取込」から登録してください。</div>}
            {status.toYearChildren > 0 && <div class="notice warn">{toYear}年度の児童データがすでにあります。</div>}
            <input
              type="file"
              accept=".csv"
              onChange={async (e) => {
                const f = (e.target as HTMLInputElement).files?.[0];
                setPreview(null);
                setCsv(f ? await f.text() : "");
                setFileName(f?.name ?? "");
              }}
            />
            <button disabled={busy || !csv} onClick={check} style="margin-left:8px">
              確認する
            </button>
            {fileName && <span class="muted small"> {fileName}</span>}
          </div>

          {preview && (
            <div class="card" data-testid="renewal-preview">
              <h3 style="margin-top:0">② 差分の確認（まだ反映していません）</h3>
              <p class="big">
                継続 {preview.counts.continuing}人 / 新規 {preview.counts.newcomers}人 / 卒業・転出 {preview.counts.leaving}人 / 終了する家族{" "}
                {preview.counts.endingFamilies}
              </p>
              <p class="muted small">
                続く家族 {preview.counts.continuingFamilies}・新しい家族 {preview.counts.newFamilies}（新しい児童は1人1家族。兄弟姉妹は保護者が結びつけます）
              </p>
              {preview.errors.length > 0 && (
                <div class="notice ng">
                  誤りがあるため確定できません。CSVを直して選び直してください。{"\n"}
                  {preview.errors.join("\n")}
                  {preview.moreErrors > 0 && `\nほか ${preview.moreErrors}件`}
                </div>
              )}
              {preview.warnings.length > 0 && <div class="notice warn">{preview.warnings.join("\n")}</div>}
              {preview.leaving.length > 0 && (
                <details>
                  <summary>卒業・転出の一覧（{preview.leaving.length}人）</summary>
                  <p class="small">{preview.leaving.join("、")}</p>
                </details>
              )}
            </div>
          )}

          {preview && preview.errors.length === 0 && proc && (
            <div class="card">
              <h3 style="margin-top:0">③ 確定する</h3>
              <p class="small">
                確定すると、{toYear}年度の番号が登録されます。{toYear}年4月1日に新しい番号に切り替わり、在校している子がいなくなった家族の枠と、前年度の未使用の登録コードが無効になります。
              </p>
              <h4>年度初めの手続きの期間</h4>
              <ProcedureFields value={proc} onChange={setProc} />
              <p class="muted small">この期間、保護者のアプリに手続きの案内が出ます（「年度初めの手続き」タブで後から変更できます）。</p>
              <button disabled={busy} onClick={apply}>
                確定する
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- 年度初めの手続き

type ClassRow = { grade: number; class: string; families: number; done: number; later: number; pending: number; unregistered: number };
type ProcedureStats = {
  year: number;
  settings: ProcedureSettings;
  saved: boolean;
  classes: ClassRow[];
  families: number;
  doneFamilies: number;
  push: { enabled: boolean; families: number; runs: { kind: string; run_date: string; devices: number }[] };
};
type Unfinished = { year: number; grade: number; class: string; list: { child: string; siblings: string[]; state: "unregistered" | "pending" | "later" }[] };

const STATE_TEXT = { unregistered: "未登録", pending: "登録済み・手続き未完了", later: "入学式の後に追加予定" } as const;
const RUN_TEXT = (kind: string) =>
  kind === "procedure-start"
    ? "手続きの開始"
    : kind === "procedure-later"
      ? "入学式の後の追加"
      : kind.startsWith("procedure-reminder-")
        ? `締切${kind.slice("procedure-reminder-".length)}日前`
        : kind;
const pct = (a: number, b: number) => (b === 0 ? "—" : `${Math.round((a / b) * 100)}%`);

function PrintSheet({ children }: { children: preact.ComponentChildren }) {
  useEffect(() => {
    const t = setTimeout(() => window.print(), 50);
    return () => clearTimeout(t);
  }, []);
  return <div class="print-sheet">{children}</div>;
}

export function ProcedureTab() {
  const [year, setYear] = useState(schoolYearOf(jstNow().date));
  const [stats, setStats] = useState<ProcedureStats | null>(null);
  const [form, setForm] = useState<ProcedureSettings | null>(null);
  const [printing, setPrinting] = useState<{ kind: "class"; data: Unfinished } | { kind: "notice" } | null>(null);
  const [saved, setSaved] = useState("");
  const [reminderText, setReminderText] = useState("");
  const { error, busy, run } = useAsync();

  const load = () =>
    run(async () => {
      const s = await api<ProcedureStats>(`/api/admin/procedures/${year}`);
      setStats(s);
      setForm(s.settings);
      setReminderText(s.settings.reminderDays.join(","));
    });
  useEffect(() => {
    load();
  }, [year]);
  useEffect(() => {
    const after = () => setPrinting(null);
    window.addEventListener("afterprint", after);
    return () => window.removeEventListener("afterprint", after);
  }, []);

  async function save() {
    if (!form) return;
    const r = await run(() => api(`/api/admin/procedures/${year}`, { method: "PUT", body: { ...form, reminderDays: reminderText } }));
    if (r) {
      setSaved("保存しました");
      load();
    }
  }

  async function printClass(c: ClassRow) {
    const data = await run(() => api<Unfinished>(`/api/admin/procedures/${year}/unfinished?grade=${c.grade}&class=${encodeURIComponent(c.class)}`));
    if (data) setPrinting({ kind: "class", data });
  }

  return (
    <>
      <div class="row">
        <h2 class="grow">年度初めの手続き</h2>
        <label>
          年度 <input type="number" value={year} onInput={(e) => setYear(Number((e.target as HTMLInputElement).value))} style="width:90px" />
        </label>
      </div>
      {error && <div class="notice ng">{error}</div>}
      {stats && form && (
        <>
          <div class="card">
            <h3 style="margin-top:0">期間</h3>
            {!stats.saved && <div class="notice warn">まだ期間が設定されていません（下は初期値です）。保存すると、保護者のアプリに案内が出ます。</div>}
            <ProcedureFields value={form} onChange={(v) => (setForm(v), setSaved(""))} />
            <div class="row">
              <label class="field">
                <span>通知の時刻</span>
                <select value={form.notifyHour} onChange={(e) => (setForm({ ...form, notifyHour: Number((e.target as HTMLSelectElement).value) }), setSaved(""))}>
                  {Array.from({ length: 16 }, (_, i) => i + 6).map((h) => (
                    <option key={h} value={h}>
                      {h}時ごろ
                    </option>
                  ))}
                </select>
              </label>
              <label class="field">
                <span>締切の何日前に知らせるか（カンマ区切り）</span>
                <input
                  name="reminderDays"
                  value={reminderText}
                  onInput={(e) => (setReminderText((e.target as HTMLInputElement).value), setSaved(""))}
                  style="width:120px"
                />
              </label>
            </div>
            <p class="muted small">
              通知は、手続きの開始日（始業式・入学式の日）、入学式の日（「入学式の後に追加する」を選んだ家族）、締切の前に、まだ終わっていない家族へ送ります。
              配布した日の下校後に届くよう、15時ごろを初期値にしています。
              {stats.push.enabled
                ? `通知を受け取れる家族：${stats.push.families} / ${stats.families}`
                : "この学校では通知の鍵（VAPID）が設定されていないため、通知は送られません（README の「本番環境に公開する」を参照）。"}
            </p>
            {stats.push.runs.length > 0 && (
              <details>
                <summary class="small">送った通知</summary>
                <ul class="small">
                  {stats.push.runs.map((r) => (
                    <li key={r.kind + r.run_date}>
                      {r.run_date}　{RUN_TEXT(r.kind)}　{r.devices}台
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div class="row">
              <button disabled={busy} onClick={save}>
                保存
              </button>
              {saved && <span class="small">{saved}</span>}
              <span class="grow" />
              <button class="secondary" onClick={() => setPrinting({ kind: "notice" })}>
                保護者へのお知らせを印刷
              </button>
            </div>
          </div>

          <div class="card" data-testid="procedure-stats">
            <h3 style="margin-top:0">
              完了状況：{stats.doneFamilies} / {stats.families}家族（{pct(stats.doneFamilies, stats.families)}）
            </h3>
            <p class="muted small">兄弟姉妹がいる家族は、それぞれの子の学級で数えます。未完了の一覧を印刷して担任に渡してください。</p>
            <table>
              <thead>
                <tr>
                  <th>学級</th>
                  <th>完了</th>
                  <th>完了率</th>
                  <th>未登録</th>
                  <th>手続き未完了</th>
                  <th>入学式の後に追加予定</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {stats.classes.map((c) => (
                  <tr key={`${c.grade}|${c.class}`}>
                    <td>{classLabel(c.grade, c.class)}</td>
                    <td>
                      {c.done}/{c.families}家族
                    </td>
                    <td>{pct(c.done, c.families)}</td>
                    <td>{c.unregistered}</td>
                    <td>{c.pending}</td>
                    <td>{c.later}</td>
                    <td>
                      <button class="secondary" disabled={c.done === c.families} onClick={() => printClass(c)}>
                        未完了の一覧を印刷
                      </button>
                    </td>
                  </tr>
                ))}
                {stats.classes.length === 0 && (
                  <tr>
                    <td colSpan={7} class="muted">
                      この年度の児童データがありません
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {printing?.kind === "class" && (
        <PrintSheet>
          <h2>
            {printing.data.year}年度 年度初めの手続き　{classLabel(printing.data.grade, printing.data.class)}　未完了の家族
          </h2>
          <p>締切：{stats && formatJpDate(stats.settings.deadline)}　印刷：{new Date().toLocaleDateString("ja-JP")}</p>
          <table>
            <thead>
              <tr>
                <th>児童</th>
                <th>兄弟姉妹</th>
                <th>状態</th>
                <th>声かけ</th>
              </tr>
            </thead>
            <tbody>
              {printing.data.list.map((r) => (
                <tr key={r.child}>
                  <td>{r.child}</td>
                  <td>{r.siblings.join("、")}</td>
                  <td>{STATE_TEXT[r.state]}</td>
                  <td style="width:5em" />
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            未登録：登録カードのQRをスマホで読み取ってもらう。カードをなくした場合は学校で再発行する。{"\n"}
            手続き未完了：アプリを開き、上に出る「年度初めの手続き」を最後まで進めてもらう。
          </p>
        </PrintSheet>
      )}
      {printing?.kind === "notice" && form && (
        <PrintSheet>
          <h1>来校パス　年度初めの手続きのお願い</h1>
          <p>
            学校行事で来校するときに使う「来校パス」の、年度初めの手続きをお願いします。
            <strong>{formatJpDate(form.deadline)}までに</strong>済ませてください。
          </p>
          <h3>すでにスマホに来校パスがある家庭</h3>
          <ol>
            <li>来校パスを開くと、上に「年度初めの手続き」が出ます。「手続きをする」を押してください。</li>
            <li>今年度の番号（年・組・番号）を確認します。違っている場合は学校に連絡してください。</li>
            <li>新しく入学・転入した兄弟姉妹がいる場合は、その子の登録カードのQRを読み取ります。</li>
            <li>家族の登録（祖父母など）を確認し、「確認しました」を押して終わりです。</li>
          </ol>
          <h3>新1年生・転入生の家庭（登録カードを受け取った家庭）</h3>
          <ol>
            <li>上の子がいる家庭は、上の子の来校パスの「家族」→「兄弟姉妹を追加する」で、このカードのQRを読み取ってください。兄弟姉妹が同じ家族にまとまります。</li>
            <li>上の子がいない家庭は、登録カードのQRをスマホのカメラで読み取り、「このスマホを登録する」を押します（1人1枚）。</li>
            <li>そのあと、上の「すでにスマホに来校パスがある家庭」の手順を行ってください。</li>
          </ol>
          <p>
            来校パスのアドレス：<strong>{location.origin}/</strong>
          </p>
          <p>
            このアプリには、名前や写真などの個人情報は保存されません。登録カードは、なくさないよう保管してください。手続きの開始日：2〜6年{" "}
            {formatJpDate(form.startDates["2"])}、1年 {formatJpDate(form.startDates["1"])}。
          </p>
        </PrintSheet>
      )}
    </>
  );
}
