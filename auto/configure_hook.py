"""Verify Cloud Run and configure a dedicated GitHub App's webhook."""
import argparse
import base64
import hashlib
import hmac
import http.client
import json
from pathlib import Path
import re
import subprocess
import time


def request(host, path, headers, method="GET", body=None, expected=200):
    conn = http.client.HTTPSConnection(host, timeout=20)
    try:
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        if response.status != expected:
            rid = response.getheader("X-GitHub-Request-Id", "-")
            raise SystemExit(f"{method} {path}: HTTP {response.status} (request ID {rid})")
        return json.loads(response.read() or b"{}")
    finally:
        conn.close()


def encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")


def token(app_id, key):
    now = int(time.time())
    header = encode(b'{"alg":"RS256","typ":"JWT"}')
    claims = encode(json.dumps(dict(iss=app_id, iat=now-60, exp=now+480)).encode())
    message = header + b"." + claims
    signature = subprocess.check_output(
        ["openssl", "dgst", "-sha256", "-sign", str(key)], input=message)
    return (message + b"." + encode(signature)).decode()


def repository_hook(args, headers, desired, secret):
    root = "/repos/" + args.repo
    installation = request("api.github.com", root + "/installation", headers)
    if installation.get("app_id") != args.app_id or installation.get("suspended_at"):
        raise SystemExit("Check the GitHub App installation on the target repository")
    print("GitHub App installation verified")
    auth = subprocess.check_output(["gh", "auth", "token", "--hostname", "github.com"],
                                   text=True).strip()
    user = dict(headers, Authorization="Bearer " + auth)
    repo = request("api.github.com", root, user)
    if not repo["private"] or not repo["permissions"]["admin"]:
        raise SystemExit("Private repository and administrator required")
    path = root + "/hooks"
    existing = request("api.github.com", path + "?per_page=100", user)
    matches = [h for h in existing if h["config"].get("url") == desired["url"]]
    if len(existing) >= 100 or len(matches) > 1:
        raise SystemExit("Review hook list manually")
    if matches and matches[0]["events"] != ["workflow_job"]:
        raise SystemExit("Existing hook has other subscriptions. No changes made.")
    if not args.apply:
        print("Repository preflight OK. Use --apply to register.")
        return
    config = dict(desired, secret=secret.decode())
    data = dict(config=config, active=True, events=["workflow_job"])
    if matches:
        path += "/" + str(matches[0]["id"])
        request("api.github.com", path, user, "PATCH", json.dumps(data).encode())
    else:
        added = request("api.github.com", path, user, "POST",
                        json.dumps(dict(data, name="web")).encode(), 201)
        path += "/" + str(added["id"])
    saved = request("api.github.com", path, user)
    if (not saved["active"] or saved["events"] != ["workflow_job"] or
            not all(str(saved["config"].get(k)) == v for k, v in desired.items())):
        raise SystemExit("Review repository webhook settings")
    request("api.github.com", path + "/pings", user, "POST", b"{}", 204)
    print("Repository webhook verified. Ping requested. Check Recent Deliveries.")


def configure(args):
    raw = subprocess.check_output([
        "gcloud", "run", "services", "describe", "sarm", "--region=us-central1",
        "--project=" + args.project, "--format=json"])
    service = json.loads(raw)
    container = service["spec"]["template"]["spec"]["containers"][0]
    values = {v["name"]: v.get("value") for v in container["env"]}
    if values.get("APP_ID") != str(args.app_id) or args.repo not in values.get("TARGET", "").split(";"):
        raise SystemExit("Cloud Run APP_ID or TARGET mismatch")
    url = service["status"]["url"].rstrip("/")
    if not re.fullmatch(r"https://[a-z0-9.-]+[.]run[.]app", url) or values.get("SERVICE_URL") != url:
        raise SystemExit("Cloud Run URL mismatch")
    secret = args.hook_file.read_bytes()
    if not re.fullmatch(b"[0-9a-f]{64}", secret):
        raise SystemExit("Unexpected secret format")
    headers = {"Authorization": "Bearer " + token(args.app_id, args.key),
               "User-Agent": "self-actions-runner-manager", "Content-Type": "application/json",
               "Accept": "application/vnd.github+json"}
    app = request("api.github.com", "/app", headers)
    if app["id"] != args.app_id or app["slug"] != args.slug:
        raise SystemExit("GitHub App identity mismatch")
    print("App verified. workflow_job subscribed:", "workflow_job" in app.get("events", []))
    body = b'{"zen":"sarm preflight"}'
    sig = hmac.new(secret, body, hashlib.sha256).hexdigest()
    request(url[8:], "/github", {"X-Hub-Signature-256": "sha256=" + sig,
            "X-GitHub-Event": "ping", "Content-Type": "application/json"},
            "POST", body, 204)
    print("Signed local ping: HTTP 204")
    path = "/app/hook/config"
    desired = dict(url=url + "/github", content_type="json", insecure_ssl="0")
    if args.repository_hook:
        return repository_hook(args, headers, desired, secret)
    old = request("api.github.com", path, headers)
    if old.get("url") and old["url"].rstrip("/") != desired["url"]:
        raise SystemExit("Different existing webhook URL. No changes made.")
    if not args.apply:
        print("Read-only check complete. Use --apply to set the URL and secret.")
        return
    payload = json.dumps(dict(desired, secret=secret.decode())).encode()
    request("api.github.com", path, headers, "PATCH", payload)
    saved = request("api.github.com", path, headers)
    if not all(str(saved.get(k)) == v for k, v in desired.items()):
        raise SystemExit("Webhook updated but readback differs. Inspect settings.")
    print("GitHub webhook URL, JSON and TLS verified. Check Active and Workflow job in GitHub.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app-id", type=int, required=True)
    parser.add_argument("--slug", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--key", type=Path, required=True)
    parser.add_argument("--hook-file", type=Path, default=Path.home()/".sarm-hook")
    parser.add_argument("--repository-hook", action="store_true")
    parser.add_argument("--apply", action="store_true")
    configure(parser.parse_args())
