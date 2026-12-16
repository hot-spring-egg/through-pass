import qrcode from "qrcode-generator";

export function qrSvg(text: string, margin = 2): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin, scalable: true });
}
