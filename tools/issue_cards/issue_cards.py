#!/usr/bin/env python3
"""年度初めに配布する「登録カード」と、アプリに取り込むデータを一括で作成する。

使い方:
    # 1. 名簿CSV（番号だけ。氏名は入れない）から、カードと取込データを作成する
    python3 issue_cards.py issue roster.csv --year 2027 \
        --base-url https://pass.example.jp --school "○○小学校" \
        --expires 2027-04-30 --out output

    # 動作確認用：ダミーの名簿（約800人）を作る
    python3 issue_cards.py sample --children 800 --out sample_roster.csv

名簿CSV（UTF-8 / Excel の UTF-8 CSV 可）:
    年,組,番号,兄弟グループ
    3,2,15,A001
    1,4,8,A001
    5,1,3,

    兄弟グループ: 省略可（通常は空欄）。兄弟姉妹の結びつけは保護者がアプリで行う。
                  あらかじめ分かっている場合だけ、兄弟姉妹で同じ値を入れる。

出力（--out の下）:
    import/  アプリに取り込むCSV（登録コードはハッシュのみ。平文は含まない）
    print/   クラスごとの印刷用PDF（1ページ目が配布チェック表、以降1家族1ページ・6枠）

注意: print/ のPDFには登録コードの平文が入る。印刷したら削除すること。
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import os
import random
import secrets
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

from reportlab.graphics import renderPDF
from reportlab.graphics.barcode.qr import QrCodeWidget
from reportlab.graphics.shapes import Drawing
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

SLOTS_PER_FAMILY = 6

# 読み間違えやすい 0/O, 1/I/L を除いた31文字
CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
CODE_LENGTH = 12  # 31^12 ≒ 2^59
ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"

FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf",
    "/usr/share/fonts/truetype/fonts-japanese-gothic.ttf",
    "C:/Windows/Fonts/msgothic.ttc",
    "/System/Library/Fonts/ヒラギノ角ゴシック W4.ttc",
    "/Library/Fonts/Arial Unicode.ttf",
]


# ---------------------------------------------------------------- データ

@dataclass
class Child:
    grade: int
    klass: str
    number: int
    sibling_group: str
    family_id: str = ""

    @property
    def key(self) -> tuple:
        return (self.grade, class_sort_key(self.klass), self.number)

    @property
    def label(self) -> str:
        return f"{self.grade}年{class_label(self.klass)} {self.number}番"

    @property
    def short(self) -> str:
        return f"{self.grade}-{self.klass}-{self.number}"


@dataclass
class Slot:
    slot_id: str
    slot_no: int
    code: str  # 平文（PDFにだけ使う）


@dataclass
class Family:
    family_id: str
    children: list[Child]
    slots: list[Slot] = field(default_factory=list)

    @property
    def deliver_to(self) -> Child:
        """カードを受け取る児童（在校している最上級の子）。"""
        return max(self.children, key=lambda c: (c.grade, -class_sort_key(c.klass)[0], -c.number))


def class_sort_key(klass: str) -> tuple:
    return (0, int(klass), "") if klass.isdigit() else (1, 0, klass)


def class_label(klass: str) -> str:
    return f"{klass}組" if klass.isdigit() else klass


def random_id(prefix: str) -> str:
    return prefix + "".join(secrets.choice(ID_ALPHABET) for _ in range(16))


def new_code() -> str:
    raw = "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LENGTH))
    return "-".join(raw[i:i + 4] for i in range(0, CODE_LENGTH, 4))


def code_hash(code: str) -> str:
    normalized = code.replace("-", "").upper()
    return hashlib.sha256(normalized.encode()).hexdigest()


# ---------------------------------------------------------------- 名簿の読み込み

def read_roster(path: Path) -> list[Child]:
    children: list[Child] = []
    seen: dict[tuple, int] = {}
    errors: list[str] = []
    with path.open(encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        required = {"年", "組", "番号"}
        if not reader.fieldnames or not required <= set(reader.fieldnames):
            sys.exit(f"名簿CSVの1行目は「年,組,番号,兄弟グループ」にしてください（今: {reader.fieldnames}）")
        for line_no, row in enumerate(reader, start=2):
            g, k, n = (row.get("年") or "").strip(), (row.get("組") or "").strip(), (row.get("番号") or "").strip()
            sib = (row.get("兄弟グループ") or "").strip()
            if not (g or k or n):
                continue
            if not g.isdigit() or not 1 <= int(g) <= 6:
                errors.append(f"{line_no}行目: 年「{g}」が1〜6ではありません")
                continue
            if not k:
                errors.append(f"{line_no}行目: 組が空欄です")
                continue
            if not n.isdigit():
                errors.append(f"{line_no}行目: 番号「{n}」が数字ではありません")
                continue
            child = Child(int(g), k.removesuffix("組"), int(n), sib)
            if child.key in seen:
                errors.append(f"{line_no}行目: {child.label} が {seen[child.key]}行目と重複しています")
                continue
            seen[child.key] = line_no
            children.append(child)
    if errors:
        sys.exit("名簿CSVにエラーがあります:\n  " + "\n  ".join(errors))
    if not children:
        sys.exit("名簿CSVに児童がいません")
    return children


def build_families(children: list[Child]) -> list[Family]:
    groups: dict[str, list[Child]] = defaultdict(list)
    families: list[Family] = []
    for c in children:
        if c.sibling_group:
            groups[c.sibling_group].append(c)
        else:
            families.append(Family(random_id("f_"), [c]))
    for members in groups.values():
        families.append(Family(random_id("f_"), members))
    for fam in families:
        for c in fam.children:
            c.family_id = fam.family_id
        fam.slots = [Slot(random_id("s_"), i, new_code()) for i in range(1, SLOTS_PER_FAMILY + 1)]
    families.sort(key=lambda f: f.deliver_to.key)
    return families


# ---------------------------------------------------------------- 取込用CSV

def write_import(families: list[Family], year: int, expires: str, out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)

    def write(name: str, header: list[str], rows: list[list]) -> None:
        with (out / name).open("w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(header)
            w.writerows(rows)

    write("families.csv", ["id", "needs_check"], [[f.family_id, 0] for f in families])
    write("children.csv", ["family_id", "school_year", "grade", "class", "number"],
          [[f.family_id, year, c.grade, c.klass, c.number]
           for f in families for c in sorted(f.children, key=lambda c: c.key)])
    write("guardian_slots.csv", ["id", "family_id", "slot_no", "public_key", "status"],
          [[s.slot_id, f.family_id, s.slot_no, "", "unregistered"] for f in families for s in f.slots])
    write("invite_codes.csv", ["code_hash", "slot_id", "expires_at", "used_at"],
          [[code_hash(s.code), s.slot_id, f"{expires}T23:59:59+09:00", ""] for f in families for s in f.slots])


# ---------------------------------------------------------------- PDF

def register_font(font_path: str | None) -> str:
    paths = [font_path] if font_path else FONT_CANDIDATES
    for p in paths:
        if p and os.path.exists(p):
            try:
                pdfmetrics.registerFont(TTFont("JP", p, subfontIndex=0))
                return "JP"
            except Exception as e:  # noqa: BLE001
                if font_path:
                    sys.exit(f"フォントを読み込めません: {p} ({e})")
    if font_path:
        sys.exit(f"フォントが見つかりません: {font_path}")
    # 見つからない場合は埋め込みなしの標準日本語フォント（表示は閲覧ソフト依存）
    pdfmetrics.registerFont(UnicodeCIDFont("HeiseiKakuGo-W5"))
    print("注意: 日本語フォントが見つからないため、埋め込みなしのフォントを使います（--font で指定可）", file=sys.stderr)
    return "HeiseiKakuGo-W5"


PAGE_W, PAGE_H = A4
CARD_W, CARD_H = PAGE_W / 2, PAGE_H / 3


def draw_qr(c: canvas.Canvas, data: str, x: float, y: float, size: float) -> None:
    widget = QrCodeWidget(data, barLevel="M")
    x1, y1, x2, y2 = widget.getBounds()
    d = Drawing(size, size, transform=[size / (x2 - x1), 0, 0, size / (y2 - y1), 0, 0])
    d.add(widget)
    renderPDF.draw(d, c, x, y)


def draw_card(c: canvas.Canvas, font: str, fam: Family, slot: Slot, col: int, row: int,
              school: str, base_url: str, expires: str, year: int) -> None:
    x0 = col * CARD_W
    y0 = PAGE_H - (row + 1) * CARD_H
    pad = 7 * mm
    top = y0 + CARD_H - pad
    child = fam.deliver_to

    c.setFont(font, 10.5)
    c.drawString(x0 + pad, top - 10, f"{school}  来校パス 登録カード")
    c.setFont(font, 7.5)
    c.drawRightString(x0 + CARD_W - pad, top - 10, f"{year}年度")
    c.setLineWidth(0.6)
    c.line(x0 + pad, top - 15, x0 + CARD_W - pad, top - 15)

    qr_size = 44 * mm
    qr_y = top - 19 - qr_size
    draw_qr(c, f"{base_url.rstrip('/')}/join#{slot.code}", x0 + pad - 2 * mm, qr_y, qr_size)

    tx = x0 + pad + qr_size + 1 * mm
    c.setFont(font, 13)
    c.drawString(tx, top - 40, child.label)
    c.setFont(font, 20)
    c.drawString(tx, top - 70, f"家族 {slot.slot_no}")
    others = [o for o in sorted(fam.children, key=lambda o: o.key, reverse=True) if o is not child]
    if others:
        c.setFont(font, 7)
        c.drawString(tx, top - 84, "兄弟姉妹: " + "、".join(o.label for o in others))
    c.setFont(font, 7.5)
    c.drawString(tx, top - 104, "登録コード")
    c.setFont("Courier-Bold", 13)
    c.drawString(tx, top - 119, slot.code)
    c.setFont(font, 7.5)
    c.drawString(tx, top - 136, f"有効期限: {expires.replace('-', '/')}")

    notes = [
        "・スマホのカメラでQRを読み取り、Safari または Chrome で開いてください",
        "  （LINEなどのアプリ内では開かないでください）",
        "・登録が終わったら「ホーム画面に追加」をしてください",
        "・このカード1枚につき、スマホ1台だけ登録できます",
        "・機種変更の前に、古いスマホのアプリで引き継ぎをしてください",
        "・兄弟姉妹がいる場合、下の子のカードは登録せずに、上の子のカードで",
        "  登録したアプリの「兄弟姉妹を追加」で読み取ってください",
        "・このカードは他人に渡さず、使い終わったら破棄してください",
    ]
    c.setFont(font, 7.3)
    ny = qr_y - 11
    for line in notes:
        c.drawString(x0 + pad, ny, line)
        ny -= 10.5


def draw_cut_lines(c: canvas.Canvas) -> None:
    c.saveState()
    c.setDash(3, 3)
    c.setLineWidth(0.3)
    c.setStrokeGray(0.55)
    c.line(CARD_W, 0, CARD_W, PAGE_H)
    for r in (1, 2):
        c.line(0, r * CARD_H, PAGE_W, r * CARD_H)
    c.restoreState()


def draw_checklist(c: canvas.Canvas, font: str, grade: int, klass: str, year: int,
                   delivered: list[Family], via_sibling: list[tuple[Child, Child]], class_size: int) -> None:
    title = f"{grade}年{class_label(klass)}  登録カード 配布チェック表（{year}年度）"
    margin = 18 * mm
    y = PAGE_H - margin
    c.setFont(font, 14)
    c.drawString(margin, y, title)
    y -= 20
    c.setFont(font, 9)
    c.drawString(margin, y, f"このクラスの児童: {class_size}人　/　このクラスで配る家族: {len(delivered)}家族"
                            f"（1家族6枚・{len(delivered) * SLOTS_PER_FAMILY}枚）")
    y -= 13
    if any(len(f.children) > 1 for f in delivered) or via_sibling:
        c.drawString(margin, y, "兄弟グループが入力された家族には、在校している最上級の子に配ります。")
    else:
        c.drawString(margin, y, "児童1人につき1ページ（6枚）を配ります。兄弟姉妹の結びつけは保護者がアプリで行います。")
    y -= 22

    col_x = [margin, margin + 22 * mm, margin + 120 * mm]
    row_h = 15
    rows: list[tuple[str, str, bool]] = []
    for fam in delivered:
        ch = fam.deliver_to
        others = [o for o in sorted(fam.children, key=lambda o: o.key, reverse=True) if o is not ch]
        rows.append((f"{ch.number}番", "兄弟姉妹: " + "、".join(o.label for o in others) if others else "", True))
    for ch, deliver in via_sibling:
        rows.append((f"{ch.number}番", f"→ {deliver.label} で配布（このクラスでは配らない）", False))
    rows.sort(key=lambda r: int(r[0].removesuffix("番")))

    def header(yy: float) -> float:
        c.setFont(font, 9)
        c.drawString(col_x[0], yy, "番号")
        c.drawString(col_x[1], yy, "備考")
        c.drawString(col_x[2], yy, "配布")
        c.line(margin, yy - 4, PAGE_W - margin, yy - 4)
        return yy - row_h

    y = header(y)
    for num, note, has_box in rows:
        if y < margin:
            c.showPage()
            y = header(PAGE_H - margin)
        c.setFont(font, 9.5)
        c.drawString(col_x[0], y, num)
        c.setFont(font, 8)
        c.drawString(col_x[1], y, note)
        if has_box:
            c.rect(col_x[2] + 2, y - 2, 9, 9)
        y -= row_h
    c.showPage()


def write_pdfs(families: list[Family], children: list[Child], font: str, out: Path,
               school: str, base_url: str, expires: str, year: int) -> list[Path]:
    out.mkdir(parents=True, exist_ok=True)
    by_class: dict[tuple, list[Family]] = defaultdict(list)
    for fam in families:
        d = fam.deliver_to
        by_class[(d.grade, d.klass)].append(fam)
    class_children: dict[tuple, list[Child]] = defaultdict(list)
    for ch in children:
        class_children[(ch.grade, ch.klass)].append(ch)

    paths = []
    for (grade, klass) in sorted(class_children, key=lambda k: (k[0], class_sort_key(k[1]))):
        delivered = sorted(by_class.get((grade, klass), []), key=lambda f: f.deliver_to.number)
        fam_by_id = {f.family_id: f for f in families}
        via = []
        for ch in class_children[(grade, klass)]:
            d = fam_by_id[ch.family_id].deliver_to
            if d is not ch:
                via.append((ch, d))
        path = out / f"登録カード_{grade}年{class_label(klass)}.pdf"
        c = canvas.Canvas(str(path), pagesize=A4)
        c.setTitle(f"登録カード {grade}年{class_label(klass)}")
        draw_checklist(c, font, grade, klass, year, delivered, via, len(class_children[(grade, klass)]))
        for fam in delivered:
            for i, slot in enumerate(fam.slots):
                draw_card(c, font, fam, slot, i % 2, i // 2, school, base_url, expires, year)
            draw_cut_lines(c)
            c.showPage()
        c.save()
        paths.append(path)
    return paths


# ---------------------------------------------------------------- サンプル名簿

def make_sample(n_children: int, classes_per_grade: int, sibling_rate: float, seed: int, out: Path) -> None:
    rng = random.Random(seed)
    per_grade = [n_children // 6 + (1 if g < n_children % 6 else 0) for g in range(6)]
    kids = []
    for g, total in enumerate(per_grade, start=1):
        for k in range(1, classes_per_grade + 1):
            size = total // classes_per_grade + (1 if k <= total % classes_per_grade else 0)
            kids += [[g, k, n, ""] for n in range(1, size + 1)]
    pool = kids[:]
    rng.shuffle(pool)
    group_no = 0
    target = int(len(kids) * sibling_rate)
    used = 0
    while used + 2 <= target and len(pool) >= 3:
        size = 3 if rng.random() < 0.15 else 2
        members = []
        grades: set[int] = set()
        for kid in list(pool):
            if kid[0] not in grades:
                members.append(kid)
                grades.add(kid[0])
                pool.remove(kid)
            if len(members) == size:
                break
        group_no += 1
        for kid in members:
            kid[3] = f"G{group_no:03d}"
        used += len(members)
    with out.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["年", "組", "番号", "兄弟グループ"])
        w.writerows(kids)
    print(f"ダミー名簿を作成しました: {out}（児童 {len(kids)}人、兄弟グループ {group_no}組）")


# ---------------------------------------------------------------- main

def main() -> None:
    p = argparse.ArgumentParser(description="登録カードと取込データを一括作成する")
    sub = p.add_subparsers(dest="cmd", required=True)

    pi = sub.add_parser("issue", help="名簿CSVから登録カードPDFと取込CSVを作る")
    pi.add_argument("roster", type=Path)
    pi.add_argument("--year", type=int, required=True, help="年度（例: 2027）")
    pi.add_argument("--base-url", required=True, help="アプリのURL（例: https://pass.example.jp）")
    pi.add_argument("--school", default="○○小学校")
    pi.add_argument("--expires", required=True, help="登録コードの有効期限（YYYY-MM-DD）")
    pi.add_argument("--out", type=Path, default=Path("output"))
    pi.add_argument("--font", help="日本語TrueTypeフォントのパス（省略時は自動検出）")

    ps = sub.add_parser("sample", help="動作確認用のダミー名簿を作る")
    ps.add_argument("--children", type=int, default=800)
    ps.add_argument("--classes", type=int, default=4, help="1学年あたりの学級数")
    ps.add_argument("--sibling-rate", type=float, default=0.0, help="兄弟姉妹がいる児童の割合")
    ps.add_argument("--seed", type=int, default=1)
    ps.add_argument("--out", type=Path, default=Path("sample_roster.csv"))

    a = p.parse_args()
    if a.cmd == "sample":
        make_sample(a.children, a.classes, a.sibling_rate, a.seed, a.out)
        return

    try:
        date.fromisoformat(a.expires)
    except ValueError:
        sys.exit("--expires は YYYY-MM-DD 形式で指定してください")
    if not a.base_url.startswith("https://"):
        sys.exit("--base-url は https:// から始まるURLにしてください")

    children = read_roster(a.roster)
    families = build_families(children)
    font = register_font(a.font)
    out = a.out / str(a.year)
    write_import(families, a.year, a.expires, out / "import")
    pdfs = write_pdfs(families, children, font, out / "print", a.school, a.base_url, a.expires, a.year)

    n_slots = len(families) * SLOTS_PER_FAMILY
    print(f"児童 {len(children)}人 / 家族 {len(families)} / 家族枠・登録コード {n_slots}件")
    print(f"取込用CSV: {out / 'import'}")
    print(f"印刷用PDF: {out / 'print'}（{len(pdfs)}クラス分、計 {len(families) + len(pdfs)}ページ以上）")
    print("注意: 印刷用PDFには登録コードの平文が入っています。印刷が終わったら削除してください。")


if __name__ == "__main__":
    main()
