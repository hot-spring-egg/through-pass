# 来校パス アプリ（Cloudflare Workers ＋ D1 ＋ PWA）

設計は `../docs/design.md` を参照してください。

| 画面 | URL | 使う人 |
|---|---|---|
| 来校パス（QR表示） | `/` | 保護者 |
| 端末の登録 | `/join#登録コード`（登録カードのQR）、`/join#i=…`（家族の追加）、`/join#t=…`（機種変更） | 保護者 |
| 職員ログイン・初期設定・招待の受け入れ | `/staff` | 職員 |
| 受付（QR読み取り） | `/scan` | 受付・管理者 |
| 管理画面 | `/admin` | 管理者・システム管理者 |

## できること（このバージョン）

- 保護者：登録カードのQRから端末を登録（端末内で取り出し不可の鍵を作成）、当日の行事のQRを表示（30秒ごとに更新、端末の鍵で署名）
- 受付：カメラでQRを読み取り、判定（✅／⚠／❌）。⚠ は「許可して記録」できる。入場／退場の切り替え、時間枠ごとの入場数・校内人数・退場時刻超過
- 管理：行事の作成（区分テンプレート、学年・学級ごとの時間枠、タイムライン表示）、登録カードのデータ取込、家族枠の確認・無効化・要確認、職員アカウントの招待・停止、操作ログ、入校記録CSV
- 保護者の「家族」タブ：家族枠の一覧と解除、家族の追加（登録済みのスマホが出す10分間有効のQR）、機種変更の引き継ぎ（古いスマホで承認、30日に1回まで）、兄弟姉妹の結びつけ（下の子の未使用の登録カードを読み取る）。管理画面の「家族枠」で結びつけの取り消しができる
- 事前申込：申込が必要な行事は、保護者が「参加する／しない」と人数を選ぶ（締切まで変更可）。受付では未申込・不参加・申込人数超過を ⚠ にする。管理画面に学級ごとの申込状況と申込一覧CSV
- 年度更新：進級名簿CSV（旧年,旧組,旧番号,新年,新組,新番号）の確認（誤りは行番号付き）→ 確定（4月1日に反映、それまでは取り消し可）。新1年生・転入生は1人1家族で作る
- 年度初めの手続き：学年ごとの開始日（始業式・入学式）と締切を設定。保護者のアプリの最上部に案内が出て、番号の確認 → 兄弟姉妹の追加（入学式の後に追加する、も選べる）→ 家族枠の確認 → 完了。管理画面に学級ごとの完了率、未完了の家族の一覧（番号だけ）と保護者へのお知らせの印刷
- 初年度の開始：名簿CSV（年,組,番号,兄弟グループ。氏名なし）から家族と家族枠を作る
- 登録カードの発行：カードが必要な家族を学級ごとに選び、登録コードを**ブラウザの中で**作って印刷（1家族1ページ・6枚、配布チェック表つき）。サーバーにはハッシュだけを送る。家族枠の画面から再発行
- プッシュ通知（保護者が許可した場合だけ）：登録の最後とホーム画面で許可をたずねる。年度初めの手続きの開始日・入学式の日・締切前（既定は7日前と2日前）に、未完了の家族へ共通の文面だけを送る（番号や名前は入れない）。送る時刻と締切前の日は「年度初めの手続き」で変更でき、送った通知（日付・種類・台数）も確認できる
- オフライン受付：受付画面を開くと、今日の行事の判定用データ（対象の家族の番号・家族枠の公開鍵・申込・その時点の入退校記録）を取り込み、5分ごとに取り直す。通信できない・遅いときは端末の中で判定し、記録は端末に保存して通信が戻ったら自動で送る（サーバーでQRの署名と時刻を確かめ直し、同じ記録は二重に反映しない）。受付画面は圏外でも開き直せる。ログアウトすると判定用データは消える（送っていない記録は残す）
- 保護者のスマホが圏外のとき：今日読み込んだ内容でQRを表示する（QRはスマホの鍵で作るため通信は不要）
- 職員はパスキーでログイン（パスワードなし）。30分操作がないと自動ログアウト。取込・無効化・要確認・職員の発行や停止の前に、もう一度本人確認

## ローカルで動かす

```bash
npm install
echo 'SETUP_TOKEN=local-setup-token' > .dev.vars   # 初期設定の合言葉（12文字以上）
npm run vapid >> .dev.vars   # プッシュ通知の鍵（通知を試さないなら不要）。.dev.vars はコミットしない
npm run db:migrate:local
npm run dev        # http://localhost:8787
```

1. `http://localhost:8787/staff` で合言葉を入力し、最初のシステム管理者のパスキーを登録する
2. 管理画面の「取込」→「名簿から始める」で名簿CSVを登録し、「カード発行」で登録カードを印刷する（`tools/issue_cards` の出力を取り込むこともできる）
3. 「行事」で今日の行事を作り、状態を「公開」にする
4. 登録カードのQR（`/join#登録コード`）をスマホで開いて登録すると、`/` にQRが出る
5. 「職員」で受付アカウントを招待し、受付端末で `/scan` を開いて読み取る

