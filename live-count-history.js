const el = id => document.getElementById(id);
const clock = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Bahrain', hour:'2-digit', minute:'2-digit'});
const stamp = new Intl.DateTimeFormat('en-GB', {
  timeZone:'Asia/Bahrain', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit', second:'2-digit'
});
const numberSort = new Intl.Collator('en', {numeric:true});
const bahrainDay = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Bahrain',year:'numeric',month:'2-digit',day:'2-digit'});
const dateClock = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Bahrain',day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function barChart(label, rows, values, ceiling, axisClock) {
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
  times.append(element('span', axisClock.format(new Date(rows[0].bucket_start))),
    element('span', axisClock.format(new Date(rows.at(-1).bucket_end))));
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
    this.dates = null;
    this.camera = '1';
    this.currentAreas = {};
    this.rows = [];
    this.lastRead = 0;
    el('countHistory').hidden = false;
    this.markRange();
    const form = el('countDateForm'), from = el('countFrom'), through = el('countThrough');
    const updateLimits = () => {
      from.max = through.max = bahrainDay.format(new Date());
      through.min = from.value;
    };
    from.oninput = updateLimits;
    form.onsubmit = event => {
      event.preventDefault();
      updateLimits();
      if (form.reportValidity()) this.selectRange(null, {from:from.value,through:through.value});
    };
    el('countRangeButtons').onclick = event => {
      const button = event.target.closest('button');
      if (!button) return;
      if (button === el('countCustom')) {
        form.hidden = !form.hidden;
        button.setAttribute('aria-expanded',String(!form.hidden));
        if (!form.hidden) {
          if (!from.value) from.value = through.value = bahrainDay.format(new Date());
          updateLimits();
          from.focus();
        }
      } else {
        form.hidden = true;
        el('countCustom').setAttribute('aria-expanded','false');
        this.selectRange(Number(button.dataset.minutes),null);
      }
    };
    el('countCameraButtons').onclick = event => {
      const camera = event.target.closest('button')?.dataset.camera;
      if (!camera || this.camera === camera) return;
      this.camera = camera;
      this.renderAreas();
    };
  }

  selectRange(minutes, dates) {
    if (minutes === this.minutes && dates?.from === this.dates?.from && dates?.through === this.dates?.through) return;
    this.minutes = minutes;
    this.dates = dates;
    this.pending = null;
    this.rows = [];
    this.lastRead = 0;
    this.markRange();
    this.render();
    void this.refresh();
  }

  markRange() {
    for (const button of el('countRangeButtons').children) {
      const active = button.dataset.minutes ? Number(button.dataset.minutes) === this.minutes : Boolean(this.dates);
      button.setAttribute('aria-pressed', String(active));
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
    if (this.dates && this.lastRead && this.dates.through < bahrainDay.format(this.lastRead)) return;
    // Keep the selected interval stable while someone inspects a bar with the keyboard.
    if (this.lastRead && document.activeElement?.matches('#countHistory .count-plot')) return;
    const scope = {p_site_id:this.site,p_device_id:this.device};
    const request = this.dates
      ? this.client.rpc('physical_count_date_history',{...scope,p_from:this.dates.from,p_through:this.dates.through})
      : this.client.rpc('physical_count_history',{...scope,p_minutes:this.minutes});
    this.pending = request;
    if (!this.rows.length) el('countHistoryStatus').textContent = 'Loading count history…';
    try {
      const {data,error} = await request;
      if (this.pending !== request) return;
      if (error) throw error;
      this.rows = data;
      this.lastRead = Date.now();
      const noReadings = !data.some(row => row.shop_peak != null || Object.keys(row.areas).length);
      const label = this.dates ? this.dates.from + ' – ' + this.dates.through + ' · Bahrain time' : '';
      el('countHistoryStatus').textContent = [label,noReadings ? 'No readings for this range.' : ''].filter(Boolean).join(' · ');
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
    charts.replaceChildren(...zones.map((zone,i) => barChart(zone.replaceAll('_',' '),this.rows,series[i],ceiling,this.dates ? dateClock : clock)));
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
    const step = Math.max(1,Math.round((Date.parse(first.bucket_end)-Date.parse(first.bucket_start))/60_000));
    const unit = step % 1440 === 0 ? step/1440+'-day' : step % 60 === 0 ? step/60+'-hour' : step+'-minute';
    el('areaHistoryNote').textContent = 'Peak people per '+unit+' interval · Bahrain time. Striped intervals have no reading.';
    const totals = this.rows.map(row => row.shop_peak);
    shop.append(barChart(el('shopHistoryHeading').textContent,this.rows,totals,Math.max(1,...totals.filter(Number.isFinite)),this.dates ? dateClock : clock));
  }

  close() {
    this.pending = null;
    el('countHistory').hidden = true;
    el('countRangeButtons').onclick = el('countCameraButtons').onclick = null;
    el('countDateForm').onsubmit = el('countFrom').oninput = null;
    el('countDateForm').reset();
    el('countDateForm').hidden = true;
    el('countCustom').setAttribute('aria-expanded','false');
    for (const id of ['countCameraButtons','areaBarCharts','shopBarChart','areaHistoryNote','countHistoryStatus']) {
      el(id).replaceChildren();
    }
  }
}
