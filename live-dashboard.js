import { CountHistory } from './live-count-history.js?v=3';

const PROJECT_URL = 'https://dvaldagcmheqhzkrzozv.supabase.co';
const PUBLISHABLE_KEY = 'sb_publishable_H3RKxEcCYxrIcq_WiuChhw_XW-aLYVl';
const SITE = 'cafe-demo';
const DEVICE = 'pi5-01';
const WEBCAM_DEVICE = 'pi5-01-webcam';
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
const recordedView = byId('live-replayView');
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
let activeView = null;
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
  byId('dbProofSummary').textContent = 'Run ' + row.run_id + ' · clip ' + row.clip_id + ' · frame ' + row.frame +
    ' · sequence ' + row.sequence + ' · received ' + time(row.received_at);
  const proofFields = ['source', 'site_id', 'device_id', 'run_id', 'session_id', 'clip_id', 'sequence', 'frame',
    'status', 'counts', 'availability', 'produced_at', 'received_at'];
  byId('dbProof').textContent = JSON.stringify(Object.fromEntries(proofFields.map(key => [key, row[key]])), null, 2);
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

async function refreshDoorwayEvents(w, row) {
  const counters = Object.entries(row?.cameras ?? {}).map(([id, camera]) =>
    [id, camera.revision, camera.zones.entered, camera.zones.exited]);
  const key = JSON.stringify([row?.run_id, counters]);
  // Recheck quiet periods for late uploads and events aging out of the 24-hour window.
  if (w.eventsLoading || (key === w.eventsKey && Date.now() - w.eventsChecked < 60_000)) return;
  w.eventsLoading = true;
  byId('doorwayEvents').hidden = false;
  const status = byId('doorwayEventsStatus');
  if (!w.eventsChecked) status.textContent = 'Loading doorway activity…';
  try {
    const {data, error} = await client.rpc('recent_physical_doorway_events',
      {p_site_id: SITE, p_device_id: w.device});
    if (watch !== w) return;
    if (error) throw error;
    const items = data.map(event => {
      const item = document.createElement('li');
      const activity = document.createElement('strong');
      const actions = [];
      for (const direction of ['entered', 'exited']) {
        const count = event[direction];
        if (count > 0) actions.push((direction === 'entered' ? 'Entered: ' : 'Exit: ') + count);
      }
      activity.textContent = actions.join(' · ');
      const detail = document.createElement('span');
      detail.className = 'sub';
      detail.textContent = 'Camera ' + event.camera_id + ' · ' +
        bahrainTime.formatRange(new Date(event.window_start), new Date(event.window_end));
      item.append(activity, detail);
      return item;
    });
    byId('doorwayEventsList').replaceChildren(...items);
    status.textContent = items.length ? '' : 'No doorway crossings recorded in the past 24 hours.';
    w.eventsKey = key;
    w.eventsChecked = Date.now();
  } catch {
    if (watch === w) status.textContent = 'Doorway activity could not refresh. Retrying…';
  } finally {
    w.eventsLoading = false;
  }
}

function showWebcamPayload(row) {
  byId('webcamPayloadPanel').hidden = !row;
  byId('webcamPayloadSummary').textContent = row
    ? 'Run ' + row.run_id + ' · sequence ' + row.sequence + ' · received ' + time(row.received_at) : '';
  byId('webcamPayload').textContent = row ? JSON.stringify(row, null, 2) : '';
}

