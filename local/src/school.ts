// 学年・組・出席番号の設定。変えたら公開し直す（ファイルを置き直す）。
// 学校名と学校の公開鍵はコードに入れない（学校名は管理用パソコンにだけ保存し、公開鍵は受付の端末が行事設定から登録する）。

/** 学年（1〜6年） */
export const GRADES = [1, 2, 3, 4, 5, 6] as const;

/** 各学年のクラス数（1組〜4組） */
export const CLASSES_PER_GRADE = 4;

/** 1クラスの出席番号の上限（1番〜40番） */
export const MAX_NUMBER = 40;

/** 1人の子につき、ふつうに配るカードの枚数（保護者1〜6） */
export const GUARDIANS_PER_CHILD = 6;

/** 保護者が多い家庭に追加で発行できる番号の上限（保護者7〜12は、必要な家庭だけに「1人分を発行する」で作る） */
export const MAX_GUARDIANS_PER_CHILD = 12;

/** 前年度のカードを使える最後の日（新しいカードを配り終えるまで。月-日） */
export const PREVIOUS_YEAR_CARD_UNTIL = "04-30";
