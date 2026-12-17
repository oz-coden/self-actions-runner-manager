import { createHmac, timingSafeEqual, createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const env = process.env
const numeric = n => Number.isSafeInteger(n) && n > 0
export const mac = (key, bytes) => 'sha256=' + createHmac('sha256', key).update(bytes).digest('hex')
export function valid(key, body, signature) {
  return Boolean(key && /^sha256=[a-f0-9]{64}$/.test(signature) &&
    timingSafeEqual(Buffer.from(mac(key, body)), Buffer.from(signature)))
}

function listed(target, name) {
  return typeof name === 'string' && /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(name)
    && target?.split(';').includes(name)
}

function policy(job, run) {
  const base = 'sarm-' + run.id + '-' + run.run_attempt
  if (job.name === 'pilot') return {file:'runner-pilot.yml',label:base}
  if (/^sarm-node-(24|26)$/.test(job.name))
    return {file:'runner-check.yml',label:base + '-' + job.name.slice(5)}
  return null
}

export function select(event, target) {
  const {repository: repo, installation, workflow_job: job, action} = event
  if (!['queued', 'in_progress', 'completed'].includes(action) || repo?.private !== true ||
      !listed(target, repo.full_name) || !numeric(repo.id) || (installation != null && !numeric(installation.id)) ||
      !numeric(job?.id) || !numeric(job.run_id) || !policy(job,{}) ||
      !job.labels?.some(x => /^sarm-[0-9]+-[0-9]+(-node-(24|26))?$/.test(x))) return null
  return {action, target:repo.full_name, repoId: repo.id, install: installation?.id, jobId: job.id, runId: job.run_id}
}

export function allowed(task, repo, run, job, head) {
  const rule = policy(job,run)
  return !!rule && repo.full_name === task.target && repo.private === true && repo.id === task.repoId && run.id === task.runId &&
    run.path === '.github/workflows/' + rule.file && run.event === 'workflow_dispatch' &&
    run.head_repository?.id === repo.id && run.head_branch === repo.default_branch &&
    run.head_sha === head && job.head_sha === head && job.id === task.jobId &&
    job.run_id === run.id && job.status === 'queued' &&
    job.labels.includes(rule.label)
}

async function request(url, token, method = 'GET', body, extra = []) {
  const response = await fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json',
      'user-agent': 'self-actions-runner-manager'},
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  if (extra.includes(response.status)) return null
  if (!response.ok) throw Error(new URL(url).hostname + ' HTTP ' + response.status)
  return response.status === 204 ? null : response.json()
}

async function googleToken() {
  const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    {headers: {'Metadata-Flavor': 'Google'}, signal: AbortSignal.timeout(3000)})
  if (!res.ok) throw Error('Cloud identity unavailable')
  return (await res.json()).access_token
}

async function github(t) {
  const now = Math.floor(Date.now()/1000)
  const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url')
  const input = encode({alg:'RS256',typ:'JWT'}) + '.' +
    encode({iat:now-60,exp:now+480,iss:env.APP_ID})
  const signature = createSign('RSA-SHA256').update(input).sign(readFileSync('/keys/app.pem'),'base64url')
  const base = 'https://api.github.com'
  const jwt = input + '.' + signature
  const id = t.install ?? (await request(base + '/repos/' + t.target + '/installation', jwt)).id
  if (!numeric(id)) throw Error('Missing installation')
  const {token} = await request(base + '/app/installations/' + id + '/access_tokens',
    jwt, 'POST', {repository_ids:[t.repoId]})
  return (path, method, body) => request(base + '/repos/' + t.target + path, token, method, body)
}

export function machine(name, zone, config, script) {
  return {
    name, machineType:'zones/' + zone + '/machineTypes/e2-standard-4',
    labels:{purpose:'sarm-auto'}, serviceAccounts:[],
    scheduling:{automaticRestart:false, maxRunDuration:{seconds:'1800'}, instanceTerminationAction:'DELETE'},
    disks:[{boot:true, autoDelete:true, initializeParams:{
      diskSizeGb:'30', diskType:'zones/' + zone + '/diskTypes/pd-balanced',
      sourceImage:'projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64'}}],
    networkInterfaces:[{network:'global/networks/default',accessConfigs:[{type:'ONE_TO_ONE_NAT',name:'External NAT'}]}],
    metadata:{items:[{key:'jit',value:config},{key:'startup-script',value:script}]}
  }
}

