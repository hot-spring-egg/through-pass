import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, errorText } from "../lib/api";
import { createDeviceKey, savePass } from "../lib/device";
import { inAppBrowser, isIos, isStandalone, registerServiceWorker } from "../lib/env";
import { PushOptIn } from "./push-optin";
import "../style.css";

// スマホを登録するページ
//   /join#登録コード … 登録カードのQR
//   /join#i=…       … 家族からの招待QR（家族の追加）
//   /join#t=…       … 古いスマホの引き継ぎQR（機種変更）

function formatCode(raw: string): string {
  const s = raw.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 12);
  return s.replace(/(.{4})(?=.)/g, "$1-");
}

const hash = decodeURIComponent(location.hash.slice(1));
const inviteToken = hash.startsWith("i=") ? hash.slice(2) : null;
const transferToken = hash.startsWith("t=") ? hash.slice(2) : null;
const initialCode = inviteToken || transferToken ? "" : formatCode(hash);
// 登録コードや招待を履歴に残さない
if (location.hash) history.replaceState(null, "", location.pathname);

type Done = { slotNo: number; children: string[] };

function DoneView({ done, title }: { done: Done; title: string }) {
  return (
    <main>
      <h1 class="big">{title}</h1>
      <div class="card">
        <div>{done.children.join("、")}</div>
        <div class="big">家族 {done.slotNo}</div>
      </div>
      {!isStandalone() && (
        <div class="notice warn">
          <strong>最後に、必ず「ホーム画面に追加」をしてください。</strong>
          {"\n"}
          {isIos()
            ? "Safari の下にある共有ボタン（□に↑）を押し、「ホーム画面に追加」を選んでください。"
            : "Chrome の右上の「︙」を押し、「ホーム画面に追加」または「アプリをインストール」を選んでください。"}
          {"\n"}ホーム画面に追加しないと、しばらく使わないうちに登録が消えることがあります。
        </div>
      )}
      <p>行事の日は、ホーム画面の「来校パス」を開いて、受付でQRを見せてください。</p>
      <PushOptIn />
      <a class="button block" href="/">
        来校パスを開く
      </a>
    </main>
  );
}

function InAppWarning({ code }: { code?: string }) {
  const app = inAppBrowser();
  return (
    <div class="notice ng">
      {app} のアプリの中で開いています。このままでは登録できません。{"\n"}
      右上（または右下）のメニューから「ブラウザで開く」を選び、{isIos() ? "Safari" : "Chrome"} で開き直してください。
      {code && (
        <>
          {"\n"}または、{isIos() ? "Safari" : "Chrome"} で {location.origin}/join を開き、下の登録コードを入力してください。
          <div class="big center" style="margin-top:8px">
            {code}
          </div>
        </>
      )}
    </div>
  );
}

async function storeKey(privateKey: CryptoKey, r: { slotId: string; slotNo: number; children: string[] }) {
  await savePass({ slotId: r.slotId, slotNo: r.slotNo, children: r.children, key: privateKey, registeredAt: new Date().toISOString() });
  if (navigator.storage?.persist) await navigator.storage.persist().catch(() => false);
}

