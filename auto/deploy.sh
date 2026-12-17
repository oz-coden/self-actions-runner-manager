#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
: "${PROJECT:?Set PROJECT}" "${TARGET:?Set TARGET}" "${APP_ID:?Set APP_ID}"
: "${PEM:?Absolute path to GitHub App key}" "${HOOK_FILE:?Path to webhook secret}" "${STOP_AT:?ISO 8601 deadline required}"
REGION=us-central1
ZONE=us-central1-a
[[ $APP_ID =~ ^[0-9]+$ && ${MAX_RUNNERS:-1} =~ ^[12]$ ]]
IFS=';' read -ra targets <<< "$TARGET"
for item in "${targets[@]}"; do
  [[ $item =~ ^[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+$ ]]
done
[[ $PROJECT =~ ^[a-z][a-z0-9-]+$ && $STOP_AT =~ ^[0-9T:+Z-]+$ ]]
[[ $(date -d "$STOP_AT" +%s) -gt $(($(date +%s)+1800)) ]]
openssl rsa -in "$PEM" -check -noout >/dev/null
[[ $(wc -c < "$HOOK_FILE") == 64 && $(cat "$HOOK_FILE") =~ ^[a-f0-9]{64}$ ]]
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
gc() { gcloud "$@" --project="$PROJECT" --quiet; }
sa="sarm-control@$PROJECT.iam.gserviceaccount.com"
member="serviceAccount:$sa"
gc services enable compute.googleapis.com run.googleapis.com cloudtasks.googleapis.com \
  secretmanager.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com iam.googleapis.com
gc iam service-accounts describe "$sa" >/dev/null 2>&1 ||
  gc iam service-accounts create sarm-control --display-name="Ephemeral CI controller"
perms=compute.instances.create,compute.instances.get,compute.instances.list,compute.instances.delete,compute.instances.setMetadata,compute.instances.setLabels,compute.disks.create,compute.disks.setLabels,compute.subnetworks.use,compute.subnetworks.useExternalIp
verb=create
if gc iam roles describe sarmController >/dev/null 2>&1; then verb=update; fi
gc iam roles "$verb" sarmController --title="Ephemeral CI controller" --permissions="$perms" --stage=GA
gc projects add-iam-policy-binding "$PROJECT" --member="$member" \
  --role="projects/$PROJECT/roles/sarmController" --condition=None >/dev/null
queue=create
if gc tasks queues describe sarm --location="$REGION" >/dev/null 2>&1; then queue=update; fi
gc tasks queues "$queue" sarm --location="$REGION" --max-concurrent-dispatches=1 \
  --max-dispatches-per-second=2 --max-attempts=12 --min-backoff=5s --max-backoff=60s
gc tasks queues add-iam-policy-binding sarm --location="$REGION" \
  --member="$member" --role=roles/cloudtasks.enqueuer >/dev/null
secret() {
  if ! gc secrets describe "$1" >/dev/null 2>&1; then
    gc secrets create "$1" --replication-policy=automatic
  fi
  if ! gc secrets versions describe latest --secret="$1" >/dev/null 2>&1; then
    gc secrets versions add "$1" --data-file="$2"
  fi
  gc secrets add-iam-policy-binding "$1" --member="$member" --role=roles/secretmanager.secretAccessor >/dev/null
}
openssl rand -hex 32 | tr -d '\n' > "$tmp/task"
secret sarm-task "$tmp/task"
secret sarm-hook "$HOOK_FILE"
secret sarm-app "$PEM"
mkdir "$tmp/source"
cp Dockerfile service.mjs ../boot.sh "$tmp/source/"
gc run deploy sarm --source="$tmp/source" --region="$REGION" --service-account="$sa" \
  --allow-unauthenticated --min-instances=0 --max-instances=1 --concurrency=8 --timeout=120 \
  --update-env-vars="PROJECT=$PROJECT,REGION=$REGION,ZONE=$ZONE,APP_ID=$APP_ID,TARGET=$TARGET,MAX_RUNNERS=${MAX_RUNNERS:-1},STOP_AT=$STOP_AT,ENABLED=false" \
  --update-secrets="/keys/app.pem=sarm-app:latest,HOOK_KEY=sarm-hook:latest,TASK_KEY=sarm-task:latest"
url=$(gc run services describe sarm --region="$REGION" --format='value(status.url)')
[[ $url == https://*.run.app ]]
gc run services update sarm --region="$REGION" --update-env-vars="SERVICE_URL=$url"
echo "Webhook URL: $url/github"
echo "Deployment ready. VM creation remains disabled."