async function startup() {
  const release = await fetch('https://api.github.com/repos/actions/runner/releases/latest',
    {headers:{'user-agent':'self-actions-runner-manager'},signal:AbortSignal.timeout(10000)})
  if (!release.ok) throw Error('Runner release unavailable')
  const asset = (await release.json()).assets.find(a =>
    /^https:\/\/github\.com\/actions\/runner\/releases\/download\/v[0-9.]+\/actions-runner-linux-x64-[0-9.]+\.tar\.gz$/.test(a.browser_download_url)
    && /^sha256:[a-f0-9]{64}$/.test(a.digest))
  if (!asset) throw Error('Missing verified archive')
  return readFileSync(new URL('./boot.sh', import.meta.url),'utf8')
    .replace('@URL@',asset.browser_download_url).replace('@SHA@',asset.digest.slice(7))
}

export function discordUrl(value) {
  if (!/^https:\/\/discord\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+$/.test(value)) {
    throw Error('Invalid Discord destination')
  }
  return value + '?wait=true'
}

export async function notifyStart(name, url=env.DISCORD_WEBHOOK_URL, send=fetch) {
  if (!url) return 'notifications-disabled'
  try {
    const response = await send(discordUrl(url), {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
      headers:{'content-type':'application/json'},
      body: JSON.stringify({content:'GitHub Actions のジョブを開始しました。\nRunner: ' + name,
                            allowed_mentions:{parse:[]}})
    })
    if (response.ok) return 'notified'
  } catch {
    // Never include the webhook URL or response body in logs.
  }
  return 'notification-failed'
}

// Immutable numbered slots. A failed launch still consumes a slot.
export async function reserve(token, bucket, cap, name, now=Date.now(), api=request) {
  if (!bucket && !cap) return true
  if (!/^[a-z0-9-]{3,63}$/.test(bucket || '') || !/^[1-9][0-9]{0,2}$/.test(cap || ''))
    throw Error('Invalid launch budget')
  const prefix = new Date(now + 9*3600000).toISOString().slice(0,7) + '/'
  const base = 'https://storage.googleapis.com/storage/v1/b/' + bucket + '/o'
  const list = await api(base+'?prefix='+encodeURIComponent(prefix)+'&fields=items(name),nextPageToken', token)
  if (list.nextPageToken) throw Error('Unexpected ledger pagination')
  const used = new Set((list.items || []).map(item => item.name))
  for (let i=1; i<=Number(cap); i++) {
    const slot = prefix + i
    if (used.has(slot)) continue
    const url = base.replace('/storage/', '/upload/storage/') +
      '?uploadType=media&ifGenerationMatch=0&name=' + encodeURIComponent(slot)
    if (await api(url,token,'POST',{name,at:now},[412])) return true
  }
  return false
}

export async function processJob(t, gh, gce, getScript, enabled, notify=notifyStart, limit=1, guard=async()=>true) {
  const name = 'sarm-auto-' + t.repoId + '-' + t.jobId
  const path = '/instances/' + name
  const job = await gh('/actions/jobs/' + t.jobId)
  if (job.id !== t.jobId || job.run_id !== t.runId) return 'ignored'
  if (t.action === 'in_progress') {
    if (job.runner_name !== name || !['in_progress','completed'].includes(job.status)) return 'ignored'
    return notify(name)
  }
  if (t.action === 'completed' || t.action === 'recheck') {
    if (t.action === 'recheck' && job.status !== 'completed') return 'still-active'
    if (job.status !== 'completed') throw Error('Completion not visible yet')
    const vm = await gce(path, 'GET', undefined, [404])
    if (vm?.labels?.purpose !== 'sarm-auto') return 'absent'
    await gce(path, 'DELETE', undefined, [404])
    return 'delete-requested'
  }
  if (!enabled || job.status !== 'queued') return 'skipped'
  const [repo,run] = await Promise.all([gh(''), gh('/actions/runs/' + t.runId)])
  const head = await gh('/commits/' + encodeURIComponent(repo.default_branch))
  if (!allowed(t,repo,run,job,head.sha)) return 'rejected'
  const active = await gce('/instances?filter=' + encodeURIComponent('labels.purpose = sarm-auto'))
  if (active.items?.some(vm => vm.name === name)) return 'duplicate'
  if (![1,2].includes(limit) || (active.items?.length ?? 0) >= limit) throw Error('Runner slot busy')
  const script = await getScript()
  if ((await gh('/actions/jobs/' + t.jobId)).status !== 'queued') return 'skipped'
  if (!await guard(name)) return 'launch-limit'
  const jit = await gh('/actions/runners/generate-jitconfig','POST',{
    name,runner_group_id:1,work_folder:'_work',labels:['self-hosted','linux','x64',policy(job,run).label]})
  await gce('/instances','POST',machine(name,env.ZONE,jit.encoded_jit_config,script))
  return 'create-requested'
}

