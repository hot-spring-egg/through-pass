import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ChildWindow } from "../../shared/judge";
import { TOKEN_REFRESH_SEC } from "../../shared/token";
import { ApiError, errorText } from "../lib/api";
import { listPasses, makePassToken, nowSec, removePass, setServerTime, signedApi, type DevicePass } from "../lib/device";
import { isIos, isStandalone, registerServiceWorker } from "../lib/env";
import { qrSvg } from "../lib/qr";
import { FamilyView } from "./family";
import "../style.css";

// 保護者アプリのホーム：当日のQRを表示する

type EventItem = { id: string; name: string; date: string; today: boolean; showQr: boolean; windows: ChildWindow[] };
type Me = { school: string; slotId: string; slotNo: number; children: string[]; events: EventItem[]; serverTime: number };

const STATE_TEXT: Record<ChildWindow["state"], string> = {
  before: "受付前",
  open: "受付中",
  late: "受付締切後",
  ended: "終了",
};

function formatDate(d: string): string {
  const w = "日月火水木金土"[new Date(`${d}T00:00:00Z`).getUTCDay()];
  return `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日（${w}）`;
}

function WindowLines({ windows }: { windows: ChildWindow[] }) {
  return (
    <ul class="small" style="padding-left:1.2em;margin:6px 0">
      {windows.map((w) => (
        <li key={w.child}>
          {w.child}：入場 {w.entryOpen}〜{w.entryClose ?? w.exitTime}／退場 {w.exitTime}まで
        </li>
      ))}
    </ul>
  );
}

function PassQr({ pass, event }: { pass: DevicePass; event: EventItem }) {
  const [svg, setSvg] = useState("");
  const [left, setLeft] = useState(TOKEN_REFRESH_SEC);
  const issued = useRef(0);

  useEffect(() => {
    let alive = true;
    async function refresh() {
      const token = await makePassToken(pass, event.id);
      if (!alive) return;
      issued.current = nowSec();
      setSvg(qrSvg(token));
      setLeft(TOKEN_REFRESH_SEC);
    }
    refresh();
    const t = setInterval(() => {
      const remain = TOKEN_REFRESH_SEC - (nowSec() - issued.current);
      if (remain <= 0) refresh();
      else setLeft(remain);
    }, 1000);
    // QRを表示している間は画面を消さない
    let lock: { release(): Promise<void> } | null = null;
    const wl = (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock;
    wl?.request("screen").then((l) => (lock = l)).catch(() => {});
    return () => {
      alive = false;
      clearInterval(t);
      lock?.release().catch(() => {});
    };
  }, [pass.slotId, event.id]);

  return (
    <div class="card center">
      <div class="big">{event.name}</div>
      <div class="qr" data-testid="pass-qr" dangerouslySetInnerHTML={{ __html: svg }} />
      <div class="countdown">
        <div style={`width:${(left / TOKEN_REFRESH_SEC) * 100}%`} />
      </div>
      <p class="muted small">受付でこの画面を見せてください。QRは{TOKEN_REFRESH_SEC}秒ごとに変わります（スクリーンショットは使えません）。</p>
    </div>
  );
}

function PassView({ pass }: { pass: DevicePass }) {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<{ text: string; disabled: boolean } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    async function load() {
      try {
        const m = await signedApi<Me>(pass, "/api/me");
        if (!alive) return;
        setServerTime(m.serverTime);
        setMe(m);
        setError(null);
      } catch (e) {
        if (!alive) return;
        const disabled = e instanceof ApiError && (e.code === "slot_disabled" || e.code === "unknown_device");
        setError({ text: errorText(e), disabled });
      }
    }
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [pass.slotId]);

  if (error && !me) {
    return (
      <div class="card">
        <div class="notice ng">{error.text}</div>
        {error.disabled && (
          <button
            class="secondary"
            onClick={async () => {
              if (confirm("このスマホからこの登録を削除しますか？")) {
                await removePass(pass.slotId);
                location.reload();
              }
            }}
          >
            このスマホから削除する
          </button>
        )}
      </div>
    );
  }
  if (!me) return <div class="card muted">読み込んでいます…</div>;

  const qrEvents = me.events.filter((e) => e.showQr);
  const current = qrEvents.find((e) => e.id === selected) ?? (qrEvents.length === 1 ? qrEvents[0] : null);
  const todayOthers = me.events.filter((e) => e.today && !e.showQr);
  const upcoming = me.events.filter((e) => !e.today);

  return (
    <>
      <div class="card">
        <div class="muted small">{me.school}</div>
        <div>{me.children.join("、")}</div>
        <div class="big">家族 {me.slotNo}</div>
      </div>
      {error && <div class="notice warn">{error.text}</div>}

      {qrEvents.length > 1 && (
        <div class="tabs">
          {qrEvents.map((e) => (
            <button key={e.id} class={current?.id === e.id ? "active" : ""} onClick={() => setSelected(e.id)}>
              {e.name}
            </button>
          ))}
        </div>
      )}
      {current && <PassQr pass={pass} event={current} />}
      {qrEvents.length > 1 && !current && <div class="notice info">QRを表示する行事を選んでください。</div>}

      {todayOthers.map((e) => (
        <div class="card" key={e.id}>
          <strong>今日：{e.name}</strong>
          <WindowLines windows={e.windows} />
          <div class="muted small">
            {e.windows.every((w) => w.state === "ended") ? "受付時間は終了しました。" : "受付開始の時刻になると、ここにQRが表示されます。"}
          </div>
        </div>
      ))}

      {qrEvents.length === 0 && todayOthers.length === 0 && <div class="notice info">今日は、来校できる行事はありません。</div>}

      {upcoming.length > 0 && (
        <>
          <h2>これからの行事</h2>
          {upcoming.map((e) => (
            <div class="card" key={e.id}>
              <strong>
                {formatDate(e.date)} {e.name}
              </strong>
              <WindowLines windows={e.windows} />
            </div>
          ))}
        </>
      )}
    </>
  );
}

