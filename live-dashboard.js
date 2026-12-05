const PROJECT_URL = 'https://dvaldagcmheqhzkrzozv.supabase.co';
const PUBLISHABLE_KEY = 'sb_publishable_H3RKxEcCYxrIcq_WiuChhw_XW-aLYVl';
const SITE = 'cafe-demo';
const STALE_AFTER_MS = 30_000;
const POLL_MS = 10_000;

const fieldGroups = [
  ['Tables', [['table1', 'Table 1'], ['table2', 'Table 2'], ['table3', 'Table 3'],
    ['table4', 'Table 4'], ['tablehigh', 'High table · Camera 4']]],
  ['Counter', [['queue', 'People in line'], ['cashier', 'Cashier staff']]],
  ['Doorway crossings · this run', [['entered', 'Entered'], ['exited', 'Exited']]],
  ['Outside assigned areas', [['outside_tables_c3', 'Outside tables 1–4 · Camera 3'],
    ['outside_estimate', 'Outside all zones · estimate']]]
];
const reasons = {
  out_of_view: 'Out of view',
  missing_frame: '—',
  unavailable_estimate: 'Estimate unavailable'
};
const lifecycle = { running: 'Running', finished: 'Finished', stopped: 'Stopped', failed: 'Failed' };
const bahrainTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Bahrain', dateStyle: 'medium', timeStyle: 'medium'
});
const byId = id => document.getElementById(id);
const view = byId('live-replayView');
const login = byId('liveLogin');
const notice = byId('liveNotice');
const signOut = byId('liveSignOut');
const retry = byId('liveRetry');
const fields = new Map();

for (const [title, items] of fieldGroups) {
  const group = document.createElement('section');
  group.className = 'card';
  const heading = document.createElement('h3');
  heading.textContent = title;
  const list = document.createElement('dl');
  list.className = 'live-metrics';
  for (const [key, label] of items) {
    const item = document.createElement('div');
    const name = document.createElement('dt');
    const value = document.createElement('dd');
    name.textContent = label;
    item.append(name, value);
    list.append(item);
    fields.set(key, value);
  }
  group.append(heading, list);
  byId('liveGroups').append(group);
}

let sdk;
let client;
let viewerId = null;
let watch = null;
let active = false;
let physical = false;
let initializing = false;

function loadSdk() {
  if (!sdk) {
    sdk = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/supabase-js-2.120.0/supabase.js';
      script.onload = () => resolve(window.supabase);
      script.onerror = () => {
        script.remove();
        sdk = undefined;
        reject(new Error('Could not load viewer sign-in.'));
      };
      document.head.append(script);
    });
  }
  return sdk;
}

function time(value) {
  const date = Date.parse(value);
  return Number.isFinite(date) ? bahrainTime.format(date) + ' Bahrain' : 'Unavailable';
}

function metric(row, key) {
  const value = row.counts?.[key];
  if (Number.isInteger(value) && value >= 0) return String(value);
  return reasons[row.availability?.[key]] || 'Unavailable';
}

function showCondition(row) {
  const condition = byId('liveCondition');
  const status = lifecycle[row.status] || 'Unknown run status';
  const produced = Date.parse(row.produced_at);
  const received = Date.parse(row.received_at);
  const newestConfirmed = Math.min(produced, received);
  let label = status;
  let tone = 'neutral';
  if (row.status === 'running') {
    const delayed = !Number.isFinite(newestConfirmed) || Date.now() - newestConfirmed > STALE_AFTER_MS;
    label += delayed ? ' · Updates delayed' : ' · Up to date';
    tone = delayed ? 'attention' : 'current';
  } else if (row.status === 'failed') {
    tone = 'attention';
  }
  if (condition.textContent !== label) condition.textContent = label;
  condition.dataset.tone = tone;
}

function renderRow(row) {
  byId('liveRoom').textContent = metric(row, 'room_visible');
  byId('liveClip').textContent = 'Clip ' + row.clip_id + ' · Frame ' + row.frame;
  byId('liveObserved').textContent = time(row.observed_at);
  byId('liveReceived').textContent = time(row.received_at);
  byId('liveProduced').textContent = time(row.produced_at);
  byId('liveRunId').textContent = row.run_id;
  byId('liveDevice').textContent = row.device_id;
  byId('liveCalibration').textContent = row.calibration_revision;
  for (const [key, element] of fields) element.textContent = metric(row, key);
  showCondition(row);
  byId('liveReading').hidden = false;
}

function applyRow(w, row) {
  if (watch !== w || row?.site_id !== SITE || row.source !== 'recorded_cafe_replay') return;
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 1 || version <= w.version) return;
  w.version = version;
  w.row = row;
  renderRow(row);
  notice.textContent = '';
}

