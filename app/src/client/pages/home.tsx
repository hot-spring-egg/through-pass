import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ChildWindow } from "../../shared/judge";
import { formatJpDate, formatJstStamp, jstNow, toMinutes } from "../../shared/time";
import { TOKEN_REFRESH_SEC } from "../../shared/token";
import { ApiError, errorText } from "../lib/api";
import { listPasses, makePassToken, nowSec, removePass, setServerTime, signedApi, type DevicePass } from "../lib/device";
import { isIos, isStandalone, registerServiceWorker } from "../lib/env";
import { qrSvg } from "../lib/qr";
import { FamilyView } from "./family";
import { ProcedureBanner, ProcedureView, type Procedure } from "./procedure";
import { PushOptIn } from "./push-optin";
import "../style.css";

// 保護者アプリのホーム：当日のQRを表示する

type Rsvp = { deadline: string; open: boolean; maxPeople: number; attending: boolean | null; people: number | null };
type EventItem = { id: string; name: string; date: string; today: boolean; showQr: boolean; windows: ChildWindow[]; rsvp: Rsvp | null };
type Me = { school: string; slotId: string; slotNo: number; children: string[]; events: EventItem[]; procedure: Procedure | null; serverTime: number };

const STATE_TEXT: Record<ChildWindow["state"], string> = {
  before: "受付前",
  open: "受付中",
  late: "受付締切後",
  ended: "終了",
};

const formatDate = formatJpDate;

// ---- 通信できないときのための保存（このスマホの中だけ。今日の分だけ使う） ----

type CachedMe = { date: string; savedAt: number; offset: number; me: Me };
const cacheKey = (slotId: string) => `through-pass:me:${slotId}`;

function saveCache(slotId: string, me: Me) {
  try {
    const c: CachedMe = { date: jstNow().date, savedAt: Date.now(), offset: me.serverTime - Math.floor(Date.now() / 1000), me };
    localStorage.setItem(cacheKey(slotId), JSON.stringify(c));
  } catch {}
}

function forgetCache(slotId: string) {
  try {
    localStorage.removeItem(cacheKey(slotId));
  } catch {}
}

/** 今日保存した内容。QRを出す行事は、今の時刻で決め直す */
function restoreCache(slotId: string): { me: Me; serverNow: number; savedHhmm: string } | null {
  try {
    const c = JSON.parse(localStorage.getItem(cacheKey(slotId)) ?? "null") as CachedMe | null;
    if (!c) return null;
    const serverNow = Math.floor(Date.now() / 1000) + c.offset;
    const now = jstNow(new Date(serverNow * 1000));
    if (c.date !== now.date) return null;
    const stateOf = (w: ChildWindow): ChildWindow["state"] => {
      const open = toMinutes(w.entryOpen);
      const exit = toMinutes(w.exitTime);
      const close = w.entryClose ? toMinutes(w.entryClose) : exit;
      return now.minutes < open ? "before" : now.minutes >= exit ? "ended" : now.minutes >= close ? "late" : "open";
    };
    const events = c.me.events.map((e) => {
      if (!e.today) return e;
      const windows = e.windows.map((w) => ({ ...w, state: stateOf(w) }));
      return { ...e, windows, showQr: windows.some((w) => w.state === "open" || w.state === "late") };
    });
    return { me: { ...c.me, events }, serverNow, savedHhmm: jstNow(new Date(c.savedAt)).hhmm };
  } catch {
    return null;
  }
}

