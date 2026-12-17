# 手動ジョブを起点とする自動起動

Cloud Shell の常駐監視を使わず、GitHub Actions の Runner pilot を手動実行したときに VM を用意します。マネージャーの配備先は us-central1、VM は us-central1-a です。既存の単発版と同時には動かさないでください。

## 仕組みと制限

1. Cloud Run の /github で GitHub の署名を照合し、指定した非公開リポジトリの pilot ジョブを受け付けます。Cloud Tasks には識別子と時刻だけを渡します。別の鍵で /task を認証します。
2. ジョブIDとイベント種別からタスク名を決め、キューで重複を抑えます。GitHub App で状態、実行元、既定ブランチの最新コミット、実行回数とラベルを検証します。対象は runner-pilot.yml と runner-check.yml の workflow_dispatch のみです。
3. 1ゾーン、標準1台（設定で2台）を想定し、キューの配信を直列化します。ジョブごとに同じVM名を使用し、上限に達していれば再試行します。厳密な分散ロックや課金上限ではありません。同時実行を避けてください。
4. 実行開始の通知は任意です。完了時は管理ラベルを確認して削除を要求します。通知欠落や処理障害に備え、VMとブートディスクは30分で自動削除する設定です。常設の回収用Schedulerは不要です。

## 初回準備

対象リポジトリには親ディレクトリの runner-pilot.yml を配置します。全ワークフローと書き込み者を信頼できる非公開リポジトリだけで使ってください。ランナーラベルはアクセス制御の境界ではありません。

