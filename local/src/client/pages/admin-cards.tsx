import { useEffect, useState } from "preact/hooks";
import { GRADES, MAX_NUMBER, MAX_GUARDIANS_PER_CHILD } from "../../school";
import { cardUrl, issueCard } from "../../shared/crypto";
import { cardLastDay } from "../../shared/judge";
import { CLASSES, EXTRA_GUARDIAN_SLOTS, GUARDIAN_SLOTS, classLabel, classSeats, isSeat, seatLabel, type Seat } from "../../shared/roster";
import { formatYmd, jstNow, schoolYearOf } from "../../shared/time";
import { randomId } from "../../shared/b64";
import { addRevocations, classCount, loadSettings, saveSettings, type AdminRevocation, type Settings } from "../lib/admin-store";
import { cardAppUrl, isAppUrl, isLocalFile } from "../lib/env";
import { qrSvg } from "../lib/qr";

// 登録カードの発行と印刷（すべてこのパソコンのブラウザの中で行い、どこにも送らない）

type ChildCards = { seat: Seat; year: number; slips: { slot: number; url: string }[] };

const SLIPS_PER_SHEET = 6;

function NotesList() {
  return (
    <ol class="reg-notes">
      <li>スマホのカメラでQRを読み取り、開いた画面で「登録しました」と出れば完了です。</li>
      <li>行事の日は来校パスを開き、受付でQRを見せてください。</li>
      <li>スマホを替えたときや登録が消えたときは、もう一度このQRを読み取ってください。</li>
      <li class="reg-sib">
        きょうだいがいるときは、<b>どの子のカードも同じ保護者番号</b>を使ってください（1番のカードを使う人は、きょうだいのカードも1番）。
      </li>
    </ol>
  );
}