/** 事前申込（参加する／しない）。家族で1件なので、家族のだれが答えても同じ */
function RsvpBox({ pass, event, onChange }: { pass: DevicePass; event: EventItem; onChange: (r: Rsvp) => void }) {
  const r = event.rsvp!;
  const [people, setPeople] = useState(r.people ?? 1);
  const [editing, setEditing] = useState(r.attending === null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send(attending: boolean) {
    setBusy(true);
    setError("");
    try {
      await signedApi(pass, "/api/rsvp", { eventId: event.id, attending, people: attending ? people : null });
      onChange({ ...r, attending, people: attending ? people : null });
      setEditing(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const answer =
    r.attending === null ? null : r.attending ? `参加する（${r.people ?? 1}人）` : "参加しない";
  return (
    <div class="rsvp" data-testid="rsvp">
      <div class="small">
        事前申込：<strong>{answer ?? "まだ申し込んでいません"}</strong>
        <span class="muted">（締切 {formatJstStamp(r.deadline)}）</span>
      </div>
      {!r.open && <div class="muted small">締切を過ぎたため変更できません。変更が必要な場合は学校に連絡してください。</div>}
      {r.open && !editing && (
        <button class="secondary" onClick={() => setEditing(true)}>
          申込を変更する
        </button>
      )}
      {r.open && editing && (
        <div class="row" style="margin-top:6px">
          {r.maxPeople > 1 && (
            <label class="small">
              人数{" "}
              <select value={people} onChange={(e) => setPeople(Number((e.target as HTMLSelectElement).value))}>
                {Array.from({ length: r.maxPeople }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n}人
                  </option>
                ))}
              </select>
            </label>
          )}
          <button disabled={busy} onClick={() => send(true)}>
            参加する
          </button>
          <button class="secondary" disabled={busy} onClick={() => send(false)}>
            参加しない
          </button>
        </div>
      )}
      {r.open && r.maxPeople > 1 && editing && <div class="muted small">1家族{r.maxPeople}人までです。</div>}
      {error && <div class="notice ng">{error}</div>}
    </div>
  );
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
  const [reload, setReload] = useState(0);
  const [procOpen, setProcOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    async function load() {
      try {
        const m = await signedApi<Me>(pass, "/api/me");
        if (!alive) return;
        setServerTime(m.serverTime);
        setMe(m);
        setError(null);
        saveCache(pass.slotId, m);
      } catch (e) {
        if (!alive) return;
        const disabled = e instanceof ApiError && (e.code === "slot_disabled" || e.code === "unknown_device");
        if (disabled) forgetCache(pass.slotId);
        // 学校で電波が弱いとき：今日読み込んだ内容があれば、それでQRを出す（QRはこのスマホの鍵で作るので通信は不要）
        const cached = !(e instanceof ApiError) ? restoreCache(pass.slotId) : null;
        if (cached) {
          setServerTime(cached.serverNow);
          setMe(cached.me);
          setError({ text: `通信できないため、今日 ${cached.savedHhmm} に読み込んだ内容を表示しています。QRはこのまま使えます。`, disabled: false });
          return;
        }
        setError({ text: errorText(e), disabled });
      }
    }
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [pass.slotId, reload]);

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
  if (procOpen && me.procedure) {
    return (
      <ProcedureView
        pass={pass}
        p={me.procedure}
        children={me.children}
        onChanged={() => setReload((n) => n + 1)}
        onClose={() => setProcOpen(false)}
      />
    );
  }

  const qrEvents = me.events.filter((e) => e.showQr);
  const current = qrEvents.find((e) => e.id === selected) ?? (qrEvents.length === 1 ? qrEvents[0] : null);
  const todayOthers = me.events.filter((e) => e.today && !e.showQr);
  const upcoming = me.events.filter((e) => !e.today);
  const needAnswer = me.events.filter((e) => e.rsvp?.open && e.rsvp.attending === null);
  const setRsvp = (id: string, r: Rsvp) => setMe({ ...me, events: me.events.map((e) => (e.id === id ? { ...e, rsvp: r } : e)) });

  return (
    <>
      {me.procedure && <ProcedureBanner p={me.procedure} onOpen={() => setProcOpen(true)} />}
      <div class="card">
        <div class="muted small">{me.school}</div>
        <div>{me.children.join("、")}</div>
        <div class="big">家族 {me.slotNo}</div>
      </div>
      {error && <div class="notice warn">{error.text}</div>}
      {needAnswer.length > 0 && (
        <div class="notice warn">
          事前申込が必要な行事があります：{needAnswer.map((e) => `${formatDate(e.date)} ${e.name}`).join("、")}
          {"\n"}行事の欄で「参加する／しない」を選んでください。
        </div>
      )}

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
      {current?.rsvp && (
        <div class="card">
          <RsvpBox pass={pass} event={current} onChange={(r) => setRsvp(current.id, r)} />
        </div>
      )}
      {qrEvents.length > 1 && !current && <div class="notice info">QRを表示する行事を選んでください。</div>}

      {todayOthers.map((e) => (
        <div class="card" key={e.id}>
          <strong>今日：{e.name}</strong>
          <WindowLines windows={e.windows} />
          {e.rsvp && <RsvpBox pass={pass} event={e} onChange={(r) => setRsvp(e.id, r)} />}
          <div class="muted small">
            {e.windows.every((w) => w.state === "ended") ? "受付時間は終了しました。" : "受付開始の時刻になると、ここにQRが表示されます。"}
          </div>
        </div>
      ))}

      {qrEvents.length === 0 && todayOthers.length === 0 && <div class="notice info">今日は、来校できる行事はありません。</div>}

      <PushOptIn compact />

      {upcoming.length > 0 && (
        <>
          <h2>これからの行事</h2>
          {upcoming.map((e) => (
            <div class="card" key={e.id}>
              <strong>
                {formatDate(e.date)} {e.name}
              </strong>
              <WindowLines windows={e.windows} />
              {e.rsvp && <RsvpBox pass={pass} event={e} onChange={(r) => setRsvp(e.id, r)} />}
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
