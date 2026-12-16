import { useCallback, useEffect, useState } from "preact/hooks";
import { errorText } from "../lib/api";
import { removePass, signedApi, type DevicePass } from "../lib/device";
import { qrSvg } from "../lib/qr";
import { useScanner } from "../lib/scanner";

// 保護者アプリの「家族」：家族枠の確認・解除、家族の追加、兄弟姉妹の追加、機種変更

type Family = {
  slotNo: number;
  children: string[];
  slots: { slotNo: number; status: "active" | "unregistered" | "disabled"; registeredAt: string | null; isMe: boolean }[];
  transferAvailableAt: string | null;
};
type Panel = null | "invite" | "sibling" | "transfer";

const STATUS: Record<string, string> = { active: "登録済み", unregistered: "空き", disabled: "使用不可" };

function useCountdown(until: string | null): number {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!until) return;
    const tick = () => setLeft(Math.max(0, Math.round((Date.parse(until) - Date.now()) / 1000)));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [until]);
  return left;
}

function QrBox({ url, expiresAt, note }: { url: string; expiresAt: string; note: string }) {
  const left = useCountdown(expiresAt);
  if (left <= 0) return <div class="notice warn">時間切れです。もう一度ボタンを押してください。</div>;
  return (
    <div class="center">
      <div class="qr" style="max-width:260px" data-testid="family-qr" data-url={url} dangerouslySetInnerHTML={{ __html: qrSvg(url) }} />
      <p class="small">{note}</p>
      <p class="muted small">
        あと {Math.floor(left / 60)}分{String(left % 60).padStart(2, "0")}秒有効
      </p>
    </div>
  );
}

function InvitePanel({ pass, onDone }: { pass: DevicePass; onDone: () => void }) {
  const [inv, setInv] = useState<{ url: string; slotNo: number; expiresAt: string } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    signedApi<{ url: string; slotNo: number; expiresAt: string }>(pass, "/api/family/invite", {})
      .then(setInv)
      .catch((e) => setError(errorText(e)));
  }, []);
  return (
    <div class="card">
      <h3 style="margin-top:0">家族を追加する</h3>
      {error && <div class="notice ng">{error}</div>}
      {inv && (
        <>
          <p>追加するご家族（祖父母など）のスマホのカメラで、このQRを読み取ってもらってください。「家族 {inv.slotNo}」として登録されます。</p>
          <QrBox url={inv.url} expiresAt={inv.expiresAt} note="1回だけ使えます" />
        </>
      )}
      <button class="secondary block" onClick={onDone}>
        閉じる
      </button>
    </div>
  );
}

