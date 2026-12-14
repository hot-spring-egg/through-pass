import { useState } from "preact/hooks";
import { formatJpDate } from "../../shared/time";
import { errorText } from "../lib/api";
import { signedApi, type DevicePass } from "../lib/device";
import { FamilyView, SiblingPanel } from "./family";

// 年度初めの手続き（設計書 12.6）：番号の確認 → 兄弟姉妹の追加 → 家族枠の確認 → 完了

export type Procedure = {
  year: number;
  deadline: string;
  done: boolean;
  siblingLater: boolean;
  firstGradeStart: string;
  canDefer: boolean;
};

export function ProcedureBanner({ p, onOpen }: { p: Procedure; onOpen: () => void }) {
  if (p.done) return null;
  return (
    <div class="notice warn" data-testid="procedure-banner">
      <strong>年度初めの手続き（締切 {formatJpDate(p.deadline)}）</strong>
      {"\n"}
      {p.siblingLater && !p.canDefer
        ? "入学式で配られた兄弟姉妹の登録カードを読み取って、手続きを終えてください。"
        : "今年度の番号と家族の登録を確認してください。1〜2分で終わります。"}
      <div style="margin-top:8px">
        <button onClick={onOpen}>手続きをする</button>
      </div>
    </div>
  );
}

export function ProcedureView({
  pass,
  p,
  children,
  onChanged,
  onClose,
}: {
  pass: DevicePass;
  p: Procedure;
  children: string[];
  onChanged: () => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState(1);
  const [sibling, setSibling] = useState(false);
  const [added, setAdded] = useState(false);
  const [finished, setFinished] = useState<"done" | "later" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send(action: "done" | "later") {
    setBusy(true);
    setError("");
    try {
      await signedApi(pass, "/api/procedure", { action });
      setFinished(action);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const head = (n: number, title: string) => (
    <div class="muted small">
      {n} / 4　{title}
    </div>
  );

  if (finished) {
    return (
      <div class="card" data-testid="procedure-finished">
        {finished === "done" ? (
          <div class="notice ok">年度初めの手続きが終わりました。ありがとうございました。</div>
        ) : (
          <div class="notice info">
            入学式（{formatJpDate(p.firstGradeStart)}）の日に、もう一度お知らせします。{"\n"}
            新1年生の登録カードを受け取ったら、この画面から兄弟姉妹を追加してください。
          </div>
        )}
        <button class="block" onClick={onClose}>
          来校パスにもどる
        </button>
      </div>
    );
  }

  return (
    <div data-testid="procedure">
      <div class="row">
        <h2 class="grow">年度初めの手続き</h2>
        <button class="secondary" onClick={onClose}>
          あとで
        </button>
      </div>
      <p class="muted small">締切：{formatJpDate(p.deadline)}</p>

      {step === 1 && (
        <div class="card">
          {head(1, "今年度の番号の確認")}
          <p>今年度の番号：</p>
          <ul>
            {children.map((c) => (
              <li key={c}>
                <strong>{c}</strong>
              </li>
            ))}
          </ul>
          <p class="muted small">番号が違っている場合は、学校に連絡してください（アプリでは変更できません）。</p>
          <button class="block" onClick={() => setStep(2)}>
            合っています（次へ）
          </button>
        </div>
      )}

      {step === 2 && !sibling && (
        <div class="card">
          {head(2, "兄弟姉妹の追加")}
          {added && <div class="notice ok">兄弟姉妹を追加しました：{children.join("、")}</div>}
          <p>{added ? "ほかにも、新しく入学・転入した兄弟姉妹はいますか？" : "今年度、新しく入学・転入した兄弟姉妹はいますか？"}</p>
          {p.siblingLater && !p.canDefer && <div class="notice info">入学式で配られた登録カードを用意して、「はい」を押してください。</div>}
          <div class="row">
            <button class="grow" onClick={() => setSibling(true)}>
              はい
            </button>
            <button class="grow secondary" onClick={() => setStep(3)}>
              いいえ
            </button>
          </div>
          {p.canDefer && (
            <>
              <p class="small" style="margin-top:12px">
                新1年生の兄弟姉妹の登録カードは、入学式（{formatJpDate(p.firstGradeStart)}）の後に配ります。
              </p>
              <button class="block secondary" disabled={busy} onClick={() => send("later")}>
                入学式の後に追加する
              </button>
            </>
          )}
        </div>
      )}
      {step === 2 && sibling && (
        <SiblingPanel
          pass={pass}
          onDone={(ok) => {
            setSibling(false);
            if (ok) {
              setAdded(true);
              onChanged();
            }
          }}
        />
      )}

      {step === 3 && (
        <>
          <div class="card">
            {head(3, "家族枠の確認")}
            <p class="small">登録済みの家族と、空いている枠です。使わなくなった枠の解除や、祖父母などの追加ができます。</p>
          </div>
          <FamilyView pass={pass} />
          <button class="block" onClick={() => setStep(4)}>
            次へ
          </button>
        </>
      )}

      {step === 4 && (
        <div class="card">
          {head(4, "完了")}
          <p>番号・兄弟姉妹・家族の登録を確認しました。</p>
          <button class="block" disabled={busy} onClick={() => send("done")}>
            確認しました
          </button>
        </div>
      )}
      {error && <div class="notice ng">{error}</div>}
    </div>
  );
}
