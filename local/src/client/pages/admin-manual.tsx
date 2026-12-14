import { useState } from "preact/hooks";
import staffHtml from "../manual/manual.html?raw";
import parentHtml from "../manual/parent.html?raw";
import "../manual/manual.css";
import shotCard from "../manual/img/card.png";
import shotRegistered from "../manual/img/registered.png";
import shotPass from "../manual/img/pass.png";

// 保護者向けの案内に入れる、実際のアプリの画面（見本のデータ。scripts/manual-shots.cjs で撮り直せる）
const SHOTS: Record<string, string> = { card: shotCard, registered: shotRegistered, pass: shotPass };
const withShots = (html: string) => html.replace(/\{\{shot:(\w+)\}\}/g, (_, k: string) => SHOTS[k] ?? "");

// 説明書（教職員向け・保護者向け）。印刷の画面で「PDFに保存」を選ぶとPDFになる。
const DOCS = {
  staff: { label: "教職員向け（管理職・担当者・受付）", html: staffHtml },
  parent: { label: "保護者向け（配布用）", html: withShots(parentHtml) },
};

export function ManualTab() {
  const [doc, setDoc] = useState<keyof typeof DOCS>("staff");
  return (
    <>
      <div class="tabs no-print" style="margin-bottom:8px">
        {(Object.keys(DOCS) as (keyof typeof DOCS)[]).map((k) => (
          <button class={doc === k ? "active" : ""} onClick={() => setDoc(k)} data-testid={`manual-${k}`}>
            {DOCS[k].label}
          </button>
        ))}
      </div>
      <div class="row no-print" style="margin-bottom:12px">
        <button onClick={() => window.print()} data-testid="print-manual">
          印刷する・PDFに保存する
        </button>
        <span class="muted small">表示している説明書を印刷します。印刷の画面で、送信先（プリンター）を「PDFに保存」にするとPDFファイルになります。A4で印刷できます。</span>
      </div>
      <div data-testid="manual" dangerouslySetInnerHTML={{ __html: DOCS[doc].html }} />
    </>
  );
}