function CodeJoin() {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);

  async function register() {
    setBusy(true);
    setError("");
    try {
      const { privateKey, publicJwk } = await createDeviceKey();
      const r = await api<{ slotId: string; slotNo: number; children: string[] }>("/api/join", { body: { code, publicKey: publicJwk } });
      await storeKey(privateKey, r);
      setDone(r);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (done) return <DoneView done={done} title="登録が完了しました" />;
  return (
    <main>
      <h1 class="big">来校パスの登録</h1>
      {inAppBrowser() ? (
        <InAppWarning code={code} />
      ) : (
        <>
          <p>登録カードに書かれている登録コードを確認して、下のボタンを押してください。</p>
          <div class="notice info">
            兄弟姉妹がいる場合、下のお子さんのカードはここで登録せずに、上のお子さんのカードで登録した来校パスの「家族」→「兄弟姉妹を追加」で読み取ってください。
          </div>
          <label class="field">
            <span>登録コード（12文字）</span>
            <input
              value={code}
              inputMode="text"
              autoComplete="off"
              autoCapitalize="characters"
              style="width:100%;font-size:1.3rem;letter-spacing:0.08em"
              placeholder="XXXX-XXXX-XXXX"
              onInput={(e) => setCode(formatCode((e.target as HTMLInputElement).value))}
            />
          </label>
          {error && <div class="notice ng">{error}</div>}
          <button class="block" disabled={busy || code.replace(/-/g, "").length !== 12} onClick={register}>
            {busy ? "登録しています…" : "このスマホを登録する"}
          </button>
          <ul class="muted small">
            <li>登録カード1枚につき、スマホ1台だけ登録できます。</li>
            <li>このスマホの中に、このスマホ専用の鍵が作られます。鍵はスマホの外に取り出せません。</li>
            <li>氏名などの個人情報は入力しません。</li>
          </ul>
        </>
      )}
    </main>
  );
}

function InviteJoin({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);

  async function register() {
    setBusy(true);
    setError("");
    try {
      const { privateKey, publicJwk } = await createDeviceKey();
      const r = await api<{ slotId: string; slotNo: number; children: string[] }>("/api/join/invite", { body: { token, publicKey: publicJwk } });
      await storeKey(privateKey, r);
      setDone(r);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (done) return <DoneView done={done} title="登録が完了しました" />;
  return (
    <main>
      <h1 class="big">家族の追加</h1>
      {inAppBrowser() ? (
        <InAppWarning />
      ) : (
        <>
          <p>ご家族から招待されました。このスマホを来校パスに登録します。</p>
          {error && <div class="notice ng">{error}</div>}
          <button class="block" disabled={busy} onClick={register}>
            {busy ? "登録しています…" : "このスマホを登録する"}
          </button>
          <p class="muted small">招待は10分で無効になります。</p>
        </>
      )}
    </main>
  );
}

function TransferJoin({ token }: { token: string }) {
  const [state, setState] = useState<"ready" | "waiting" | "done" | "cancelled">("ready");
  const [error, setError] = useState("");
  const [key, setKey] = useState<CryptoKey | null>(null);
  const [done, setDone] = useState<Done | null>(null);

  async function request() {
    setError("");
    try {
      const { privateKey, publicJwk } = await createDeviceKey();
      await api("/api/join/transfer", { body: { token, publicKey: publicJwk } });
      setKey(privateKey);
      setState("waiting");
    } catch (e) {
      setError(errorText(e));
    }
  }

  useEffect(() => {
    if (state !== "waiting" || !key) return;
    const t = setInterval(async () => {
      try {
        const r = await api<{ status: string; slotId?: string; slotNo?: number; children?: string[] }>("/api/join/transfer/status", { body: { token } });
        if (r.status === "done" && r.slotId) {
          clearInterval(t);
          await storeKey(key, { slotId: r.slotId, slotNo: r.slotNo ?? 0, children: r.children ?? [] });
          setDone({ slotNo: r.slotNo ?? 0, children: r.children ?? [] });
          setState("done");
        } else if (r.status === "cancelled") {
          clearInterval(t);
          setState("cancelled");
        }
      } catch {
        /* 次の確認で再試行 */
      }
    }, 2000);
    return () => clearInterval(t);
  }, [state, key]);

  if (state === "done" && done) return <DoneView done={done} title="引き継ぎが完了しました" />;
  return (
    <main>
      <h1 class="big">機種変更の引き継ぎ</h1>
      {inAppBrowser() ? (
        <InAppWarning />
      ) : state === "ready" ? (
        <>
          <p>古いスマホの来校パスを、このスマホに引き継ぎます。</p>
          {error && <div class="notice ng">{error}</div>}
          <button class="block" onClick={request}>
            このスマホに引き継ぐ
          </button>
        </>
      ) : state === "waiting" ? (
        <div class="notice info" data-testid="transfer-waiting">
          古いスマホの画面で「承認する」を押してください。{"\n"}このページは開いたままにしてください。
        </div>
      ) : (
        <div class="notice ng">引き継ぎが取り消されたか、時間切れになりました。古いスマホで、もう一度QRを出してください。</div>
      )}
    </main>
  );
}

registerServiceWorker();
render(
  inviteToken ? <InviteJoin token={inviteToken} /> : transferToken ? <TransferJoin token={transferToken} /> : <CodeJoin />,
  document.getElementById("app")!,
);
