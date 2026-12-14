import { useContext, useEffect, useState } from "preact/hooks";
import { randomB64url, sha256Hex } from "../../shared/b64";
import { formatJpDate } from "../../shared/time";
import { formatPaperToken } from "../../shared/token";
import { api } from "../lib/api";
import { critical } from "../lib/passkey";
import { qrSvg } from "../lib/qr";
import { useAsync } from "../lib/use-async";
import { PrintContext } from "./admin-cards";

// 例外運用（設計書 9章）：紙のQRの発行と、手動での入場・退場の記録

type SlotInfo = {
  slotId: string;
  slotNo: number;
  status: "unregistered" | "active" | "disabled";
  insideSince: string | null;
  entries: number;
  paper: { createdAt: string; usedAt: string | null } | null;
};
type FamilyInfo = { children: string[]; needsCheck: boolean; targeted: boolean; canRecord: boolean; slots: SlotInfo[] };
type Paper = { label: string; slotNo: number; createdAt: string; usedAt: string | null };
type Printed = { token: string; label: string; slotNo: number; eventName: string; date: string };

const SLOT_STATUS: Record<SlotInfo["status"], string> = { unregistered: "未登録", active: "登録済み", disabled: "無効" };
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

/** 紙のQRの印刷（A4 1枚）。QRの中の秘密の値はこの画面にしかない */
function PaperSheet({ p, school, onClose }: { p: Printed; school: string; onClose: () => void }) {
  return (
    <div class="card-print" data-testid="paper-print">
      <div class="no-print print-toolbar">
        <div class="notice warn">紙のQRはこの画面にしかありません。閉じる前に印刷してください（なくした場合は、もう一度発行すると前の紙は使えなくなります）。</div>
        <div class="row">
          <button onClick={() => window.print()}>印刷する</button>
          <button class="secondary" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
      <section class="sheet paper-pass">
        <div class="reg-head">
          <span>来校パス　紙のQR</span>
          <span>{school}</span>
        </div>
        <h1>{p.eventName}</h1>
        <p class="paper-date">{formatJpDate(p.date)}</p>
        <div class="paper-qr" dangerouslySetInnerHTML={{ __html: qrSvg(p.token) }} />
        <p class="paper-child">
          {p.label}　<strong>家族{p.slotNo}</strong>
        </p>
        <ul class="paper-notes">
          <li>受付で、この紙を係の人に見せてください。</li>
          <li>この行事の日だけ使えます。入場に使えるのは1回だけです（退場の確認があるときは、帰るときにも見せてください）。</li>
          <li>なくしたときや、使えなかったときは、学校に連絡してください。</li>
        </ul>
      </section>
    </div>
  );
}