function physicalStamp(row) {
  const stale = Date.now() - Date.parse(row.observed_at) > STALE_AFTER_MS;
  const condition = row.status === 'running' ? (stale ? 'Updates delayed' : 'Live') : lifecycle[row.status] || row.status;
  byId('physicalStamp').textContent = condition + ' · Pi reading ' + time(row.observed_at) + ' · received ' + time(row.received_at);
}

async function fetchPhysical(w) {
  if (watch !== w || w.physicalReading) return;
  w.physicalReading = true;
  try {
    const {data,error} = await client.from('physical_camera_state')
      .select('shop,cameras,status,observed_at,received_at').eq('site_id',SITE).eq('device_id','pi5-01').maybeSingle();
    if (watch !== w) return;
    if (error) throw error;
    const groups = byId('physicalGroups');
    const message = byId('physicalNotice');
    groups.replaceChildren();
    w.physicalRow = data;
    byId('physicalShop').hidden = !data;
    message.hidden = Boolean(data);
    if (w.physical) notice.textContent = '';
    if (!data) {
      byId('physicalStamp').textContent = '';
      message.textContent = 'Waiting for a physical camera reading.';
      return;
    }
    const shop = data.shop;
    byId('physicalTotal').textContent = shop?.total ?? '—';
    let coverage = shop ? '2-second hold' : 'Awaiting a confirmed shop total';
    if (shop?.missing?.length) {
      const cameras = shop.missing.map(c => 'Camera ' + c).join(', ');
      coverage += ' · ' + (shop.total == null ? 'Unavailable' : 'Partial count') + ' · ' + cameras + ' unavailable';
    }
    byId('shopCoverage').textContent = coverage;
    physicalStamp(data);
    for (const [id, camera] of Object.entries(data.cameras)) {
      const card = document.createElement('section');
      card.className = 'card';
      const heading = document.createElement('h3');
      heading.textContent = 'Camera ' + id;
      const list = document.createElement('dl');
      list.className = 'live-metrics';
      for (const [label,value] of [['Visible people',camera.visible], ...Object.entries(camera.zones)]) {
        const item = document.createElement('div');
        const name = document.createElement('dt');
        name.textContent = label.replaceAll('_',' ');
        const count = document.createElement('dd');
        count.textContent = value ?? 'Unavailable';
        item.append(name,count);
        list.append(item);
      }
      card.append(heading,list);
      groups.append(card);
    }
  } catch {
    if (watch === w) {
      const message = byId('physicalNotice');
      message.textContent = 'Physical camera readings could not refresh. Reconnecting…';
      message.hidden = false;
      if (w.physical) notice.textContent = '';
    }
  } finally { w.physicalReading = false; }
}

async function fetchState(w) {
  if (w.physical) return fetchPhysical(w);
  if (w !== watch) return;
  if (w.reading) {
    w.readAgain = true;
    return;
  }
  w.reading = true;
  const versionAtRequest = w.version;
  try {
    const {data, error} = await client.from('cafe_live_state').select('*')
      .eq('site_id', SITE).maybeSingle();
    if (w !== watch) return;
    if (error) throw error;
    if (data && data.source === 'recorded_cafe_replay') {
      applyRow(w, data);
      notice.textContent = '';
    } else if (versionAtRequest === w.version) {
      w.row = null;
      w.version = 0;
      byId('liveReading').hidden = true;
      notice.textContent = data ? 'The current run uses an unsupported source.'
        : 'Waiting for the operator to start a café replay.';
    }
  } catch {
    if (w === watch) notice.textContent = w.row
      ? 'Cloud connection interrupted. Showing the last confirmed reading.'
      : 'Could not reach the live readings. Reconnecting…';
  } finally {
    w.reading = false;
    if (w.readAgain && watch === w) {
      w.readAgain = false;
      void fetchState(w);
    }
  }
}

function stopWatch() {
  if (watch) {
    const old = watch;
    watch = null;
    clearInterval(old.poll);
    clearInterval(old.tick);
    clearInterval(old.physicalPoll);
    if (old.channel) void client.removeChannel(old.channel);
  }
  byId('liveReading').hidden = true;
  byId('physicalGroups').replaceChildren();
  byId('physicalNotice').hidden = true;
  byId('physicalShop').hidden = true;
  byId('physicalTotal').textContent = '—';
  byId('shopCoverage').textContent = '';
  byId('physicalStamp').textContent='';
}

