import { useEffect, useState } from "preact/hooks";
import { errorText } from "../lib/api";
import { enablePush, pushState, syncPush, type PushState } from "../lib/push";

/** 通知の許可のお願い（登録の最後と、ホームに表示する。許可済みなら何も出さない） */
export function PushOptIn({ compact = false }: { compact?: boolean }) {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    pushState()
      .then((st) => {
        setState(st);
        if (st === "on") syncPush().catch(() => {});
      })
      .catch(() => setState("unsupported"));
  }, []);
  if (state === null || state === "on" || state === "unsupported" || state === "disabled") return null;
  if (state === "install-first") {
    return compact ? null : <div class="notice info">ホーム画面に追加した来校パスでは、年度初めの手続きなどのお知らせを通知で受け取れます。</div>;
  }
  if (state === "denied") {
    return compact ? null : (
      <div class="notice info">通知が「許可しない」になっています。お知らせを受け取るには、スマホの設定でこのアプリの通知を許可してください。</div>
    );
  }
  return (
    <div class="card" data-testid="push-optin">
      <p class="small" style="margin-top:0">
        年度初めの手続きや締切が近いことを、通知でお知らせします（年に数回）。通知には名前や番号は入りません。
      </p>
      <button
        class="block"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await enablePush();
            setState("on");
          } catch (e) {
            setError(e instanceof Error && !("code" in e) ? e.message : errorText(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        通知を受け取る
      </button>
      {error && <div class="notice ng">{error}</div>}
    </div>
  );
}
