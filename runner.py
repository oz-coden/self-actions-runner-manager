"""Serve one trusted workflow_dispatch job, then exit."""
import argparse
import json
import re
import secrets
import subprocess
import time
from pathlib import Path

from gcp import ComputeEngine


def api(route, payload=None):
    args = ['gh', 'api', '--hostname', 'github.com', route]
    if payload is not None:
        args.extend(['--input', '-'])
    try:
        raw = subprocess.check_output(
            args, text=True, input=json.dumps(payload) if payload is not None else None)
    except subprocess.CalledProcessError as error:
        if error.returncode == 4:
            raise SystemExit(
                'GitHub authentication required. Run: '
                'gh auth login --hostname github.com --git-protocol https --web'
            ) from None
        raise
    return json.loads(raw)


def bootstrap():
    release = api('repos/actions/runner/releases/latest')
    for asset in release['assets']:
        url = asset['browser_download_url']
        digest = asset.get('digest') or ''
        if (re.fullmatch(r'https://github\.com/actions/runner/releases/download/v[0-9.]+/actions-runner-linux-x64-[0-9.]+\.tar\.gz', url)
                and re.fullmatch('sha256:[0-9a-f]{64}', digest)):
            script = Path(__file__).with_name('boot.sh').read_text()
            return script.replace('@URL@', url).replace('@SHA@', digest[7:])
    raise RuntimeError('No Linux runner archive with SHA-256 digest')


def trusted(repo):
    return repo['private'] and repo['permissions']['admin']


def eligible(run, branch, sha):
    return (run['event'] == 'workflow_dispatch' and run['head_branch'] == branch
            and run['head_sha'] == sha and run['status'] != 'completed'
            and run['path'] == '.github/workflows/runner-pilot.yml')


def wait_job(root, branch, sha):
    for _ in range(60):
        runs = api(root + '/actions/workflows/runner-pilot.yml/runs?event=workflow_dispatch&per_page=10')
        for run in runs['workflow_runs']:
            if not eligible(run, branch, sha):
                continue
            label = f"sarm-{run['id']}-{run['run_attempt']}"
            for job in api(root + f"/actions/runs/{run['id']}/jobs")['jobs']:
                if (job['status'] == 'queued' and job['name'] == 'pilot'
                        and label in job['labels']):
                    print(job['html_url'], flush=True)
                    return job['id'], label
        time.sleep(10)
    raise TimeoutError('No eligible job within polling window')


def serve(provider, root, job_id, label, script):
    name = 'sarm-' + secrets.token_hex(8)
    route = root + '/actions/jobs/' + str(job_id)
    if api(route)['status'] != 'queued':
        raise RuntimeError('Job left queue')
    jit = api(root + '/actions/runners/generate-jitconfig', {
        'name': name, 'runner_group_id': 1, 'work_folder': '_work',
        'labels': ['self-hosted', 'linux', 'x64', label]})
    print('Creating', name, flush=True)
    provider.create(name, jit['encoded_jit_config'], script)
    try:
        for _ in range(150):
            job = api(route)
            if job['status'] == 'completed':
                print('Conclusion:', job['conclusion'])
                return job['conclusion'] == 'success' and job.get('runner_name') == name
            time.sleep(10)
        raise TimeoutError('Review the workflow and cancel any pending job')
    finally:
        provider.delete(name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--project', required=True)
    parser.add_argument('--zone', default='us-central1-a')
    parser.add_argument('--watch-once', action='store_true', help='Permit one billable VM')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+', args.repo):
        parser.error('Expected owner/repository')
    root = 'repos/' + args.repo
    repo = api(root)
    if not trusted(repo):
        parser.error('Private repository and admin access required')
    provider = ComputeEngine(args.project, args.zone)
    provider.check()
    script = bootstrap()
    branch = repo['default_branch']
    sha = api(root + '/commits/' + branch)['sha']
    print('Checked', args.repo, branch, sha, args.project, args.zone, flush=True)
    if args.watch_once:
        print('Waiting for one manual pilot job', flush=True)
        job, label = wait_job(root, branch, sha)
        if not serve(provider, root, job, label, script):
            raise SystemExit(1)


if __name__ == '__main__':
    main()
