import { createContext, Fragment } from "preact";
import type { ComponentChildren } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import { jstNow, schoolYearOf } from "../../shared/time";
import { api } from "../lib/api";
import { codeHash, newCode } from "../lib/cards";
import { critical } from "../lib/passkey";
import { qrSvg } from "../lib/qr";
import { useAsync } from "../lib/use-async";

// 管理画面：登録カードの発行（設計書 12.3 ④）
// 登録コードはこのブラウザの中だけで作り、サーバーにはハッシュだけを送る。印刷画面を閉じるとコードは二度と表示できない。

type Target = { familyId: string; deliverTo: string; grade: number; class: string; number: number; siblings: string[]; slots: { slotId: string; slotNo: number }[] };
type Issued = Target & { codes: { slotNo: number; code: string }[] };

/** 印刷画面を、管理画面全体に代えて表示する */
export const PrintContext = createContext<(doc: ComponentChildren | null) => void>(() => {});

const classLabel = (g: number, k: string) => `${g}年${/^\d+$/.test(k) ? `${k}組` : k}`;
const slash = (d: string) => d.replace(/-/g, "/");

const NOTES = [
  "スマホのカメラでQRを読み取り、Safari または Chrome で開いてください（LINEなどのアプリ内では開かないでください）",
  "登録が終わったら「ホーム画面に追加」をしてください",
  "このカード1枚につき、スマホ1台だけ登録できます",
  "機種変更の前に、古いスマホのアプリで引き継ぎをしてください",
  "兄弟姉妹がいる場合、下の子のカードは登録せずに、上の子のカードで登録したアプリの「兄弟姉妹を追加」で読み取ってください",
  "このカードは他人に渡さず、使い終わったら破棄してください",
];

