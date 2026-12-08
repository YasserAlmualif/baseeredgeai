const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const fixtures = require('../fixtures/cafe-live-v3.json');

const root = path.resolve(__dirname, '../..');
const user = {
  id: '20d41ad1-9a20-4ae6-96fc-06a4f453c8d6', email: 'viewer@example.invalid',
  aud: 'authenticated', role: 'authenticated', app_metadata: {provider: 'email'},
  user_metadata: {}, identities: [], created_at: '2026-10-01T00:00:00Z'
};

function localServer() {
  return createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const file = path.resolve(root, '.' + url.pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const types = {'.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.jpg': 'image/jpeg'};
    res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'text/plain'});
    fs.createReadStream(file).pipe(res);
  });
}

function currentState(clip, version, overrides) {
  const {records, ...segment} = fixtures.find(f => f.clip_id === clip);
  return {...segment, ...records[0], version, status: 'running',
    produced_at: new Date().toISOString(), received_at: new Date().toISOString(), ...overrides};
}

function tokenResponse() {
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = b64({alg: 'HS256', typ: 'JWT'});
  const payload = b64({sub: user.id, exp: Math.floor(Date.now()/1000) + 3600, role: user.role, aud: user.aud});
  return {access_token: [header, payload, Buffer.alloc(32).toString('base64url')].join('.'),
    refresh_token: 'local-fixture', token_type: 'bearer', expires_in: 3600, user};
}

async function contains(page, selector, expected) {
  await page.waitForFunction(([sel, text]) => document.querySelector(sel)?.textContent.includes(text),
    [selector, expected], {timeout: 8000});
}