export function SiblingPanel({ pass, onDone }: { pass: DevicePass; onDone: (added: boolean) => void }) {
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<{ mine: string[]; theirs: string[]; movingDevices: number } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string[] | null>(null);

  const check = useCallback(
    async (raw: string) => {
      if (busy || preview) return;
      setBusy(true);
      setError("");
      try {
        setPreview(await signedApi(pass, "/api/family/link/preview", { code: raw }));
        setCode(raw);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    [busy, preview],
  );
  const { videoRef, camError } = useScanner((t) => t.includes("/join#") && check(t), busy || !!preview || !!done, !preview && !done);

  async function link() {
    setBusy(true);
    setError("");
    try {
      const r = await signedApi<{ children: string[] }>(pass, "/api/family/link", { code });
      setDone(r.children);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="card">
      <h3 style="margin-top:0">兄弟姉妹を追加する</h3>
      {done ? (
        <>
          <div class="notice ok">同じ家族にしました：{done.join("、")}</div>
          <p class="small">下のお子さんの残りの登録カードは使えなくなりました。破棄してください。</p>
          <button class="block" onClick={() => onDone(true)}>
            閉じる
          </button>
        </>
      ) : preview ? (
        <>
          <p>
            <strong>{preview.mine.join("、")}</strong> と <strong>{preview.theirs.join("、")}</strong> を同じ家族にします。
          </p>
          <ul class="small">
            <li>下のお子さんの登録カードのうち、まだ使っていないものはすべて使えなくなります。</li>
            {preview.movingDevices > 0 && <li>下のお子さんのカードで登録済みのスマホ（{preview.movingDevices}台）は、この家族の枠に移ります。</li>}
            <li>同じ家族の登録済みのスマホで、どちらのお子さんの行事にも入校できるようになります。</li>
            <li>あとから分けることは、保護者の方はできません（学校に連絡してください）。</li>
          </ul>
          {error && <div class="notice ng">{error}</div>}
          <div class="row">
            <button disabled={busy} onClick={link}>
              同じ家族にする
            </button>
            <button class="secondary" onClick={() => onDone(false)}>
              やめる
            </button>
          </div>
        </>
      ) : (
        <>
          <p>下のお子さんの登録カード（まだ使っていないもの、どれか1枚）のQRを、カメラに向けてください。</p>
          <video ref={videoRef} class="scanner" playsInline muted />
          {camError && <div class="notice warn">{camError}</div>}
          <label class="field">
            <span>読み取れない場合は、登録コードを入力してください</span>
            <div class="row">
              <input class="grow" value={code} placeholder="XXXX-XXXX-XXXX" onInput={(e) => setCode((e.target as HTMLInputElement).value)} />
              <button disabled={busy || code.replace(/[^0-9A-Za-z]/g, "").length !== 12} onClick={() => check(code)}>
                確認
              </button>
            </div>
          </label>
          {error && <div class="notice ng">{error}</div>}
          <button class="secondary block" onClick={() => onDone(false)}>
            閉じる
          </button>
        </>
      )}
    </div>
  );
}

function TransferPanel({ pass, onDone }: { pass: DevicePass; onDone: () => void }) {
  const [t, setT] = useState<{ url: string; expiresAt: string } | null>(null);
  const [status, setStatus] = useState<"open" | "requested" | "done">("open");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    signedApi<{ url: string; expiresAt: string }>(pass, "/api/family/transfer/start", {})
      .then(setT)
      .catch((e) => setError(errorText(e)));
  }, []);
  useEffect(() => {
    if (!t || status !== "open") return;
    const timer = setInterval(async () => {
      const r = await signedApi<{ status: string }>(pass, "/api/family/transfer").catch(() => null);
      if (r?.status === "requested") setStatus("requested");
    }, 2000);
    return () => clearInterval(timer);
  }, [t, status]);

  async function approve() {
    setBusy(true);
    try {
      await signedApi(pass, "/api/family/transfer/approve", {});
      await removePass(pass.slotId);
      setStatus("done");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function cancel() {
    await signedApi(pass, "/api/family/transfer/cancel", {}).catch(() => {});
    onDone();
  }

  if (status === "done") {
    return (
      <div class="card">
        <div class="notice ok">引き継ぎが完了しました。これからは新しいスマホの来校パスを使ってください。</div>
        <p class="small">このスマホの来校パスは使えなくなりました。</p>
        <button class="block" onClick={() => location.reload()}>
          閉じる
        </button>
      </div>
    );
  }
  return (
    <div class="card">
      <h3 style="margin-top:0">機種変更（新しいスマホに引き継ぐ）</h3>
      {error && <div class="notice ng">{error}</div>}
      {t && status === "open" && (
        <>
          <p>新しいスマホのカメラで、このQRを読み取ってください。</p>
          <QrBox url={t.url} expiresAt={t.expiresAt} note="1回だけ使えます" />
        </>
      )}
      {status === "requested" && (
        <>
          <div class="notice warn">新しいスマホから引き継ぎの申請がありました。{"\n"}承認すると、このスマホの来校パスは使えなくなります。</div>
          <button class="block" disabled={busy} onClick={approve}>
            承認する
          </button>
        </>
      )}
      <button class="secondary block" style="margin-top:8px" onClick={cancel}>
        やめる
      </button>
    </div>
  );
}

export function FamilyView({ pass }: { pass: DevicePass }) {
  const [fam, setFam] = useState<Family | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState("");

  const load = () =>
    signedApi<Family>(pass, "/api/family")
      .then((f) => {
        setFam(f);
        setError("");
      })
      .catch((e) => setError(errorText(e)));
  useEffect(() => {
    load();
  }, []);

  async function release(slotNo: number, isMe: boolean) {
    const msg = isMe
      ? "このスマホの登録を解除しますか？解除すると、このスマホでは入校できなくなります。"
      : `家族 ${slotNo} の登録を解除しますか？その家族のスマホでは入校できなくなります。`;
    if (!confirm(msg)) return;
    try {
      await signedApi(pass, `/api/family/slots/${slotNo}/release`, {});
      if (isMe) {
        await removePass(pass.slotId);
        location.reload();
      } else load();
    } catch (e) {
      setError(errorText(e));
    }
  }

  if (!fam) return error ? <div class="notice ng">{error}</div> : <div class="card muted">読み込んでいます…</div>;
  const hasFree = fam.slots.some((s) => s.status === "unregistered");
  return (
    <>
      <div class="card">
        <div>{fam.children.join("、")}</div>
        <table style="margin-top:8px">
          <tbody>
            {fam.slots.map((s) => (
              <tr key={s.slotNo}>
                <td>家族 {s.slotNo}</td>
                <td>
                  <span class={`pill ${s.status === "active" ? "ok" : ""}`}>{STATUS[s.status]}</span>
                  {s.isMe && <span class="small">（このスマホ）</span>}
                </td>
                <td style="text-align:right">
                  {s.status === "active" && (
                    <button class="secondary" style="min-height:32px;padding:2px 10px" onClick={() => release(s.slotNo, s.isMe)}>
                      解除
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {error && <div class="notice ng">{error}</div>}

      {panel === "invite" && <InvitePanel pass={pass} onDone={() => (setPanel(null), load())} />}
      {panel === "sibling" && <SiblingPanel pass={pass} onDone={(added) => (setPanel(null), added ? location.reload() : load())} />}
      {panel === "transfer" && <TransferPanel pass={pass} onDone={() => setPanel(null)} />}

      {panel === null && (
        <div class="card">
          <button class="block" disabled={!hasFree} onClick={() => setPanel("invite")}>
            家族を追加する（祖父母など）
          </button>
          {!hasFree && <p class="muted small">空いている家族枠がありません。使っていない枠を解除すると追加できます。</p>}
          <button class="block" style="margin-top:8px" onClick={() => setPanel("sibling")}>
            兄弟姉妹を追加する
          </button>
          <p class="muted small">新しく入学・転入した兄弟姉妹の登録カードを読み取ると、同じ家族になります。</p>
          <button class="block secondary" style="margin-top:8px" disabled={!!fam.transferAvailableAt} onClick={() => setPanel("transfer")}>
            機種変更（新しいスマホに引き継ぐ）
          </button>
          {fam.transferAvailableAt && (
            <p class="muted small">引き継ぎは30日に1回までです（{new Date(fam.transferAvailableAt).toLocaleDateString("ja-JP")}から可能）。</p>
          )}
        </div>
      )}
    </>
  );
}
