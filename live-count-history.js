const el = id => document.getElementById(id);
const clock = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Bahrain', hour:'2-digit', minute:'2-digit'});
const stamp = new Intl.DateTimeFormat('en-GB', {
  timeZone:'Asia/Bahrain', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit', second:'2-digit'
});
const numberSort = new Intl.Collator('en', {numeric:true});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function barChart(label, rows, values, ceiling) {
  const chart = element('figure', null, 'count-chart');
  const caption = element('figcaption', label);
  const plot = element('div', null, 'count-plot');
  plot.tabIndex = 0;
  plot.setAttribute('role', 'slider');
  plot.setAttribute('aria-label', label + ' by time');
  plot.setAttribute('aria-valuemin', '1');
  plot.setAttribute('aria-valuemax', String(rows.length));
  for (const value of values) {
    const bin = element('span', null, 'count-bin');
    bin.setAttribute('aria-hidden', 'true');
    if (value == null) bin.classList.add('no-reading');
    else {
      const bar = element('span', null, 'count-bar');
      bar.style.height = (100 * value / ceiling) + '%';
      bin.append(bar);
    }
    plot.append(bin);
  }
  const frame = element('div', null, 'count-frame');
  const scale = element('div', null, 'count-scale');
  scale.setAttribute('aria-hidden','true');
  scale.append(element('span', ceiling), element('span', '0'));
  frame.append(scale, plot);
  const times = element('div', null, 'count-times');
  times.append(element('span', clock.format(new Date(rows[0].bucket_start))),
    element('span', clock.format(new Date(rows.at(-1).bucket_end))));
  const detail = element('div', null, 'count-detail');
  let selected = -1;
  function inspect(index) {
    index = Math.max(0, Math.min(rows.length - 1, index));
    if (index === selected) return;
    if (selected >= 0) plot.children[selected].classList.remove('inspected');
    selected = index;
    plot.children[index].classList.add('inspected');
    const value = values[index];
    const row = rows[index];
    detail.textContent = stamp.formatRange(new Date(row.bucket_start),new Date(row.bucket_end)) +
      ' · ' + (value == null ? 'No reading' : value + (value === 1 ? ' person' : ' people'));
    plot.setAttribute('aria-valuenow', String(index+1));
    plot.setAttribute('aria-valuetext', detail.textContent);
  }
  function point(event) {
    const rect = plot.getBoundingClientRect();
    inspect(Math.floor((event.clientX - rect.left) / rect.width * rows.length));
  }
  plot.onpointerdown = point;
  plot.onpointermove = e => { if (e.pointerType === 'mouse') point(e); };
  plot.onkeydown = e => {
    const positions = {ArrowLeft:selected-1,ArrowRight:selected+1,Home:0,End:rows.length-1};
    if (Object.hasOwn(positions, e.key)) {
      e.preventDefault();
      inspect(positions[e.key]);
    }
  };
  inspect(rows.length-1);
  chart.append(caption,frame,times,detail);
  return chart;
}

export class CountHistory {
  constructor(client, site, device) {
    this.client = client;
    this.site = site;
    this.device = device;
    this.minutes = 30;
    this.camera = '1';
    this.currentAreas = {};
    this.rows = [];
    this.lastRead = 0;
    el('countHistory').hidden = false;
    this.markRange();
    el('countRangeButtons').onclick = event => {
      const minutes = Number(event.target.closest('button')?.dataset.minutes);
      if (!minutes || this.minutes === minutes) return;
      this.minutes = minutes;
      this.lastRead = 0;
      this.pending = null;
      this.rows = [];
      this.markRange();
      this.render();
      void this.refresh();
    };
    el('countCameraButtons').onclick = event => {
      const camera = event.target.closest('button')?.dataset.camera;
      if (!camera || this.camera === camera) return;
      this.camera = camera;
      this.renderAreas();
    };
  }

