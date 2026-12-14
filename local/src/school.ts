// 学校ごとの設定。変えたら公開し直す（ファイルを置き直す）。

/** 学校名（カードと画面に出る） */
export const SCHOOL_NAME = "○○小学校";

/** 学年（1〜6年） */
export const GRADES = [1, 2, 3, 4, 5, 6] as const;

/** 各学年のクラス数（1組〜4組） */
export const CLASSES_PER_GRADE = 4;

/** 1クラスの出席番号の上限（1番〜40番） */
export const MAX_NUMBER = 40;

/** 1人の子につき登録できる保護者の数（カードの枚数） */
export const GUARDIANS_PER_CHILD = 6;

/**
 * 学校の公開鍵。管理画面で「学校の鍵」を作ると表示される文字列をここに入れる。
 * 公開鍵は秘密ではない（カードの署名を確かめるためのもの）。秘密鍵（鍵ファイル）は絶対にここに入れない。
 * テストでは VITE_SCHOOL_PUBLIC_KEY で差し替える。
 */
export const SCHOOL_PUBLIC_KEY: string = import.meta.env?.VITE_SCHOOL_PUBLIC_KEY || "";

/** 前年度のカードを使える最後の日（新しいカードを配り終えるまで。月-日） */
export const PREVIOUS_YEAR_CARD_UNTIL = "04-30";
