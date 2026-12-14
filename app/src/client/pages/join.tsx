import { render } from "preact";
import { useState } from "preact/hooks";
import { api, errorText } from "../lib/api";
import { createDeviceKey, savePass } from "../lib/device";
import { inAppBrowser, isIos, isStandalone, registerServiceWorker } from "../lib/env";
import "../style.css";

// 登録カードのQR（/join#登録コード）から開くページ

function formatCode(raw: string): string {
  const s = raw.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 12);
  return s.replace(/(.{4})(?=.)/g, "$1-");
}

const initialCode = formatCode(decodeURIComponent(location.hash.slice(1)));
// 登録コードを履歴に残さない
if (location.hash) history.replaceState(null, "", location.pathname);

function Join() {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ slotNo: number; children: string[] } | null>(null);
  const app = inAppBrowser();

  async function register() {
    setBusy(true);
    setError("");
    try {
      const { privateKey, publicJwk } = await createDeviceKey();
      const r = await api<{ slotId: string; slotNo: number; children: string[] }>("/api/join", { body: { code, publicKey: publicJwk } });
      await savePass({ slotId: r.slotId, slotNo: r.slotNo, children: r.children, key: privateKey, registeredAt: new Date().toISOString() });
      if (navigator.storage?.persist) await navigator.storage.persist().catch(() => false);
      setDone({ slotNo: r.slotNo, children: r.children });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <main>
        <h1 class="big">登録が完了しました</h1>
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
        <a class="button block" href="/">
          来校パスを開く
        </a>
        <p class="muted small">登録カードは他人に渡さず、破棄してください。</p>
      </main>
    );
  }

  return (
    <main>
      <h1 class="big">来校パスの登録</h1>
      {app ? (
        <div class="notice ng">
          {app} のアプリの中で開いています。このままでは登録できません。{"\n"}
          右上（または右下）のメニューから「ブラウザで開く」を選び、{isIos() ? "Safari" : "Chrome"} で開き直してください。
          {"\n"}または、{isIos() ? "Safari" : "Chrome"} で {location.origin}/join を開き、下の登録コードを入力してください。
          {code && (
            <div class="big center" style="margin-top:8px">
              {code}
            </div>
          )}
        </div>
      ) : (
        <>
          <p>登録カードに書かれている登録コードを確認して、「このスマホを登録する」を押してください。</p>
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

registerServiceWorker();
render(<Join />, document.getElementById("app")!);