  markRange() {
    for (const button of el('countRangeButtons').children) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.minutes) === this.minutes));
    }
  }

  setCameras(cameras) {
    const areas = Object.fromEntries(Object.entries(cameras).map(([id, camera]) =>
      [id, Object.keys(camera.zones ?? {}).filter(name => name !== 'entered' && name !== 'exited').sort()]));
    if (JSON.stringify(areas) !== JSON.stringify(this.currentAreas)) {
      this.currentAreas = areas;
      this.renderAreas();
    }
  }

  async refresh() {
    if (this.pending || Date.now()-this.lastRead < 60_000) return;
    // Keep the selected interval stable while someone inspects a bar with the keyboard.
    if (this.lastRead && document.activeElement?.matches('#countHistory .count-plot')) return;
    const request = this.client.rpc('physical_count_history',
      {p_site_id:this.site, p_device_id:this.device, p_minutes:this.minutes});
    this.pending = request;
    if (!this.rows.length) el('countHistoryStatus').textContent = 'Loading count history…';
    try {
      const {data,error} = await request;
      if (this.pending !== request) return;
      if (error) throw error;
      this.rows = data;
      this.lastRead = Date.now();
      el('countHistoryStatus').textContent = data.length ? '' : 'No history available for this range.';
      this.render();
    } catch {
      if (this.pending === request) el('countHistoryStatus').textContent = 'Count history could not refresh. Retrying…';
    } finally {
      if (this.pending === request) this.pending = null;
    }
  }

  renderAreas() {
    const names = new Map(Object.entries(this.currentAreas).map(([id,zones]) => [id,new Set(zones)]));
    for (const row of this.rows) {
      for (const [id,zones] of Object.entries(row.areas)) {
        if (!names.has(id)) names.set(id,new Set());
        for (const zone of Object.keys(zones)) names.get(id).add(zone);
      }
    }
    const ids = Array.from(names.keys()).sort(numberSort.compare);
    if (ids.length && !names.has(this.camera)) this.camera = ids[0];
    const controls = el('countCameraButtons');
    if (ids.join(',') !== Array.from(controls.children, b=>b.dataset.camera).join(',')) {
      controls.replaceChildren(...ids.map(id => {
        const button = element('button','Camera '+id);
        button.type = 'button';
        button.dataset.camera = id;
        return button;
      }));
    }
    for (const button of controls.children) button.setAttribute('aria-pressed', String(button.dataset.camera === this.camera));
    const charts = el('areaBarCharts');
    charts.replaceChildren();
    if (!this.rows.length) return;
    const zones = Array.from(names.get(this.camera) ?? []).sort(numberSort.compare);
    if (!zones.length) {
      charts.append(element('p','No area readings for this camera in this range.','sub'));
      return;
    }
    const series = zones.map(zone => this.rows.map(row => {
      const peak = row.areas[this.camera]?.[zone];
      return Number.isInteger(peak) ? peak : null;
    }));
    const ceiling = Math.max(1,...series.flat().filter(Number.isFinite));
    charts.replaceChildren(...zones.map((zone,i) => barChart(zone.replaceAll('_',' '),this.rows,series[i],ceiling)));
  }

  render() {
    const shop = el('shopBarChart');
    shop.replaceChildren();
    this.renderAreas();
    if (!this.rows.length) {
      el('areaHistoryNote').textContent = '';
      return;
    }
    const first = this.rows[0];
    const step = Math.round((Date.parse(first.bucket_end)-Date.parse(first.bucket_start))/60_000);
    el('areaHistoryNote').textContent = 'Peak people per '+step+'-minute interval · Bahrain time. Striped intervals have no reading.';
    const totals = this.rows.map(row => row.shop_peak);
    shop.append(barChart('Shop total',this.rows,totals,Math.max(1,...totals.filter(Number.isFinite))));
  }

  close() {
    this.pending = null;
    el('countHistory').hidden = true;
    el('countRangeButtons').onclick = el('countCameraButtons').onclick = null;
    for (const id of ['countCameraButtons','areaBarCharts','shopBarChart','areaHistoryNote','countHistoryStatus']) {
      el(id).replaceChildren();
    }
  }
}
