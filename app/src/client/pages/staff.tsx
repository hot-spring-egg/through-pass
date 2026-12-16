import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, errorText } from "../lib/api";
import { clearOfflineData } from "../lib/offline-store";
import "../style.css";

// 職員：初期設定・招待の受け入れ・ログイン

type RegOptions = Parameters<typeof startRegistration>[0]["optionsJSON"];
type AuthOptions = Parameters<typeof startAuthentication>[0]["optionsJSON"];
type Me = { label: string; role: "sysadmin" | "admin" | "reception"; school: string };

const ROLE: Record<Me["role"], string> = { sysadmin: "システム管理者", admin: "管理者", reception: "受付" };
const inviteToken = new URLSearchParams(location.hash.slice(1)).get("invite");
if (location.hash) history.replaceState(null, "", location.pathname + location.search);

function landing(role: Me["role"]): string {
  const next = new URLSearchParams(location.search).get("next");
  if (next && /^\/(admin|scan)(\.html)?$/.test(next)) return next;
  return role === "reception" ? "/scan" : "/admin";
}

function Staff() {
  const [mode, setMode] = useState<"loading" | "setup" | "invite" | "login" | "me">("loading");
  const [me, setMe] = useState<Me | null>(null);
  const [invite, setInvite] = useState<{ label: string; role: Me["role"] } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [setupToken, setSetupToken] = useState("");
  const [label, setLabel] = useState("システム管理者1");

  useEffect(() => {
    (async () => {
      if (inviteToken) {
        setMode("invite");
        return;
      }
      try {
        setMe(await api<Me>("/api/staff/me"));
        setMode("me");
        return;
      } catch {
        /* 未ログイン */
      }
      const s = await api<{ needsSetup: boolean }>("/api/staff/setup").catch(() => ({ needsSetup: false }));
      setMode(s.needsSetup ? "setup" : "login");
    })();
  }, []);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const doSetup = () =>
    run(async () => {
      const { options, challengeId } = await api<{ options: RegOptions; challengeId: string }>("/api/staff/setup/options", { body: { setupToken, label } });
      const response = await startRegistration({ optionsJSON: options });
      await api("/api/staff/setup/verify", { body: { challengeId, response } });
      location.href = "/admin";
    });

  const doInvite = () =>
    run(async () => {
      const r = await api<{ options: RegOptions; challengeId: string; label: string; role: Me["role"] }>("/api/staff/invite/options", { body: { token: inviteToken } });
      setInvite({ label: r.label, role: r.role });
      const response = await startRegistration({ optionsJSON: r.options });
      const v = await api<{ role: Me["role"] }>("/api/staff/invite/verify", { body: { challengeId: r.challengeId, response } });
      location.href = landing(v.role);
    });

  const doLogin = () =>
    run(async () => {
      const { options, challengeId } = await api<{ options: AuthOptions; challengeId: string }>("/api/staff/login/options", { body: {} });
      const response = await startAuthentication({ optionsJSON: options });
      const v = await api<{ role: Me["role"] }>("/api/staff/login/verify", { body: { challengeId, response } });
      location.href = landing(v.role);
    });

  const doLogout = () =>
    run(async () => {
      await api("/api/staff/logout", { body: {} });
      await clearOfflineData().catch(() => {});
      setMe(null);
      setMode("login");
    });

  return (
    <>
      <header class="bar">
        <h1>来校パス 職員</h1>
      </header>
      <main>
        {mode === "loading" && <p class="muted">読み込んでいます…</p>}

        {mode === "setup" && (
          <div class="card">
            <h2>初期設定</h2>
            <p>最初のシステム管理者のアカウントを作ります。サーバーに設定した「初期設定の合言葉」を入力し、このスマホ（またはパソコン）にパスキーを登録してください。</p>
            <label class="field">
              <span>初期設定の合言葉</span>
              <input type="password" value={setupToken} onInput={(e) => setSetupToken((e.target as HTMLInputElement).value)} style="width:100%" />
            </label>
            <label class="field">
              <span>アカウント名（役割名。個人名は入れないでください）</span>
              <input value={label} onInput={(e) => setLabel((e.target as HTMLInputElement).value)} style="width:100%" />
            </label>
            <button class="block" disabled={busy || !setupToken} onClick={doSetup}>
              パスキーを登録する
            </button>
          </div>
        )}

        {mode === "invite" && (
          <div class="card">
            <h2>アカウントの登録</h2>
            {invite && (
              <p>
                {invite.label}（{ROLE[invite.role]}）
              </p>
            )}
            <p>このスマホ（またはパソコン）にパスキーを登録します。指紋・顔認証、または画面ロックの暗証番号で確認します。</p>
            <p class="muted small">招待は10分で無効になります。</p>
            <button class="block" disabled={busy} onClick={doInvite}>
              パスキーを登録する
            </button>
          </div>
        )}

        {mode === "login" && (
          <div class="card">
            <h2>ログイン</h2>
            <p>パスキー（指紋・顔認証、または画面ロックの暗証番号）でログインします。</p>
            <p class="muted small">校務用のパソコンでは、画面に出るQRをパスキーを登録したスマホで読み取ってください。</p>
            <button class="block" disabled={busy} onClick={doLogin}>
              パスキーでログイン
            </button>
          </div>
        )}

        {mode === "me" && me && (
          <div class="card">
            <p>
              {me.label}（{ROLE[me.role]}）でログインしています。
            </p>
            <div class="row">
              <a class="button" href="/scan">
                受付
              </a>
              {me.role !== "reception" && (
                <a class="button" href="/admin">
                  管理画面
                </a>
              )}
              <button class="secondary" disabled={busy} onClick={doLogout}>
                ログアウト
              </button>
            </div>
          </div>
        )}

        {error && <div class="notice ng">{error}</div>}
      </main>
    </>
  );
}

render(<Staff />, document.getElementById("app")!);