function Card({ f, c, school, year, expires }: { f: Issued; c: { slotNo: number; code: string }; school: string; year: number; expires: string }) {
  const url = `${location.origin}/join#${c.code}`;
  return (
    <div class="reg-card">
      <div class="reg-head">
        <span>{school} 来校パス 登録カード</span>
        <span class="small">{year}年度</span>
      </div>
      <div class="reg-body">
        <div class="reg-qr" dangerouslySetInnerHTML={{ __html: qrSvg(url) }} />
        <div>
          <div class="reg-child">{f.deliverTo}</div>
          <div class="reg-slot">家族 {c.slotNo}</div>
          {f.siblings.length > 0 && <div class="reg-small">兄弟姉妹：{f.siblings.join("、")}</div>}
          <div class="reg-small" style="margin-top:6px">登録コード</div>
          <div class="reg-code" data-testid="reg-code">
            {c.code}
          </div>
          <div class="reg-small">有効期限：{slash(expires)}</div>
        </div>
      </div>
      <ul class="reg-notes">
        {NOTES.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </div>
  );
}

/** 印刷するもの：学級ごとの配布チェック表と、1家族1ページ（6枚）のカード */
function CardSheets({ issued, school, year, expires, onClose }: { issued: Issued[]; school: string; year: number; expires: string; onClose: () => void }) {
  const classes: { grade: number; class: string; families: Issued[] }[] = [];
  for (const f of issued) {
    const last = classes[classes.length - 1];
    if (last && last.grade === f.grade && last.class === f.class) last.families.push(f);
    else classes.push({ grade: f.grade, class: f.class, families: [f] });
  }
  const total = issued.reduce((n, f) => n + f.codes.length, 0);
  return (
    <div class="card-print" data-testid="card-print">
      <div class="no-print print-toolbar">
        <div class="notice warn">
          {issued.length}家族・{total}枚の登録カードを発行しました（有効期限 {slash(expires)}）。{"\n"}
          登録コードはこの画面にしかありません。<strong>閉じる前に印刷してください</strong>（印刷画面で「PDFに保存」もできます。PDFは安全な場所に保管し、配り終えたら削除してください）。
        </div>
        <div class="row">
          <button onClick={() => window.print()}>印刷する</button>
          <button
            class="secondary"
            onClick={() => {
              if (confirm("印刷は終わりましたか？閉じると、登録コードは二度と表示できません（必要なら再発行してください）。")) onClose();
            }}
          >
            閉じる
          </button>
        </div>
      </div>
      {classes.map((k) => (
        <Fragment key={`k${k.grade}|${k.class}`}>
          <section class="sheet checklist" key={`c${k.grade}${k.class}`}>
            <h2>
              {year}年度 来校パス 登録カード 配布チェック表　{classLabel(k.grade, k.class)}
            </h2>
            <p>このクラスで配る家族：{k.families.length}家族（1家族1ページ・6枚）。兄弟姉妹がいる家族には、在校している最上級の子に配ります。</p>
            <table>
              <thead>
                <tr>
                  <th>番号</th>
                  <th>兄弟姉妹</th>
                  <th>枚数</th>
                  <th>配布</th>
                </tr>
              </thead>
              <tbody>
                {k.families.map((f) => (
                  <tr key={f.familyId}>
                    <td>{f.number}番</td>
                    <td>{f.siblings.join("、")}</td>
                    <td>{f.codes.length}</td>
                    <td style="width:4em">□</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          {k.families.map((f) => (
            <section class="sheet cards" key={f.familyId}>
              {f.codes.map((c) => (
                <Card key={c.slotNo} f={f} c={c} school={school} year={year} expires={expires} />
              ))}
            </section>
          ))}
        </Fragment>
      ))}
    </div>
  );
}

/** 対象の枠ごとにコードを作り、ハッシュだけを送って発行し、印刷画面を開く */
export function useIssuer(school: string) {
  const openPrint = useContext(PrintContext);
  const { error, busy, run, setError } = useAsync();
  async function issue(year: number, expires: string, list: Target[], opts: { reset?: boolean; label: string }) {
    const issued: Issued[] = list.map((t) => ({ ...t, codes: t.slots.map((s) => ({ slotNo: s.slotNo, code: newCode() })) }));
    const codes: { slotId: string; codeHash: string }[] = [];
    for (const f of issued) {
      for (const [i, s] of f.slots.entries()) codes.push({ slotId: s.slotId, codeHash: await codeHash(f.codes[i].code) });
    }
    const r = await run(() => critical(() => api(`/api/admin/cards/issue`, { body: { expires, codes, reset: opts.reset === true, label: opts.label } })));
    if (r) openPrint(<CardSheets issued={issued} school={school} year={year} expires={expires} onClose={() => openPrint(null)} />);
    return !!r;
  }
  return { issue, error, busy, run, setError };
}

type Candidates = { year: number; classes: { grade: number; class: string; families: number; cards: number }[]; defaultExpiry: string };

export function CardsTab({ school }: { school: string }) {
  const [year, setYear] = useState(schoolYearOf(jstNow().date));
  const [cand, setCand] = useState<Candidates | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [expires, setExpires] = useState("");
  const { issue, error, busy, run } = useIssuer(school);

  const load = () =>
    run(async () => {
      const r = await api<Candidates>(`/api/admin/cards/candidates?year=${year}`);
      setCand(r);
      setSel(new Set(r.classes.map((k) => `${k.grade}|${k.class}`)));
      setExpires(r.defaultExpiry);
    });
  useEffect(() => {
    load();
  }, [year]);

  async function go() {
    if (!cand) return;
    const t = await run(() => api<{ targets: Target[] }>("/api/admin/cards/targets", { body: { year, classes: [...sel] } }));
    if (!t || t.targets.length === 0) return;
    const n = t.targets.reduce((a, f) => a + f.slots.length, 0);
    if (!confirm(`${t.targets.length}家族・${n}枚の登録カードを発行しますか？`)) return;
    const label = cand.classes.filter((k) => sel.has(`${k.grade}|${k.class}`)).map((k) => classLabel(k.grade, k.class)).join("、");
    if (await issue(year, expires, t.targets, { label })) load();
  }

  const toggle = (k: string) => {
    const s = new Set(sel);
    if (s.has(k)) s.delete(k);
    else s.add(k);
    setSel(s);
  };
  const chosen = cand?.classes.filter((k) => sel.has(`${k.grade}|${k.class}`)) ?? [];
  return (
    <>
      <div class="row">
        <h2 class="grow">登録カードの発行</h2>
        <label>
          年度 <input type="number" value={year} onInput={(e) => setYear(Number((e.target as HTMLInputElement).value))} style="width:90px" />
        </label>
      </div>
      <div class="card">
        <p class="small">
          カードが必要な家族（新1年生・転入生など、登録済みのスマホも使える登録コードもない家族）に、1家族6枚のカードを発行します。
          登録コードはこのブラウザの中で作り、学校のサーバーには保存しません（照合用のハッシュだけを送ります）。
          登録済みのスマホがある家族は、アプリの「家族を追加」で家族を増やせます。カードをなくした家族は「家族枠」から再発行します。
        </p>
        {cand && cand.classes.length === 0 && <div class="notice info">カードが必要な家族はありません。</div>}
        {cand && cand.classes.length > 0 && (
          <table data-testid="card-candidates">
            <thead>
              <tr>
                <th />
                <th>学級</th>
                <th>家族</th>
                <th>枚数</th>
              </tr>
            </thead>
            <tbody>
              {cand.classes.map((k) => {
                const key = `${k.grade}|${k.class}`;
                return (
                  <tr key={key}>
                    <td>
                      <input type="checkbox" checked={sel.has(key)} onChange={() => toggle(key)} />
                    </td>
                    <td>{classLabel(k.grade, k.class)}</td>
                    <td>{k.families}</td>
                    <td>{k.cards}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {cand && cand.classes.length > 0 && (
          <div class="row" style="margin-top:12px">
            <label class="field">
              <span>有効期限</span>
              <input type="date" name="expires" value={expires} onInput={(e) => setExpires((e.target as HTMLInputElement).value)} />
            </label>
            <button disabled={busy || chosen.length === 0 || !expires} onClick={go}>
              発行して印刷する（{chosen.reduce((n, k) => n + k.families, 0)}家族・{chosen.reduce((n, k) => n + k.cards, 0)}枚）
            </button>
          </div>
        )}
        <p class="muted small">発行の前に、もう一度本人確認（指紋・顔認証）を行います。新しく発行すると、同じ枠の前のコードは使えなくなります。</p>
        {error && <div class="notice ng">{error}</div>}
      </div>
    </>
  );
}