画面を直したときは `npm run build` をやり直してください（`npm run build:watch` を別のターミナルで動かしておくと自動でビルドされます）。

## テスト

```bash
npm test            # 判定ロジック・QR署名・時刻の単体テスト
npm run typecheck
```

### 通しテスト（ブラウザ）

初期設定 → 取込 → 行事作成 → 受付の招待 → 保護者の登録 → QR表示 → 受付のカメラで読み取り → 入校状況 → 本人確認の再要求 → 家族枠の無効化 → 操作ログ、を Chromium で通して確認します。パスキーは仮想認証器、カメラは QR を映した動画ファイルで代用します（`ffmpeg` と Python の `pdfplumber` が必要）。

```bash
rm -rf .wrangler/state && npm run db:migrate:local
npm run dev &                      # 別のターミナルでも可
./e2e/prepare.sh                   # テスト用の登録カードを作る（/tmp/through-pass-e2e）
node e2e/full-flow.cjs             # app/ で実行する
# 家族の機能（兄弟姉妹の結びつけ・家族の追加・機種変更・枠の解除・結びつけの取り消し）
rm -rf .wrangler/state && npm run db:migrate:local   # dev を再起動してから
./e2e/prepare.sh && node e2e/family.cjs
# 事前申込
rm -rf .wrangler/state && npm run db:migrate:local   # dev を再起動してから
node e2e/rsvp.cjs
# 年度更新と年度初めの手続き（前年度のデータを作ってから）
rm -rf .wrangler/state && npm run db:migrate:local   # dev を再起動してから
E2E_YEAR=<前年度> E2E_EXPIRES=<今年度+1>-04-30 ./e2e/prepare.sh && node e2e/renewal.cjs
# 初年度を管理画面だけで始める（名簿 → カード発行 → 登録）
rm -rf .wrangler/state && npm run db:migrate:local   # dev を再起動してから
node e2e/cards.cjs
# プッシュ通知（購読 → 定期処理で通知を作成 → 送信処理）。.dev.vars に `npm run vapid` の出力が必要
rm -rf .wrangler/state && npm run db:migrate:local
npx wrangler dev --test-scheduled &   # 定期処理を /cdn-cgi/handler/scheduled で呼べるようにする
node e2e/push.cjs
# オフライン受付（圏外で受付画面を開き直す → 端末で判定・記録 → 通信が戻ったら送信）と、保護者の圏外でのQR表示
rm -rf .wrangler/state && npm run db:migrate:local   # dev を再起動してから
node e2e/offline.cjs
```

push.cjs は外部の通知サービスには送りません（宛先をダミーにして、送らずに宛先が消えることを確かめます）。

## 本番環境に公開する

```bash
npx wrangler d1 create through-pass          # 出力された database_id を wrangler.jsonc に書く
npm run db:migrate:remote
npx wrangler secret put SETUP_TOKEN          # 初期設定の合言葉（初期設定が終わったら削除してよい）
npm run vapid                                # プッシュ通知の鍵を作る（下を参照）
npx wrangler secret put VAPID_PRIVATE_KEY    # 出力の VAPID_PRIVATE_KEY の値
npm run deploy
```

- `wrangler.jsonc` の `SCHOOL_NAME` に学校名を入れてください。
- 管理画面を学校のネットワークからだけ開けるようにする場合は、`ADMIN_ALLOWED_IPS` に接続元のIPアドレスをカンマ区切りで入れてください。
- 5分ごとに定期処理が動きます（`wrangler.jsonc` の `triggers`）。年度更新の4月1日の反映、年度初めの手続きの通知の作成と送信を行います。
- プッシュ通知：`npm run vapid` の出力のうち、`VAPID_PUBLIC_KEY` を `wrangler.jsonc` の `vars` に、`VAPID_PRIVATE_KEY` を `wrangler secret put` で設定し、`VAPID_SUBJECT` に学校の問い合わせ先のURL（`https://…`）または `mailto:` を入れてください。鍵がないときは通知の機能が出ないだけで、ほかは動きます。**鍵は一度決めたら変えない**でください（変えると、それまでの購読がすべて使えなくなります）。秘密鍵はリポジトリに入れないでください。
- 通知の宛先は、ブラウザの通知サービス（Google・Mozilla・Apple・Microsoft）のURLだけを受け付けます。
- 800人規模の取込や年度更新では、1回の操作で数百の文を実行します。Cloudflare の無料プランは1回あたりの上限が小さいため、**Workers の有料プラン**で動かしてください。
- 独自ドメインを使う場合は、**登録カードを印刷する前に**決めてください（カードのQRにURLが入り、パスキーもドメインに結びつくため）。

## 構成

```
src/shared/   サーバーと画面で共通（判定ロジック、QRの形式と署名、時刻）
src/worker/   API（Hono）
src/client/   画面（Preact）
migrations/   D1 のテーブル定義
public/       PWA のマニフェスト・Service Worker・アイコン
e2e/          通しテスト
```