function Home() {
  const [passes, setPasses] = useState<DevicePass[] | null>(null);
  const [active, setActive] = useState(0);
  const [view, setView] = useState<"pass" | "family">(location.hash === "#family" ? "family" : "pass");

  useEffect(() => {
    listPasses()
      .then((p) => setPasses(p.sort((a, b) => a.registeredAt.localeCompare(b.registeredAt))))
      .catch(() => setPasses([]));
  }, []);

  return (
    <>
      <header class="bar">
        <h1>来校パス</h1>
      </header>
      <main>
        {passes && passes.length > 0 && !isStandalone() && (
          <div class="notice warn">
            ホーム画面に追加してください。{isIos() ? "共有ボタン（□に↑）→「ホーム画面に追加」" : "右上の「︙」→「ホーム画面に追加」"}
            {"\n"}追加しないと、しばらく使わないうちに登録が消えることがあります。
          </div>
        )}
        {passes === null && <div class="muted">読み込んでいます…</div>}
        {passes?.length === 0 && (
          <div class="card">
            <p>このスマホはまだ登録されていません。</p>
            <p>学校から配られた登録カードのQRを、スマホのカメラで読み取ってください。</p>
            <a class="button secondary" href="/join">
              登録コードを入力する
            </a>
          </div>
        )}
        {passes && passes.length > 1 && (
          <div class="tabs">
            {passes.map((p, i) => (
              <button key={p.slotId} class={i === active ? "active" : ""} onClick={() => setActive(i)}>
                {p.children[0] ?? "登録"} 家族{p.slotNo}
              </button>
            ))}
          </div>
        )}
        {passes && passes[active] && (
          <>
            <div class="tabs" style="margin-bottom:4px">
              <button class={view === "pass" ? "active" : ""} onClick={() => setView("pass")}>
                来校パス
              </button>
              <button class={view === "family" ? "active" : ""} onClick={() => setView("family")}>
                家族
              </button>
            </div>
            {view === "pass" ? (
              <PassView key={passes[active].slotId} pass={passes[active]} />
            ) : (
              <FamilyView key={passes[active].slotId} pass={passes[active]} />
            )}
          </>
        )}
      </main>
    </>
  );
}

registerServiceWorker();
render(<Home />, document.getElementById("app")!);
