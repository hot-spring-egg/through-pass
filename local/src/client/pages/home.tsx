import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import "../style.css";
import { cardLabel, makePassToken, parseCardPayload, PASS_REFRESH_SEC } from "../../shared/crypto";
import { cardLastDay, cardStatus } from "../../shared/judge";
import { seatLabel } from "../../shared/roster";
import { formatYmd, jstNow } from "../../shared/time";
import { inAppBrowser, isIos, isStandalone, registerServiceWorker, requestPersistentStorage } from "../lib/env";
import { addCard, listPasses, removePass, type StoredPass } from "../lib/passes";
import { qrSvg } from "../lib/qr";
import { useScanner } from "../lib/scanner";
import { RunGauge } from "./run-gauge";

// 保護者の画面：カードを読み取って保存し、行事の日にQRを見せる。通信はしない。

function PassQr({ pass }: { pass: StoredPass }) {
  const [svg, setSvg] = useState("");
  const [left, setLeft] = useState(PASS_REFRESH_SEC);
  useEffect(() => {
    let stop = false;
    let made = 0;
    async function refresh() {
      made = Math.floor(Date.now() / 1000);
      const token = await makePassToken(pass.key, pass.certB64, made);
      if (!stop) setSvg(qrSvg(token));
    }
    refresh();
    const t = setInterval(() => {
      const passed = Math.floor(Date.now() / 1000) - made;
      if (passed >= PASS_REFRESH_SEC) refresh();
      setLeft(Math.max(0, PASS_REFRESH_SEC - passed));
    }, 1000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [pass.id]);
  // QRをタッチすると、白い画面いっぱいにQRを大きく出す（暗い所や日なたでも読み取りやすくする）。
  // 大きく出しているあいだは、スマホの画面が暗くなったり消えたりしないようにする。
  const [bright, setBright] = useState(false);
  useWakeLock(bright);
  useEffect(() => {
    if (!bright) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setBright(false);
    document.addEventListener("keydown", onKey);
    document.documentElement.classList.add("bright-on");
    return () => {
      document.removeEventListener("keydown", onKey);
      document.documentElement.classList.remove("bright-on");
    };
  }, [bright]);
  const gauge = (
    <>
      {/* 残り時間のゲージ。子どもが学校に向かって走り、着いたら新しいQRに変わる */}
      <RunGauge left={left} total={PASS_REFRESH_SEC} />
      <p class="countdown-text" data-testid="countdown">
        あと<b>{left}</b>秒で新しいQRに変わります
      </p>
    </>
  );
  return (
    <>
      <button type="button" class="qr qr-tap" data-testid="pass-qr" aria-label="QRコードを大きく表示する" onClick={() => setBright(true)} dangerouslySetInnerHTML={{ __html: svg }} />
      <p class="qr-hint">タッチすると、QRコードを大きく表示します</p>
      {!bright && gauge}
      <p class="muted center small">QRは{PASS_REFRESH_SEC}秒ごとに変わります（スクリーンショットは使えません）</p>
      {bright && (
        <div class="bright" data-testid="bright" role="dialog" aria-label="QRコードの大きな表示" onClick={() => setBright(false)}>
          <p class="bright-label">{cardLabel(pass)}</p>
          <div class="bright-qr" dangerouslySetInnerHTML={{ __html: svg }} />
          <div class="bright-gauge">{gauge}</div>
          <p class="bright-close">もう一度タッチすると、元の画面に戻ります</p>
        </div>
      )}
    </>
  );
}

/** on のあいだ、画面が暗くなったり消えたりしないようにする（対応していないブラウザでは何もしない） */
function useWakeLock(on: boolean) {
  useEffect(() => {
    if (!on || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let stop = false;
    const get = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock.request("screen").then(
        (l) => {
          if (stop) l.release().catch(() => {});
          else lock = l;
        },
        () => {},
      );
    };
    get();
    // ほかのアプリに切り替えると外れるので、戻ってきたらもう一度
    document.addEventListener("visibilitychange", get);
    return () => {
      stop = true;
      document.removeEventListener("visibilitychange", get);
      lock?.release().catch(() => {});
    };
  }, [on]);
}

function CardScanner({ onDone, onCancel }: { onDone: (msg: string) => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { videoRef, camError } = useScanner(
    async (text) => {
      if (busy) return;
      const card = parseCardPayload(text);
      if (!card) {
        setError("来校パスの登録カードのQRではありません。");
        return;
      }
      setBusy(true);
      try {
        const { pass } = await addCard(card);
        onDone(`登録しました：${cardLabel(pass)}`);
      } catch (e) {
        setError((e as Error).message);
        setBusy(false);
      }
    },
    busy,
    true,
  );
  return (
    <div class="card">
      <h3>登録カードを読み取る</h3>
      <video ref={videoRef} class="scanner" playsInline muted />
      {camError && <div class="notice ng">{camError}</div>}
      {error && <div class="notice ng">{error}</div>}
      <p class="muted small">スマホのカメラアプリでカードのQRを読み取っても登録できます。</p>
      <button class="secondary block" onClick={onCancel}>
        やめる
      </button>
    </div>
  );
}

function App() {
  const [passes, setPasses] = useState<StoredPass[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "ng"; text: string } | null>(null);
  const [scanning, setScanning] = useState(false);
  const [manage, setManage] = useState(false);
  const today = jstNow().date;

  async function reload(select?: string) {
    const list = await listPasses();
    setPasses(list);
    if (select) setSelected(select);
    else setSelected((cur) => (cur && list.some((p) => p.id === cur) ? cur : (list.find((p) => cardStatus(p.year, today) !== "expired")?.id ?? null)));
  }

  useEffect(() => {
    registerServiceWorker();
    requestPersistentStorage();
    // カードのQRから開いたとき（# の後ろにカードの中身がある）。
    // すでに開いている画面でもう1枚読み取ったときは # だけが変わるので、hashchange でも読む。
    const readCard = async () => {
      const hash = location.hash;
      if (hash.startsWith("#k=")) {
        history.replaceState(null, "", location.pathname + location.search); // 履歴にカードの中身を残さない
        const card = parseCardPayload(hash);
        if (!card) setNotice({ kind: "ng", text: "カードのQRを読み取れませんでした。もう一度読み取ってください。" });
        else {
          try {
            const { pass } = await addCard(card);
            setNotice({ kind: "ok", text: `登録しました：${cardLabel(pass)}` });
            await reload(pass.id);
            return;
          } catch (e) {
            setNotice({ kind: "ng", text: (e as Error).message });
          }
        }
      }
      await reload();
    };
    const run = () => readCard().catch((e) => setNotice({ kind: "ng", text: (e as Error).message }));
    run();
    window.addEventListener("hashchange", run);
    return () => window.removeEventListener("hashchange", run);
  }, []);

  const app = inAppBrowser();
  const current = passes?.find((p) => p.id === selected) ?? null;
  const usable = (passes ?? []).filter((p) => cardStatus(p.year, today) !== "expired");

  return (
    <>
      <header class="bar">
        <h1>来校パス</h1>
      </header>
      <main>
        {app && (
          <div class="notice warn">
            {app}の中のブラウザで開いています。ここで登録すると、次に開けないことがあります。右上のメニューから「Safariで開く」または「Chromeで開く」を選んでから、もう一度カードを読み取ってください。
          </div>
        )}
        {notice && (
          <div class={`notice ${notice.kind}`} data-testid="notice">
            {notice.text}
          </div>
        )}

        {passes === null ? (
          <p class="muted">読み込み中…</p>
        ) : scanning ? (
          <CardScanner
            onDone={(msg) => {
              setScanning(false);
              setNotice({ kind: "ok", text: msg });
              reload();
            }}
            onCancel={() => setScanning(false)}
          />
        ) : usable.length === 0 ? (
          <div class="card">
            <h2 style="margin-top:0">はじめに</h2>
            <p>学校から配られた「登録カード」のQRを、スマホのカメラで読み取ってください。このスマホが来校パスになります。</p>
            <p class="muted small">このアプリには、名前や写真などの個人情報は保存されません。カードの内容はこのスマホの中だけに保存され、どこにも送られません。</p>
            <button class="block" onClick={() => setScanning(true)}>
              登録カードを読み取る
            </button>
          </div>
        ) : (
          <>
            {usable.length > 1 && (
              <div class="tabs" role="tablist">
                {usable.map((p) => (
                  <button key={p.id} class={p.id === selected ? "active" : ""} onClick={() => setSelected(p.id)}>
                    {seatLabel(p)}
                  </button>
                ))}
              </div>
            )}
            {current && cardStatus(current.year, today) !== "expired" && (
              <div class="card center">
                <div class="big">{seatLabel(current)}</div>
                <div class="muted">
                  {current.year}年度・保護者{current.slot}
                </div>
                <PassQr pass={current} />
                <p>受付でこの画面を見せてください。</p>
                {cardStatus(current.year, today) === "previous" && (
                  <div class="notice warn">前年度のカードです（{formatYmd(cardLastDay(current.year))}まで使えます）。今年度のカードを受け取ったら読み取ってください。</div>
                )}
                {cardStatus(current.year, today) === "future" && <div class="notice info">{current.year}年度のカードです。4月1日から使えます。</div>}
                <p class="muted small">
                  {formatYmd(cardLastDay(current.year))}まで使えます。画面を明るくすると読み取りやすくなります。
                </p>
              </div>
            )}
            <button class="secondary block" onClick={() => setScanning(true)}>
              ほかのカードを読み取る（兄弟姉妹・新しい年度）
            </button>
          </>
        )}

        {isIos() && !isStandalone() && (passes?.length ?? 0) > 0 && (
          <div class="notice info">
            共有ボタンから「ホーム画面に追加」をしてください。追加しないと、しばらく使わないうちにiPhoneが登録を消すことがあります（消えたときは、カードをもう一度読み取れば使えます）。
          </div>
        )}

        {(passes?.length ?? 0) > 0 && !scanning && (
          <div style="margin-top:24px">
            <button class="link" onClick={() => setManage(!manage)}>
              {manage ? "閉じる" : "登録したカードの一覧・削除"}
            </button>
            {manage && (
              <table style="margin-top:8px">
                <tbody>
                  {passes!.map((p) => (
                    <tr key={p.id}>
                      <td>
                        {cardLabel(p)}
                        {cardStatus(p.year, today) === "expired" && <span class="pill ng">期限切れ</span>}
                      </td>
                      <td style="text-align:right">
                        <button
                          class="secondary"
                          onClick={async () => {
                            if (!confirm(`${cardLabel(p)} をこのスマホから削除しますか？（カードを読み取れば、また登録できます）`)) return;
                            await removePass(p.id);
                            reload();
                          }}
                        >
                          削除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
        <p class="muted small" style="margin-top:32px">
          登録カードは、なくさないよう家で保管してください。カードを他の人に見せたり、写真を撮らせたりしないでください（読み取ると、その人のスマホでも使えてしまいます）。
        </p>
      </main>
    </>
  );
}

render(<App />, document.getElementById("app")!);