async function enqueue(t, delay=0) {
  const queue = 'projects/'+env.PROJECT+'/locations/'+env.REGION+'/queues/sarm'
  const timestamp = Date.now()
  const data = JSON.stringify({...t,timestamp})
  const task = {name:queue+'/tasks/job-'+t.repoId+'-'+t.jobId+'-'+t.action+(delay ? '-'+delay : ''),
    httpRequest:{httpMethod:'POST',url:env.SERVICE_URL+'/task',
      headers:{'Content-Type':'application/json','X-Sarm':mac(env.TASK_KEY,data)},
      body:Buffer.from(data).toString('base64')}}
  if (delay) task.scheduleTime = new Date(timestamp + delay*1000).toISOString()
  await request('https://cloudtasks.googleapis.com/v2/'+queue+'/tasks',await googleToken(),
    'POST',{task},[409])
}

export async function handle(req) {
  if (req.method !== 'POST' || !['/github','/task'].includes(req.url)) return 404
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    if ((size += chunk.length) > 1048576) return 413
    chunks.push(chunk)
  }
  const data = Buffer.concat(chunks)
  if (req.url === '/github') {
    if (!valid(env.HOOK_KEY,data,req.headers['x-hub-signature-256'])) return 401
    if (req.headers['x-github-event'] !== 'workflow_job') return 204
    const t = select(JSON.parse(data),env.TARGET)
    if (t && env.SERVICE_URL && (t.action !== 'in_progress' || env.DISCORD_WEBHOOK_URL)) await enqueue(t)
    return 204
  }
  if (!valid(env.TASK_KEY,data,req.headers['x-sarm'])) return 401
  const t = JSON.parse(data)
  // Tasks signed by a single-target deployment can finish after an upgrade.
  t.target ??= env.TARGET
  if (!listed(env.TARGET,t.target)) return 204
  if (Date.now()-t.timestamp > 1800000) return 204
  const token = await googleToken()
  const root = 'https://compute.googleapis.com/compute/v1/projects/'+env.PROJECT+'/zones/'+env.ZONE
  const gce = (path,...args) => request(root+path,token,...args)
  const until = Date.parse(env.STOP_AT)
  const enabled = env.ENABLED === 'true' && Date.now()+1800000 < until
  const guard = async name => {
    if (!await reserve(token,env.LEDGER_BUCKET,env.MONTHLY_STARTS,name)) return false
    await Promise.all([180,600,1200].map(delay=>enqueue({...t,action:'recheck'},delay)))
    return Date.now()+1800000 < until
  }
  const result = await processJob(t,await github(t),gce,startup,enabled,notifyStart,env.MAX_RUNNERS === '2' ? 2 : 1,guard)
  console.log(JSON.stringify({job:t.jobId,result}))
  return 204
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer(async (req,res) => {
    try { res.writeHead(await handle(req)).end() }
    catch (err) {
      console.error(/^[a-z.]+ HTTP [0-9]{3}$/.test(err.message) ? err.message : err.name)
      res.writeHead(503).end()
    }
  }).listen(Number(env.PORT || 8080),'0.0.0.0')
}
