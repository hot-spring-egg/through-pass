import manualHtml from "../manual/manual.html?raw";
import "../manual/manual.css";

// 説明書（管理職・教職員向け）。印刷の画面で「PDFに保存」を選ぶとPDFになる。
export function ManualTab() {
  return (
    <>
      <div class="row no-print" style="margin-bottom:12px">
        <button onClick={() => window.print()} data-testid="print-manual">
          印刷する・PDFに保存する
        </button>
        <span class="muted small">印刷の画面で、送信先（プリンター）を「PDFに保存」にするとPDFファイルになります。A4で印刷できます。</span>
      </div>
      <div data-testid="manual" dangerouslySetInnerHTML={{ __html: manualHtml }} />
    </>
  );
}
