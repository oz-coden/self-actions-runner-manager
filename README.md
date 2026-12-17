# self-actions-runner-manager

[Webhook 自動起動版の設定](auto/README.md) — Cloud Run と Cloud Tasks を使用。Discord の開始通知は任意です。以下は端末で監視する単発版です。

GitHub Actions の手動ジョブを検出し、使い捨てのセルフホストランナーを1台だけ起動する Python 製の試作ツールです。管理用コードと実行先を分け、実行先には信頼できる管理者だけが書き込める非公開リポジトリを使用します。

## 動作

- runner.py が GitHub API を10秒間隔で最大60回照会します。待機中はマネージャーを実行する端末だけが必要です。
- 起動時点の既定ブランチのコミットと一致する runner-pilot.yml の手動実行だけを対象にします。既に待機中のジョブも対象です。
- ジョブを検出すると、リポジトリ用の JIT 設定を生成し、Compute Engine に Ubuntu 24.04、e2-standard-4、30 GB のVMを作成します。ランナー配布物は SHA-256 で検証します。
- ジョブ終了または監視タイムアウト時にVMを削除します。制御端末が停止した場合に備え、VMにも30分の自動削除を設定します。ブートディスクはVMと同時に削除する設定です。
- 現在の実装は GCP のみです。VM操作は gcp.py の check、create、delete に分離しています。常駐サービスや複数同時起動の制御は含みません。

## 準備

Python 3.10 以降、GitHub CLI、Google Cloud CLI を使用します。実行時の追加 Python パッケージはありません。

1. 専用の非公開リポジトリに、このリポジトリ直下の runner-pilot.yml を .github/workflows/runner-pilot.yml として配置し、既定ブランチに反映します。サンプルはリポジトリをチェックアウトせず、OSとCPUを確認します。
2. gh auth login で github.com に認証します。対象リポジトリの管理権限、Actions の読み取り、Contents の読み取り、Administration の書き込みが必要です。組織ポリシーでリポジトリ単位のランナー登録が許可されていることも確認してください。
3. 請求を有効化した専用GCPプロジェクトで Compute Engine API を有効にします。認証済みの gcloud に請求リンクの参照、VM・ディスクの作成と削除、ネットワーク利用の権限が必要です。既定ネットワーク、外向き通信、外部IPv4を使用します。新しい受信許可ルールは不要です。既存の受信許可と内部ネットワークへの到達範囲を確認してください。

## 実行

次の2つの値は自分の環境に置き換えます。

~~~bash
TARGET=owner/private-repo
PROJECT=your-project-id
python3 runner.py --repo "$TARGET" --project "$PROJECT"
~~~

引数なしの監視は行いません。上のコマンドはリポジトリ、請求リンク、既存VM、配布物を照会するだけです。書き込み権限、空き容量、クレジットの適用までは検証しません。

**以下は対象ジョブの検出後に料金が発生します。** 監視は同一プロジェクトで1プロセスだけ起動し、完了まで端末を維持してください。既定ゾーンは us-central1-a です。

~~~bash
python3 runner.py --repo "$TARGET" --project "$PROJECT" --watch-once
~~~

待機メッセージが表示されたら、対象リポジトリの Actions → Runner pilot → Run workflow で既定ブランチを選びます。ランナー名が一致してジョブが成功した場合に終了コード0を返します。別ゾーンを指定する場合は両コマンドに --zone を追加します。

## 制約と復旧

- ラベルは認証手段ではありません。対象リポジトリの他のワークフローもランナーを取得できるため、外部PRや信頼できないコードを実行するリポジトリには使用しないでください。
- VMにはサービスアカウントを付与しません。GitHubの管理者トークンは制御端末でのみ使用します。一時的なJIT設定はVMメタデータに入るため、メタデータの閲覧者を限定してください。ログやメタデータを公開しないでください。
- 既存VM検出は排他ロックではありません。複数プロセスを同時起動しないでください。失敗・中断時はジョブを手動キャンセルし、Settings → Actions → Runners から残ったオフライン登録を確認します。
- 下記で残存リソースを確認します。必要に応じて表示された名前・ゾーンを照合し、試験VMだけを削除してください。30分制限は費用の上限を保証しません。

~~~bash
gcloud compute instances list --project="$PROJECT" --filter=labels.purpose=sarm-pilot
gcloud compute disks list --project="$PROJECT"
~~~

## 開発

python3 -m unittest で外部APIをモックしたテストを実行できます。実際のクラウド環境での動作は別途確認が必要です。