test('authenticated live dashboard, ordered Realtime updates, fallback and previous views', async t => {
  const server = localServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({channel: 'chrome', headless: true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const base = 'http://127.0.0.1:' + server.address().port;

  let member = false;
  let row = currentState(3, 1);
  let reads = 0;
  let webcamClears = 0;
  let webcamSequence = 41;
  let eventReads = 0;
  let historyRequests = [];
  const customRequests = [];
  let publish;
  // Only the local test server and intercepted Supabase routes are allowed.
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === base) return route.continue();
    assert.equal(url.origin, 'https://dvaldagcmheqhzkrzozv.supabase.co');
    const headers = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
      'access-control-allow-methods': '*', 'content-type': 'application/json'};
    let json;
    if (req.method() === 'OPTIONS') json = null;
    else if (url.pathname === '/auth/v1/token') json = tokenResponse();
    else if (url.pathname === '/auth/v1/user') json = user;
    else if (url.pathname === '/auth/v1/logout') json = {};
    else if (url.pathname === '/rest/v1/cafe_live_viewers') json = member ? [{site_id: 'cafe-demo'}] : [];
    else if (url.pathname === '/rest/v1/cafe_live_state') { reads++; json = row ? [row] : []; }
    else if (url.pathname === '/rest/v1/physical_camera_state' && url.searchParams.get('device_id') === 'eq.pi5-01-webcam') {
      assert.ok(url.searchParams.get('select').split(',').includes('sequence'));
      json = webcamClears ? [] : [{site_id:'cafe-demo',device_id:'pi5-01-webcam',run_id:user.id,
        started_at:'2026-12-07T10:00:00Z',sequence:webcamSequence,shop:{total:2,raw_total:1,missing:[],hold_seconds:2},status:'running',
        observed_at:new Date().toISOString(),received_at:new Date().toISOString(),
        cameras:{'1':{visible:1,zones:{demo_area:1}}}}];
    }
    else if (url.pathname === '/rest/v1/rpc/can_clear_demo_webcam') json = member;
    else if (url.pathname === '/rest/v1/rpc/clear_demo_webcam_history') {
      assert.ok(member);
      assert.deepEqual(req.postDataJSON(), {});
      webcamClears++;
      json = 16;
    }
    else if (url.pathname.startsWith('/rest/v1/rpc/') && req.postDataJSON()?.p_device_id === 'pi5-01-webcam') {
      assert.ok(['physical_count_history','recent_physical_doorway_events'].includes(url.pathname.split('/').pop()));
      assert.equal(req.postDataJSON().p_site_id,'cafe-demo');
      json = [];
    }
    else if (url.pathname === '/rest/v1/rpc/physical_count_history') {
      assert.equal(member,true);
      const {p_site_id,p_device_id,p_minutes} = req.postDataJSON();
      assert.equal(p_site_id,'cafe-demo');
      assert.equal(p_device_id,'pi5-01');
      const step = new Map([[30,1],[60,2],[360,10],[720,20],[1440,30]]).get(p_minutes);
      assert.ok(step);
      historyRequests.push(p_minutes);
      const start = Date.now() - p_minutes*60000;
      json = Array.from({length:p_minutes/step},(_,i)=>({
        bucket_start:new Date(start+i*step*60000),bucket_end:new Date(start+(i+1)*step*60000),
        shop_peak:i===0?null:7,areas:{'1':{shoes:0},'2':{barista:1,side_counter:2},'4':{storage:null}}
      }));
    }
    else if (url.pathname === '/rest/v1/rpc/recent_physical_doorway_events') {
      assert.equal(member,true);
      assert.deepEqual(req.postDataJSON(), {p_site_id:'cafe-demo',p_device_id:'pi5-01'});
      eventReads++;
      json = [{window_start:'2026-12-05T16:05:11Z',window_end:'2026-12-05T16:05:21Z',
        camera_id:1,entered:2,exited:1}];
    }
    else if (url.pathname === '/rest/v1/rpc/physical_count_date_history') {
      assert.equal(member,true);
      const {p_site_id,p_device_id,p_from,p_through} = req.postDataJSON();
      assert.equal(p_site_id,'cafe-demo');
      assert.equal(p_device_id,'pi5-01');
      customRequests.push([p_from,p_through]);
      const start = Date.parse(p_from+'T00:00:00+03:00');
      const count = p_from === p_through ? 48 : 36;
      const hours = count === 48 ? 0.5 : 2;
      json = Array.from({length:count},(_,i)=>({bucket_start:new Date(start+i*hours*3600000),
        bucket_end:new Date(start+(i+1)*hours*3600000),shop_peak:9,areas:{'2':{side_counter:5}}}));
    }
    else if (url.pathname === '/rest/v1/physical_camera_state') {
      json = [{shop:{total:7,raw_total:4,missing:[4],hold_seconds:2},
        status:'running',observed_at:new Date().toISOString(),received_at:new Date().toISOString(),
        cameras:{'1':{visible:0,zones:{entered:3,exited:1}},'2':{visible:4,zones:{barista:1,side_counter:2}},
          '4':{visible:null,zones:{storage:null}}}}];
    }
    else throw new Error('Unexpected endpoint ' + url.pathname);
    await route.fulfill({status: 200, headers, body: JSON.stringify(json)});
  });
  await page.routeWebSocket('**/*', socket => {
    socket.onMessage(message => {
      const [join, ref, topic, event, payload] = JSON.parse(String(message));
      if (event !== 'phx_join') return;
      const subscribed = payload.config.postgres_changes.map(filter => ({...filter, id: 1}));
      assert.equal(subscribed[0].filter, 'site_id=eq.cafe-demo');
      socket.send(JSON.stringify([join, ref, topic, 'phx_reply', {status: 'ok', response: {postgres_changes: subscribed}}]));
      publish = newRow => {
        const data = {schema: 'public', table: 'cafe_live_state', type: 'UPDATE', columns: [],
          record: newRow, old_record: {}, commit_timestamp: newRow.received_at};
        socket.send(JSON.stringify([join, null, topic, 'postgres_changes', {ids: [1], data}]));
      };
    });
  });

  await page.goto(base + '/dashboard.html#live');
  await page.getByRole('heading', {name: 'Live cameras'}).waitFor();
  assert.equal(await page.locator('#liveReading').isVisible(), false);
  assert.equal(reads, 0);
  await page.locator('#liveLogin').waitFor({state: 'visible'});
  await page.fill('#liveEmail', user.email);
  await page.fill('#livePassword', 'fixture');
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await contains(page, '#liveNotice', 'needs viewer access');
  assert.equal(reads, 0);
  member = true;
  assert.equal(eventReads,0);
  await page.getByRole('button', {name: 'Try again'}).click();
  await contains(page, '#physicalTotal', '7');
  assert.ok(await page.locator('#physicalShop').isVisible());
  const cameraOne = page.locator('#physicalGroups section').filter({has:page.getByRole('heading',{name:'Camera 1',exact:true})});
  assert.match(await cameraOne.innerText(), /Visible people\s+0/);
  assert.ok(await cameraOne.isVisible());
  await contains(page, '#doorwayEventsList','Entered: 2 · Exit: 1');
  assert.match(await page.locator('#doorwayEventsList').innerText(), /19:05:11.*19:05:21/);
  assert.ok(await page.locator('#liveView #doorwayEvents').isVisible());
  assert.match(await page.locator('#physicalGroups').innerText(), /Camera 4\s+Visible people\s+Unavailable/);
  assert.equal(await page.locator('#liveView #liveReading').count(),0);
  assert.equal(await page.getByRole('heading',{name:'Recorded café replay'}).count(),0);
  assert.equal(reads, 0);
  assert.match(await page.locator('#shopCoverage').innerText(),/Partial count.*Camera 4/);
  await contains(page,'#areaBarCharts','shoes');
  assert.equal(await page.locator('#shopBarChart .count-bin').count(),30);
  assert.equal(await page.locator('#shopBarChart .no-reading').count(),1);
  await page.locator('#countCameraButtons').getByRole('button',{name:'Camera 2'}).click();
  await contains(page,'#areaBarCharts','side counter');
  assert.equal(await page.locator('#areaBarCharts figcaption').count(),2);
  for (const [name, step] of [['1 hour',2],['6 hours',10],['12 hours',20],['1 day',30],['30 minutes',1]]) {
    await page.getByRole('button',{name,exact:true}).click();
    await contains(page,'#areaHistoryNote','per '+step+'-minute');
  }
  assert.deepEqual(historyRequests,[30,60,360,720,1440,30]);
  const customButton = page.getByRole('button',{name:'Custom range',exact:true});
  await customButton.click();
  await page.getByLabel('Start date').fill('2024-02-28');
  await page.getByLabel('End date').fill('2024-02-27');
  await page.getByRole('button',{name:'Apply dates'}).click();
  assert.deepEqual(customRequests,[]);
  await page.getByLabel('End date').fill('2024-03-01');
  await page.getByRole('button',{name:'Apply dates'}).click();
  await contains(page,'#countHistoryStatus','2024-02-28 – 2024-03-01');
  assert.equal(await customButton.getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('#shopBarChart .count-bin').count(),36);
  await contains(page,'#areaBarCharts','5 people');
  await contains(page,'#shopBarChart .count-detail','9 people');
  await contains(page,'#shopBarChart .count-times','28 Feb 2024');
  await page.getByLabel('Start date').fill('2024-03-01');
  await page.getByRole('button',{name:'Apply dates'}).click();
  await contains(page,'#countHistoryStatus','2024-03-01 – 2024-03-01');
  assert.deepEqual(customRequests,[['2024-02-28','2024-03-01'],['2024-03-01','2024-03-01']]);
  await page.setViewportSize({width:375,height:800});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button',{name:'30 minutes',exact:true}).click();
  await contains(page,'#areaHistoryNote','per 1-minute');
  assert.equal(await page.locator('#countDateForm').isVisible(),false);
  await page.locator('#shopBarChart [role=slider]').press('Home');
  await contains(page,'#shopBarChart .count-detail','No reading');
  await page.locator('#areaBarCharts [role=slider]').first().press('End');
  await contains(page,'#areaBarCharts .count-detail','1 person');
  await page.getByRole('button', {name:'Live Replay',exact:true}).click();
  await contains(page, '#liveRoom', '12');
  await contains(page, '#liveCondition', 'Up to date');
  const proof = JSON.parse(await page.locator('#dbProof').textContent());
  assert.equal(proof.run_id, row.run_id);
  assert.equal(proof.sequence, row.sequence);
  assert.deepEqual(proof.counts, row.counts);
  await page.locator('#live-replayView').getByText('Payload', {exact:true}).click();
  const payload = page.getByLabel('Replay payload from Supabase');
  for (const width of [1280, 375]) {
    await page.setViewportSize({width, height:800});
    assert.ok(await payload.isVisible());
    assert.ok(await payload.evaluate(box => box.scrollHeight <= box.clientHeight && box.scrollWidth <= box.clientWidth));
  }
  assert.match(await page.locator('#liveGroups').innerText(), /High table · Camera 4\s+Out of view/);
  assert.match(await page.locator('#liveGroups').innerText(), /People in line\s+0/);
  assert.match(await page.locator('#liveGroups').innerText(), /Table 1\s+4/);
  assert.match(await page.locator('#liveGroups').innerText(), /Entered\s+Unavailable/);
  assert.doesNotMatch(await page.locator('#liveGroups').innerText(), /At entrance/);
  await page.setViewportSize({width: 375, height: 800});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  // Wait for the subscribed callback's catch-up read before exercising the WebSocket alone.
  await page.waitForFunction(() => performance.getEntriesByType('resource')
    .filter(x => x.name.includes('/rest/v1/cafe_live_state')).length >= 2);
  row = currentState(3, 2);
  for (const area of ['room_visible', 'table1']) {
    row.counts = {...row.counts, [area]: null};
    row.availability = {...row.availability, [area]: 'missing_frame'};
  }
  publish(row);
  await contains(page, '#liveRoom', '—');
  assert.equal(await page.locator('#physicalShop').isVisible(),false);
  assert.match(await page.locator('#liveGroups').innerText(), /Table 1\s+—/);
  assert.match(await page.locator('#liveGroups').innerText(), /People in line\s+0/);
  row = currentState(200, 3, {produced_at: new Date(Date.now() - 45000).toISOString()});
  row.counts = {...row.counts, entered: 2, exited: 1};
  publish(row);
  await contains(page, '#liveClip', 'Clip 200');
  await contains(page, '#liveCondition', 'Updates delayed');
  assert.match(await page.locator('#liveGroups').innerText(), /High table · Camera 4\s+1/);
  assert.match(await page.locator('#liveGroups').innerText(), /Outside all zones · estimate\s+1/);
  assert.match(await page.locator('#liveGroups').innerText(), /Entered\s+2\s+Exited\s+1/);

  // A lagging snapshot cannot rewind the row delivered by Realtime.
  row = currentState(3, 2);
  const nextRead = page.waitForResponse(r => r.url().includes('/rest/v1/cafe_live_state'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await nextRead;
  assert.match(await page.locator('#liveClip').innerText(), /Clip 200/);
  row = currentState(200, 4, {status: 'finished'});
  // No socket update here. The normal fallback poll must discover the final state.
  await page.waitForFunction(() => document.getElementById('liveCondition').textContent === 'Finished',
    undefined, {timeout: 15000});
  await page.reload();
  await contains(page, '#liveCondition', 'Finished');
  await page.evaluate(() => { location.hash = 'operator-replay'; });
  assert.ok(await page.locator('#live-replayView').isVisible());
  assert.equal(await page.locator('#doorwayEvents').isVisible(),false);
  await page.getByRole('button', {name: 'Live', exact: true}).click();
  await contains(page,'#physicalGroups','side counter');
  await contains(page,'#liveView #doorwayEventsList','Entered: 2');
  await contains(page,'#physicalTotal','7');
  assert.match(await page.locator('#physicalGroups').innerText(), /Visible people\s+4/);
  assert.equal(await page.locator('#liveReading').isVisible(), false);
  await page.getByRole('button', {name:'Live Demo Webcam',exact:true}).click();
  await contains(page,'#live-webcamView #physicalTotal','2');
  await contains(page,'#physicalGroups','demo area');
  await contains(page,'#doorwayEventsStatus','No doorway crossings');
  assert.equal(await page.locator('#doorwayEventsList li').count(),0);
  assert.equal(await page.locator('#shopHeading').textContent(),'People in webcam view');
  await page.locator('#live-webcamView').getByText('Payload',{exact:true}).click();
  const webcamPayload = page.getByLabel('Webcam payload from Supabase');
  assert.ok(await webcamPayload.isVisible());
  const webcamRow = JSON.parse(await webcamPayload.innerText());
  assert.equal(webcamRow.device_id,'pi5-01-webcam');
  assert.equal(webcamRow.sequence,41);
  assert.deepEqual(webcamRow.cameras['1'].zones,{demo_area:1});
  assert.equal(webcamRow.shop.total,2);
  assert.ok(await webcamPayload.evaluate(box => box.scrollHeight <= box.clientHeight && box.scrollWidth <= box.clientWidth));
  webcamSequence++;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await contains(page,'#webcamPayloadSummary','sequence 42');
  assert.equal(JSON.parse(await webcamPayload.innerText()).sequence,42);
  await page.reload();
  await contains(page,'#live-webcamView #physicalTotal','2');
  const clearWebcam = page.getByRole('button', {name:'Clear webcam history'});
  page.once('dialog', dialog => dialog.dismiss());
  await clearWebcam.click();
  assert.equal(webcamClears, 0);
  page.once('dialog', dialog => dialog.accept());
  await clearWebcam.click();
  await contains(page, '#webcamClearResult', 'Cleared 16 webcam readings.');
  await contains(page, '#physicalNotice', 'Start Live Webcam');
  assert.equal(await page.locator('#webcamPayloadPanel').isVisible(),false);
  assert.equal(await webcamPayload.textContent(),'');
  assert.equal(await page.locator('#physicalGroups section').count(), 0);
  await page.getByRole('button', {name: 'Live', exact: true}).click();
  await contains(page, '#physicalTotal', '7');
  assert.equal(await clearWebcam.isVisible(), false);
  assert.equal(await page.locator('#shopHeading').textContent(),'Total in shop · Physical cameras');
  assert.equal(await page.locator('#liveReading').isVisible(), false);
  await page.getByRole('button', {name: 'Sign out'}).click();
  await page.locator('#liveLogin').waitFor({state: 'visible'});
  assert.equal(await page.locator('#liveReading').isVisible(), false);
  assert.equal(await page.locator('#liveRoom').textContent(), '');
  assert.equal(await page.locator('#physicalShop').isVisible(), false);
  assert.equal(await page.locator('#physicalGroups section').count(),0);
  assert.equal(await page.locator('#doorwayEventsList li').count(),0);
  assert.equal(await page.locator('#countHistory').isVisible(),false);
  assert.equal(await page.locator('#countHistory .count-chart').count(),0);
  await page.getByRole('button', {name: 'Daily', exact: true}).click();
  await page.getByRole('button', {name: 'Play replay'}).click();
  await contains(page, '#play', 'Pause');
  for (const name of ['Weekly', 'History']) {
    await page.getByRole('button', {name, exact: true}).click();
    await page.locator('#' + name.toLowerCase() + 'View').waitFor({state: 'visible'});
  }
  assert.deepEqual(errors, []);
});