async function startWatch(id) {
  stopWatch();
  const w = {row: null, version: 0, reading: false, physical};
  watch = w;
  notice.textContent = 'Checking site access…';
  retry.hidden = true;
  try {
    const {data, error} = await client.from('cafe_live_viewers').select('site_id')
      .eq('site_id', SITE).eq('user_id', id).maybeSingle();
    if (watch !== w) return;
    if (error) throw error;
    if (!data) {
      notice.textContent = 'This account needs viewer access to the café site. Contact your operator.';
      retry.hidden = false;
      return;
    }
    notice.textContent = 'Loading the current run…';
    w.physicalPoll = setInterval(() => void fetchPhysical(w), POLL_MS);
    void fetchPhysical(w);
    w.tick = setInterval(() => {
      if (w.physicalRow) physicalStamp(w.physicalRow);
      if (!w.physical && w.row) showCondition(w.row);
    }, 1000);
    if (w.physical) {
      return;
    }
    w.channel = client.channel('cafe-live-' + crypto.randomUUID())
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'cafe_live_state', filter: 'site_id=eq.' + SITE
      }, change => {
        if (change.eventType === 'DELETE') void fetchState(w);
        else applyRow(w, change.new);
      });
    w.channel.subscribe(state => {
      if (state === 'SUBSCRIBED') void fetchState(w);
    });
    w.poll = setInterval(() => void fetchState(w), POLL_MS);
    void fetchState(w);
  } catch {
    if (watch === w) {
      notice.textContent = 'Could not check site access. Check your connection and try again.';
      retry.hidden = false;
    }
  }
}

function displaySession(id) {
  viewerId = id;
  stopWatch();
  byId('livePassword').value = '';
  if (!id) {
    for (const target of ['liveRoom', 'liveClip', 'liveCondition', 'liveObserved', 'liveReceived',
      'liveProduced', 'liveRunId', 'liveDevice', 'liveCalibration']) {
      byId(target).textContent = '';
    }
    for (const value of fields.values()) value.textContent = '';
  }
  if (!active) return;
  retry.hidden = true;
  login.hidden = Boolean(id);
  signOut.hidden = !id;
  notice.textContent = '';
  if (id) void startWatch(id);
}

async function activate() {
  if (client) {
    displaySession(viewerId);
    return;
  }
  if (initializing) return;
  initializing = true;
  notice.textContent = 'Opening viewer sign-in…';
  try {
    const library = await loadSdk();
    client = library.createClient(PROJECT_URL, PUBLISHABLE_KEY, {
      auth: {storageKey: 'baseeredgeai-live-viewer', detectSessionInUrl: false}
    });
    client.auth.onAuthStateChange((event, session) => {
      const id = session?.user?.id ?? null;
      // Let Supabase release its auth lock before starting database requests.
      if (id !== viewerId || event === 'INITIAL_SESSION') setTimeout(() => displaySession(id), 0);
    });
  } catch {
    if (active) {
      notice.textContent = 'Could not load viewer sign-in. Check your connection and try again.';
      retry.hidden = false;
    }
  } finally {
    initializing = false;
  }
}

function viewChanged() {
  const nextPhysical = !byId('liveView').hidden;
  const nextActive = nextPhysical || !view.hidden;
  if (active === nextActive && physical === nextPhysical) return;
  stopWatch();
  physical = nextPhysical;
  active = nextActive;
  const slot = byId(physical ? 'physicalAccess' : 'replayAccess');
  slot.append(login, notice, retry);
  slot.after(byId('physicalReadings'));
  (physical ? byId('physicalHeading') : view.querySelector('.live-heading')).append(signOut);
  if (active) void activate();
  else {
    stopWatch();
    byId('livePassword').value = '';
  }
}
document.addEventListener('dashboardviewchange', viewChanged);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && watch?.channel) void fetchState(watch);
});
window.addEventListener('online', () => {
  if (active && viewerId) void startWatch(viewerId);
});
retry.addEventListener('click', () => {
  retry.hidden = true;
  void activate();
});
login.addEventListener('submit', async event => {
  event.preventDefault();
  if (!client) return;
  const submit = login.querySelector('button');
  if (submit.disabled) return;
  submit.disabled = true;
  notice.textContent = 'Signing in…';
  try {
    const {error} = await client.auth.signInWithPassword({
      email: byId('liveEmail').value.trim(), password: byId('livePassword').value
    });
    if (error) throw error;
  } catch {
    notice.textContent = 'Sign-in failed. Check your email, password and connection.';
  } finally {
    byId('livePassword').value = '';
    submit.disabled = false;
  }
});
signOut.addEventListener('click', async () => {
  signOut.disabled = true;
  try {
    const {error} = await client.auth.signOut({scope: 'local'});
    if (error) throw error;
  } catch {
    notice.textContent = 'Sign-out failed. Check your connection and try again.';
  } finally {
    signOut.disabled = false;
  }
});
viewChanged();