export function ExceptionsPanel({ id, name, school, onClose }: { id: string; name: string; school: string; onClose: () => void }) {
  const setPrintDoc = useContext(PrintContext);
  const [grade, setGrade] = useState("");
  const [klass, setKlass] = useState("");
  const [number, setNumber] = useState("");
  const [family, setFamily] = useState<FamilyInfo | null>(null);
  const [papers, setPapers] = useState<Paper[]>([]);
  const [done, setDone] = useState("");
  const { error, busy, run } = useAsync();

  const loadPapers = () =>
    api<{ papers: Paper[] }>(`/api/admin/events/${id}/papers`)
      .then((r) => setPapers(r.papers))
      .catch(() => {});
  useEffect(() => {
    loadPapers();
  }, [id]);

  const search = () =>
    run(async () => {
      setDone("");
      setFamily(null);
      const q = new URLSearchParams({ grade, class: klass, number });
      setFamily(await api<FamilyInfo>(`/api/admin/events/${id}/family?${q}`));
    });

  const manual = (s: SlotInfo, mode: "entry" | "exit") =>
    run(async () => {
      const what = mode === "entry" ? "入場" : "退場";
      if (!confirm(`家族${s.slotNo} の${what}を記録しますか？（紙の名簿などで確認してから記録してください）`)) return;
      await api(`/api/admin/events/${id}/manual`, { body: { slotId: s.slotId, mode } });
      setDone(`家族${s.slotNo} の${what}を記録しました`);
      const q = new URLSearchParams({ grade, class: klass, number });
      setFamily(await api<FamilyInfo>(`/api/admin/events/${id}/family?${q}`));
    });

  const issuePaper = (s: SlotInfo) =>
    run(async () => {
      if (s.paper && !s.paper.usedAt && !confirm(`家族${s.slotNo} にはすでに紙のQRがあります。発行し直すと、前の紙は使えなくなります。発行しますか？`)) return;
      // 秘密の値はこのブラウザで作り、サーバーにはハッシュだけを送る
      const secret = randomB64url(24);
      const secretHash = await sha256Hex(secret);
      const r = await critical(() =>
        api<{ paperId: string; label: string; slotNo: number; eventName: string; date: string }>(`/api/admin/events/${id}/paper`, {
          body: { slotId: s.slotId, secretHash },
        }),
      );
      const token = formatPaperToken({ paperId: r.paperId, secret });
      loadPapers();
      search();
      setPrintDoc(<PaperSheet p={{ token, label: r.label, slotNo: r.slotNo, eventName: r.eventName, date: r.date }} school={school} onClose={() => setPrintDoc(null)} />);
    });

  return (
    <div class="card" data-testid="exceptions">
      <div class="row">
        <h3 class="grow" style="margin:0">{name}：紙のQR・手動の記録</h3>
        <button class="secondary" onClick={onClose}>
          閉じる
        </button>
      </div>
      <p class="muted small">
        スマホを使えない家庭には「紙のQR」を発行します（この行事だけ・入場は1回だけ）。当日スマホを使えなくなった人は、紙の名簿などで確認してから手動で記録します（職員の判断として記録されます）。
      </p>
      <div class="row">
        <input name="grade" placeholder="年" inputMode="numeric" style="width:4em" value={grade} onInput={(e) => setGrade((e.target as HTMLInputElement).value)} />
        <input name="class" placeholder="組" style="width:4em" value={klass} onInput={(e) => setKlass((e.target as HTMLInputElement).value)} />
        <input name="number" placeholder="番号" inputMode="numeric" style="width:5em" value={number} onInput={(e) => setNumber((e.target as HTMLInputElement).value)} />
        <button disabled={busy || !grade || !klass || !number} onClick={search}>
          家族を探す
        </button>
      </div>
      {error && <div class="notice ng">{error}</div>}
      {done && <div class="notice ok">{done}</div>}
      {family && (
        <div data-testid="family-found">
          <p>
            <strong>{family.children.join("・")}</strong>
          </p>
          {family.needsCheck && <div class="notice warn">この家族は「要確認」です。職員室で確認してから記録してください。</div>}
          {!family.targeted && <div class="notice warn">この家族の児童は、この行事の対象ではありません。</div>}
          {!family.canRecord && <div class="muted small">手動の記録は、行事の当日（公開中）だけできます。</div>}
          <table>
            <thead>
              <tr>
                <th>家族枠</th>
                <th>スマホ</th>
                <th>校内</th>
                <th>紙のQR</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {family.slots.map((s) => (
                <tr key={s.slotId}>
                  <td>家族{s.slotNo}</td>
                  <td>{SLOT_STATUS[s.status]}</td>
                  <td>{s.insideSince ? `入場 ${hhmm(s.insideSince)}` : s.entries > 0 ? "退場済み" : "—"}</td>
                  <td class="small">{s.paper ? (s.paper.usedAt ? `使用済み（${hhmm(s.paper.usedAt)}）` : "発行済み") : "—"}</td>
                  <td class="row">
                    {family.canRecord && s.status !== "disabled" && (
                      <button class="secondary small" disabled={busy} onClick={() => manual(s, s.insideSince ? "exit" : "entry")}>
                        {s.insideSince ? "退場を記録" : "入場を記録"}
                      </button>
                    )}
                    {s.status !== "disabled" && (
                      <button class="secondary small" disabled={busy} onClick={() => issuePaper(s)}>
                        紙のQRを発行
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {papers.length > 0 && (
        <details style="margin-top:8px">
          <summary>発行した紙のQR（{papers.length}枚）</summary>
          <table>
            <tbody>
              {papers.map((p, i) => (
                <tr key={i}>
                  <td>{p.label}</td>
                  <td>家族{p.slotNo}</td>
                  <td class="small">{p.usedAt ? `使用済み（${hhmm(p.usedAt)}）` : "未使用"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}