async function fetchPhysical(w) {
  if (watch !== w || w.physicalReading) return;
  w.physicalReading = true;
  try {
    const {data,error} = await client.from('physical_camera_state')
      .select('site_id,device_id,run_id,started_at,sequence,status,observed_at,received_at,cameras,shop')
      .eq('site_id',SITE).eq('device_id',w.device).maybeSingle();
    if (watch !== w) return;
    if (error) throw error;
    w.history.setCameras(data?.cameras ?? {});
    void refreshDoorwayEvents(w, data);
    const groups = byId('physicalGroups');
    const message = byId('physicalNotice');
    groups.replaceChildren();
    w.physicalRow = data;
    if (w.device === WEBCAM_DEVICE) showWebcamPayload(data);
    byId('physicalShop').hidden = !data;
    message.hidden = Boolean(data);
    if (w.physical) notice.textContent = '';
    if (!data) {
      byId('physicalStamp').textContent = '';
      message.textContent = w.device === WEBCAM_DEVICE ? 'Start Live Webcam in the Operator Demo to see its first reading.' : 'Waiting for a physical camera reading.';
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
  if (w.physical) {
    void w.history.refresh();
    return fetchPhysical(w);
  }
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
  showWebcamPayload(null);
  byId('webcamClearControls').hidden = true;
  byId('webcamClearResult').textContent = '';
  if (watch) {
    const old = watch;
    watch = null;
    old.history?.close();
    clearInterval(old.poll);
    clearInterval(old.tick);
    if (old.channel) void client.removeChannel(old.channel);
  }
  byId('liveReading').hidden = true;
  byId('dbProof').textContent = '';
  byId('dbProofSummary').textContent = '';
  byId('physicalGroups').replaceChildren();
  byId('doorwayEvents').hidden = true;
  byId('doorwayEventsStatus').textContent = '';
  byId('doorwayEventsList').replaceChildren();
  byId('physicalNotice').hidden = true;
  byId('physicalShop').hidden = true;
  byId('physicalTotal').textContent = '—';
  byId('shopCoverage').textContent = '';
  byId('physicalStamp').textContent='';
}

async function startWatch(id) {
  stopWatch();
  const w = {row: null, version: 0, reading: false, physical: activeView !== recordedView,
    device: activeView === byId('live-webcamView') ? WEBCAM_DEVICE : DEVICE};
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
    if (w.device === WEBCAM_DEVICE) void showWebcamClear(w);
    if (w.physical) w.history = new CountHistory(client, SITE, w.device);
    w.poll = setInterval(() => void fetchState(w), POLL_MS);
    void fetchState(w);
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
  } catch {
    if (watch === w) {
      notice.textContent = 'Could not check site access. Check your connection and try again.';
      retry.hidden = false;
    }
  }
}

async function showWebcamClear(w) {
  const {data} = await client.rpc('can_clear_demo_webcam');
  if (watch === w) byId('webcamClearControls').hidden = data !== true;
}

const clearWebcam = byId('webcamClear');
clearWebcam.addEventListener('click', async () => {
  const w = watch;
  if (!w || w.device !== WEBCAM_DEVICE || !viewerId || clearWebcam.disabled) return;
  if (!window.confirm('Clear the latest webcam count, webcam charts and webcam doorway history? New webcam readings can appear after clearing.')) return;
  clearWebcam.disabled = true;
  const result = byId('webcamClearResult');
  result.textContent = 'Clearing webcam history…';
  try {
    const {data, error} = await client.rpc('clear_demo_webcam_history');
    if (error) throw error;
    if (watch !== w) return;
    // Discard any history and doorway reads that were in flight before the clear.
    void startWatch(viewerId);
    result.textContent = `Cleared ${data} webcam ${data === 1 ? 'reading' : 'readings'}.`;
  } catch {
    if (watch === w) result.textContent = 'Could not confirm the clear. Refresh the webcam view to check its history.';
  } finally {
    clearWebcam.disabled = false;
  }
});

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
  if (!activeView) return;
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
    if (activeView) {
      notice.textContent = 'Could not load viewer sign-in. Check your connection and try again.';
      retry.hidden = false;
    }
  } finally {
    initializing = false;
  }
}

function viewChanged() {
  const next = [byId('liveView'), byId('live-webcamView'), recordedView].find(section => !section.hidden) || null;
  if (activeView === next) return;
  stopWatch();
  activeView = next;
  if (!activeView) {
    byId('livePassword').value = '';
    return;
  }
  const slot = activeView.querySelector('[id$="Access"]');
  slot.append(login, notice, retry);
  if (activeView !== recordedView) {
    const webcam = activeView === byId('live-webcamView');
    byId('shopHeading').textContent = webcam ? 'People in webcam view' : 'Total in shop · Physical cameras';
    byId('shopHistoryHeading').textContent = webcam ? 'People in webcam view over time' : 'Total people in shop';
    byId('shopHistory').querySelector('.sub').textContent = webcam ? 'Peak webcam count in each interval.' : 'Peak shop count from readings with full camera coverage.';
    slot.after(byId('physicalReadings'));
  }
  activeView.querySelector('.live-heading').append(signOut);
  void activate();
}
document.addEventListener('dashboardviewchange', viewChanged);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && watch?.poll) void fetchState(watch);
});
window.addEventListener('online', () => {
  if (activeView && viewerId) void startWatch(viewerId);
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