export function CardSheets({ children, schoolName, appUrl, onClose }: { children: ChildCards[]; schoolName: string; appUrl: string; onClose: () => void }) {
  const base = appUrl;
  return (
    <div class="card-print">
      <div class="print-toolbar no-print">
        <div class="notice info">
          {children.length}人分（{children.length}ページ）のカードです。印刷したら、この画面を閉じてください（カードの中身はこのパソコンにも残しません）。
        </div>
        <div class="row">
          <button onClick={() => window.print()}>印刷する</button>
          <button class="secondary" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
      {children.flatMap((child) =>
        // A4 1枚に6枚まで。追加のカード（保護者7〜12）もあると2枚目になる
        Array.from({ length: Math.ceil(child.slips.length / SLIPS_PER_SHEET) }, (_, i) => ({ ...child, slips: child.slips.slice(i * SLIPS_PER_SHEET, (i + 1) * SLIPS_PER_SHEET), page: i })),
      ).map((c) => (
        <section class="sheet" key={`${seatLabel(c.seat)}-${c.page}`} data-testid="card-sheet">
          <div class="sheet-head">
            <strong>
              {c.year}年度　{seatLabel(c.seat)}　来校パス 登録カード
            </strong>
            <div class="reg-small">
              切り取って、来校する家族1人に1枚ずつ渡してください。<b>きょうだいがいるときは、同じ人が同じ保護者番号のカードを使います</b>（1番の人は、きょうだいのカードも1番）。使わないカードは家で保管するか、細かく切って捨ててください。
            </div>
          </div>
          <div class="cards">
            {c.slips.map((s) => (
              <div class="reg-card" key={s.slot} data-testid="slip" data-seat={seatLabel(c.seat)} data-slot={s.slot}>
                <div class="reg-head">
                  <span>来校パス 登録カード</span>
                  <span>{schoolName}</span>
                </div>
                <div class="reg-body">
                  <div class="reg-qr" dangerouslySetInnerHTML={{ __html: qrSvg(cardUrl(base, s.url)) }} />
                  <div>
                    <div class="reg-child">
                      {c.year}年度　{seatLabel(c.seat)}
                    </div>
                    <div class="reg-slot">保護者 {s.slot}</div>
                    <div class="reg-small">{formatYmd(cardLastDay(c.year))}まで有効</div>
                  </div>
                </div>
                <NotesList />
                <div class="reg-small" style="margin-top:1.5mm">
                  このカードは家で保管し、他の人に見せたり写真を撮らせたりしないでください。名前や写真はどこにも保存されません。
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

async function makeCards(
  key: CryptoKey,
  year: number,
  seats: Seat[],
  slots: readonly number[],
  issued: number,
  onProgress: (done: number) => void,
): Promise<ChildCards[]> {
  const out: ChildCards[] = [];
  for (const [i, seat] of seats.entries()) {
    const slips = [];
    for (const slot of slots) slips.push({ slot, url: await issueCard(key, { ...seat, year, slot, issued }) });
    out.push({ seat, year, slips });
    if (i % 10 === 9) {
      onProgress(i + 1);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  return out;
}

export function CardsTab({ schoolKey, onPrint }: { schoolKey: CryptoKey | null; onPrint: (c: ChildCards[], schoolName: string, appUrl: string) => void }) {
  const thisYear = schoolYearOf(jstNow().date);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [year, setYear] = useState(thisYear);
  const [grade, setGrade] = useState(1);
  const [cls, setCls] = useState(0);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [one, setOne] = useState({ grade: 1, class: 1, number: 1, slots: [...GUARDIAN_SLOTS], revoke: true, note: "" });
  const [msg, setMsg] = useState("");

  useEffect(() => {
    loadSettings().then(setSettings);
  }, []);
  if (!settings) return <p class="muted">読み込み中…</p>;

  const targetClasses = GRADES.filter((g) => !grade || g === grade).flatMap((g) => CLASSES.filter((c) => !cls || c === cls).map((c) => [g, c] as const));
  const seats = targetClasses.flatMap(([g, c]) => classSeats(g, c, classCount(settings, g, c)));

  async function setCount(g: number, c: number, v: number) {
    const n = Math.min(MAX_NUMBER, Math.max(0, Math.floor(v || 0)));
    const next = { ...settings!, classCounts: { ...settings!.classCounts, [`${g}-${c}`]: n } };
    setSettings(next);
    await saveSettings(next);
  }

  const appUrl = cardAppUrl(settings.appUrl);
  const canPrint = !!schoolKey && isAppUrl(appUrl);

  async function printBatch() {
    if (!canPrint) return;
    setProgress({ done: 0, total: seats.length });
    const cards = await makeCards(schoolKey, year, seats, GUARDIAN_SLOTS, Math.floor(Date.now() / 1000), (done) => setProgress({ done, total: seats.length }));
    setProgress(null);
    onPrint(cards, settings!.schoolName, appUrl);
  }

  async function printOne() {
    if (!canPrint) return;
    const seat = { grade: one.grade, class: one.class, number: one.number };
    if (!isSeat(seat) || one.slots.length === 0) return setMsg("番号と保護者を選んでください");
    const issued = Math.floor(Date.now() / 1000);
    if (one.revoke) {
      const all = one.slots.length === MAX_GUARDIANS_PER_CHILD;
      const list: AdminRevocation[] = (all ? [0] : one.slots).map((slot) => ({
        id: randomId("rv", 10),
        year,
        ...seat,
        slot,
        before: issued,
        note: one.note || "再発行",
        createdAt: new Date().toISOString(),
      }));
      await addRevocations(list);
    }
    const cards = await makeCards(schoolKey, year, [seat], [...one.slots].sort((a, b) => a - b), issued, () => {});
    setMsg(one.revoke ? "前に発行したカードを無効にしました。受付の端末には、行事設定を作り直して読み込んでください。" : "");
    onPrint(cards, settings!.schoolName, appUrl);
  }

  return (
    <>
      {!schoolKey && <div class="notice warn">カードを発行するには、「学校の鍵」で鍵を開いてください。</div>}
      {isLocalFile() && (
        <div class="card" data-testid="app-url">
          <h2 style="margin-top:0">保護者のアプリのアドレス</h2>
          <input
            name="appUrl"
            value={appUrl}
            style="width:100%;font-family:monospace"
            placeholder="https://（GitHubのユーザー名）.github.io/（リポジトリ名）/"
            onChange={async (e) => {
              let v = (e.target as HTMLInputElement).value.trim();
              if (v && !v.endsWith("/")) v += "/";
              const next = { ...settings, appUrl: v };
              setSettings(next);
              await saveSettings(next);
            }}
          />
          <p class="muted small">カードのQRに入るアドレスです。GitHub Pages で公開しているアドレス（https:// で始まり / で終わる）を入れてください。カードを印刷した後は変えないでください。</p>
          {!isAppUrl(appUrl) && <div class="notice ng">アドレスを入れるまで、カードは作れません。</div>}
        </div>
      )}
      <div class="card">
        <h2 style="margin-top:0">カードに印刷する学校名（なくてもかまいません）</h2>
        <input
          name="schoolName"
          value={settings.schoolName}
          maxLength={30}
          style="width:100%"
          placeholder="空欄なら学校名を印刷しません"
          onChange={async (e) => {
            const next = { ...settings, schoolName: (e.target as HTMLInputElement).value.trim() };
            setSettings(next);
            await saveSettings(next);
          }}
        />
        <p class="muted small">このパソコンにだけ保存し、印刷したカードにだけ出ます。アプリやインターネット上には置きません。</p>
      </div>
      <div class="card">
        <h2 style="margin-top:0">クラスごとの人数</h2>
        <p class="muted small">印刷する出席番号の最後（1番〜この番号）です。上限は{MAX_NUMBER}人です。実際の人数に直すと、余分なカードを印刷せずに済みます。</p>
        <table data-testid="class-counts">
          <thead>
            <tr>
              <th></th>
              {CLASSES.map((c) => (
                <th>{c}組</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {GRADES.map((g) => (
              <tr>
                <th>{g}年</th>
                {CLASSES.map((c) => (
                  <td>
                    <input
                      type="number"
                      min={0}
                      max={MAX_NUMBER}
                      name={`count-${g}-${c}`}
                      value={classCount(settings, g, c)}
                      style="width:5em"
                      onChange={(e) => setCount(g, c, Number((e.target as HTMLInputElement).value))}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div class="card">
        <h2 style="margin-top:0">まとめて印刷する（年度初め）</h2>
        <p class="muted small">1人1ページ（保護者用6枚）です。始業式・入学式の後に、全児童に配ります。前年度のカードは{formatYmd(cardLastDay(year - 1))}まで使えます。</p>
        <div class="row">
          <select name="year" value={year} onChange={(e) => setYear(Number((e.target as HTMLSelectElement).value))}>
            <option value={thisYear}>{thisYear}年度</option>
            <option value={thisYear + 1}>{thisYear + 1}年度</option>
          </select>
          <select name="printGrade" value={grade} onChange={(e) => setGrade(Number((e.target as HTMLSelectElement).value))}>
            <option value={0}>全学年</option>
            {GRADES.map((g) => (
              <option value={g}>{g}年</option>
            ))}
          </select>
          <select name="printClass" value={cls} onChange={(e) => setCls(Number((e.target as HTMLSelectElement).value))}>
            <option value={0}>全部の組</option>
            {CLASSES.map((c) => (
              <option value={c}>{c}組</option>
            ))}
          </select>
          <button disabled={!canPrint || !!progress || seats.length === 0} onClick={printBatch}>
            {seats.length}人分のカードを作る
          </button>
        </div>
        <p class="muted small">学年ごとに作って印刷するのがおすすめです（全学年をまとめると1分ほどかかり、印刷データも大きくなります）。</p>
        <p class="muted small">対象：{targetClasses.map(([g, c]) => `${classLabel(g, c)} ${classCount(settings, g, c)}人`).join("、")}</p>
        {progress && (
          <div class="notice info">
            作成中… {progress.done} / {progress.total}人
          </div>
        )}
      </div>

      <div class="card" data-testid="reissue">
        <h2 style="margin-top:0">1人分を発行する（転入・再発行・なくしたとき）</h2>
        <div class="row">
          <select name="oneGrade" value={one.grade} onChange={(e) => setOne({ ...one, grade: Number((e.target as HTMLSelectElement).value) })}>
            {GRADES.map((g) => (
              <option value={g}>{g}年</option>
            ))}
          </select>
          <select name="oneClass" value={one.class} onChange={(e) => setOne({ ...one, class: Number((e.target as HTMLSelectElement).value) })}>
            {CLASSES.map((c) => (
              <option value={c}>{c}組</option>
            ))}
          </select>
          <input
            type="number"
            name="oneNumber"
            min={1}
            max={MAX_NUMBER}
            value={one.number}
            style="width:5em"
            onChange={(e) => setOne({ ...one, number: Number((e.target as HTMLInputElement).value) })}
          />
          番（{year}年度）
        </div>
        {[
          { label: "いつものカード", slots: GUARDIAN_SLOTS },
          { label: "追加のカード（保護者が7人以上の家庭）", slots: EXTRA_GUARDIAN_SLOTS },
        ].map((g) => (
          <div class="row" style="margin-top:8px" key={g.label}>
            <span class="muted small" style="width:100%">{g.label}</span>
            {g.slots.map((s) => (
              <label>
                <input
                  type="checkbox"
                  name={`oneSlot${s}`}
                  checked={one.slots.includes(s)}
                  onChange={(e) => setOne({ ...one, slots: (e.target as HTMLInputElement).checked ? [...one.slots, s] : one.slots.filter((x) => x !== s) })}
                />
                保護者{s}
              </label>
            ))}
            <button
              class="link"
              data-testid={g.slots === GUARDIAN_SLOTS ? "pick-usual" : "pick-extra"}
              onClick={() => setOne({ ...one, slots: [...g.slots], revoke: g.slots === GUARDIAN_SLOTS ? one.revoke : false })}
            >
              これだけ選ぶ
            </button>
          </div>
        ))}
        <label style="display:block;margin-top:8px">
          <input type="checkbox" name="oneRevoke" checked={one.revoke} onChange={(e) => setOne({ ...one, revoke: (e.target as HTMLInputElement).checked })} />
          前に発行した同じカード（選んだ保護者の分）を無効にする
        </label>
        <p class="muted small">
          カードやスマホをなくしたときは、無効にして新しいカードを渡します。転入生など初めて発行するときは、チェックを外してもかまいません。
          保護者が7人以上の家庭には、「追加のカード」で保護者7〜12のカードを作って渡します（初めて作るときは、無効にするチェックは外します）。
        </p>
        <button disabled={!canPrint} onClick={printOne}>
          カードを作る
        </button>
        {msg && <div class="notice ok">{msg}</div>}
      </div>
    </>
  );
}

export type { ChildCards };