[GitHub App 作成画面](https://github.com/settings/apps/new) で所有者専用の新しい App を作ります。Homepage URL は管理ツールのリポジトリURLを指定できます。Webhook はいったん無効にします。Repository permissions は Actions と Contents を Read-only、Administration を Read and write にします。Metadata は自動付与です。OAuth コールバックは不要です。App ID を控え、秘密鍵を生成し、対象の1リポジトリだけにインストールします。

GCP の専用プロジェクトを使用してください。VM作成・削除・メタデータ操作を含むカスタムロールをプロジェクト単位で付与します。機密性の高い既存VMとは分離してください。既定ネットワーク、外向きHTTPSと外部IPが必要です。デプロイにはAPI有効化、IAM変更、Cloud Runソースビルド、公開エンドポイント作成等の権限が必要です。ビルド用アカウントには Cloud Run Builder 相当の権限が必要です。既存の sarm 関連リソースがあるプロジェクトでは名前の衝突を確認してください。

Cloud Shell に秘密鍵をアップロードし、リポジトリ外の場所を指定します。シェルのトレースは無効にしてください。作業はリポジトリのルートで行います。

~~~bash
export PROJECT=your-project-id TARGET=owner/private-repository
export APP_ID=123456 PEM="$HOME/your-app.pem"
export STOP_AT="$(date -u -d '+2 hours' +%FT%TZ)"
export HOOK_FILE="$HOME/.sarm-hook"
umask 077
chmod 600 "$PEM"
if [ ! -e "$HOOK_FILE" ]; then openssl rand -hex 32 | tr -d '\n' > "$HOOK_FILE"; fi
bash auto/deploy.sh
~~~

API、サービスアカウント、IAM、Secret Manager、Cloud Tasks、Cloud Run を設定します。ソースビルドに送るファイルは Dockerfile、service.mjs、boot.sh のみです。既存鍵は再配備時に上書きしません。ランナー起動は毎回無効で配備されます。ビルド、イメージ保管、秘密情報、ログ、HTTPリクエストなどに料金が生じ得ます。

## 接続と起動

GitHub App の設定で Webhook を有効にし、表示された /github で終わる URL と HOOK_FILE の中身を Secret に指定します。秘密はローカルでのみ確認し、画面共有やチャットに出さないでください。Subscribe to events で Workflow job を選び保存します。Advanced の Recent Deliveries で ping の 204 を確認します。ping は署名の確認だけで、実際の起動を保証しません。

設定を確認した後に、以下でVM作成を許可します。期限は起動の許可期限で、残り30分以内には新規作成しません。

~~~bash
gcloud run services update sarm --project="$PROJECT" --region=us-central1 --update-env-vars=ENABLED=true
~~~

対象リポジトリで Runner pilot を既定ブランチから1回実行します。Cloud Run のログ、GitHub Actions のランナー名、ジョブ完了後のVM・ディスク消滅を照合してください。ログの create-requested は作成要求の受理のみを意味します。在庫切れ等の非同期エラーは Compute Engine のオペレーションで確認します。ジョブが開始しない場合はキャンセルし、オフラインの登録と残存リソースを確認してください。GitHubからの配信失敗は Advanced から再送できます。キュー再試行は有限です。

~~~bash
gcloud run services logs read sarm --region=us-central1 --project="$PROJECT" --limit=20
gcloud compute instances list --project="$PROJECT" --filter=labels.purpose=sarm-auto
gcloud compute disks list --project="$PROJECT"
~~~

## Discord（任意）

配備後に bash auto/discord.sh を実行し、Discord チャンネルの Webhook URL を非表示プロンプトに貼り付けます。Secret Manager の sarm-discord を Cloud Run の DISCORD_WEBHOOK_URL に割り当てます。URLはVMやCloud Tasksに渡しません。標準形式の discord.com URL に対応します。

in_progress を受け、GitHub API 上のランナー名が一致した場合にジョブ開始とランナー名だけを送信します。API応答や認証情報、リポジトリ名、ジョブの出力は送りません。通知失敗はジョブを中断せず、通知の再送保証はありません。bash auto/discord.sh off で連携を解除できます。古いバージョンの秘密は別途無効化してください。

## 停止

~~~bash
gcloud run services update sarm --project="$PROJECT" --region=us-central1 --update-env-vars=ENABLED=false
~~~

既存VMの完了処理は継続します。完全撤去時は完了確認後に App の Webhook とインストールを解除し、Cloud Run サービス、キュー、専用の鍵、IAM、ビルドイメージを確認のうえ削除してください。期限だけではこれらは削除されません。

## テスト

Node.js 24 で node --test auto/test.mjs を実行します。外部APIはモックで検証します。

## リポジトリ単位の Webhook を使用する場合

App 側の Webhook を無効のままにして、対象リポジトリから直接 workflow_job を購読できます。GitHub App のインストールと権限は従来どおり必要です。両方式の同時使用は避けてください。Cloud Run にこの版を配備した後、対象リポジトリの管理者として gh にログインして実行します。

~~~bash
python3 auto/configure_hook.py --repository-hook --app-id "$APP_ID" --slug "$APP_SLUG" \
  --project "$PROJECT" --repo "$TARGET" --key "$PEM" --apply
~~~

APP_SLUG は GitHub App の登録URL末尾の名前です。--apply を省くと設定を書き込みません。初回は作成、再実行時は同一URLで workflow_job のみを購読するフックの署名鍵と設定を更新します。対象リポジトリの Settings → Webhooks で ping の HTTP 204 を確認してください。App の購読が False でも問題ありません。リポジトリの配信に installation が含まれない場合は、App の JWT で対象リポジトリのインストールIDを取得します。

## Node.js の並列チェック

信頼する非公開 npm プロジェクトだけで使用します。既定ブランチの .github/workflows/runner-check.yml にルートの runner-check.yml を配置します。npm ci と npm run check が実際に動きます。依存関係を含む任意のビルドコードがVMにアクセスできる点に注意してください。外部PRには使わないでください。

既存の単一リポジトリ版は、実行中のジョブがないときに PROJECT を指定して bash auto/upgrade.sh で更新できます。既存の有効化状態、期限、秘密参照を引き継ぎ、同時起動目標を2台にします。対象の Actions から Runner check を既定ブランチで1回手動実行します。Node 24 と26で個別のラベルと別のVMが使用されます。最大稼働時間は各30分です。待機ジョブが多い場合は再試行切れが起こり得ます。終了後は両VMとディスクの削除を確認してください。

新規配備では MAX_RUNNERS=2 が任意指定です。複数リポジトリを許可する場合は TARGET='owner/one;owner/two' と指定します。GitHub App を各対象にインストールし、リポジトリ方式の場合は configure_hook.py の --repo に1件ずつ渡してください。全対象で同じ管理者、鍵、ネットワーク、起動枠を共有するため、信頼境界が異なる組織では配備を分けてください。対象を除外する前にジョブを終了させます。

## 月間起動枠と回収

現行版への更新には bash auto/upgrade.sh を使用します。更新後の新しいVM作成要求では3分、10分、20分後に再確認タスクを登録します。完了通知が届かなくても GitHub API が完了を返した時点で該当ジョブの管理ラベル付きVMを削除します。実行中や待機中のジョブは削除しません。API障害や起動不能に備え、30分の自動削除を併用します。

月間の起動回数制限は任意です。更新が成功した後、実行中・待機中のジョブがない状態で次を実行してください。

~~~bash
export MONTHLY_STARTS=20
bash auto/budget.sh
~~~

- 日本時間の暦月ごとに1〜999回を設定できます。全対象リポジトリで共有し、Node 24 と26の実行は合計2枠です。20枠なら新規VMの設定稼働時間は合計最大10時間相当です。設定前の起動、他のVM、関連サービス、削除遅延は含みません。金額の上限ではありません。
- 専用の非公開 Cloud Storage バケットに月と連番を使って作成時のみ書き込めるオブジェクトを保存します。実行用サービスアカウントには一覧・閲覧・新規作成を許可します。オブジェクトを削除すると枠が復活するため運用中は削除しないでください。保管・操作には料金が生じ得ます。
- 起動要求の前に枠を確保するため、失敗や再試行も消費する場合があります。枠が尽きるとログに launch-limit を記録し、登録・VM作成を行いません。GitHubの待機ジョブは手動キャンセルしてください。台帳へのアクセス失敗時も起動しません。
- 期限や既存の予算監視を変更しません。取り外す場合は先に自動起動を無効化し、Cloud Run の LEDGER_BUCKET と MONTHLY_STARTS を両方解除してください。台帳は別途削除するまで残ります。
