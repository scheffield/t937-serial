import './lib/d3.v7.min.js';

const SAMPLE_INTERVAL = 6;
const DEFAULT_DURATION = 120;
const DEFAULT_TEMP = 24;

const x = d3.scaleLinear([0, DEFAULT_DURATION]).nice(30);
const y = d3.scaleLinear([0, 350]).nice(25);
const line = d3.line(d => x(d[0]), d => y(d[1]));

const marginx = 3 * parseFloat(getComputedStyle(document.documentElement).fontSize);
const marginy = 2 * parseFloat(getComputedStyle(document.documentElement).fontSize);

const svg = d3.select('#plot');
const durationInput = document.getElementById('plot_duration');
const editor = document.getElementById('curve_editor');
const editorTitle = document.getElementById('curve_editor_title');
const editorBody = document.getElementById('curve_editor_body');
const editorAdd = document.getElementById('curve_add');
let minDuration = +durationInput.value || DEFAULT_DURATION;
let nextPointId = 1;

const xa = svg.append('g');
const ya = svg.append('g');

export const PLOTS = {};
export let ACTIVE = null;

const sec = d3.format('02');
const min = d3.format(' ');
const minsec = v => `${min(Math.floor(v / 60))}:${sec(Math.floor(v % 60))}`;
const degc = v => `${Math.floor(v)}°C`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const cubic = (a, b, c, d, t) => {
  const mt = 1 - t;
  return mt * mt * mt * a + 3 * mt * mt * t * b + 3 * mt * t * t * c + t * t * t * d;
};

const crosshair = svg.append('g')
  .attr('display', 'none')
  .attr('color', '#00000080')
  .attr('font-size', 10)
  .attr('font-family', 'sans-serif')
  .attr('stroke-width', 0.5);
crosshair.append('text')
  .attr('id', 'ctextx')
  .attr('y', marginy)
  .attr('dx', '0.32em')
  .attr('dy', '1em')
  .attr('fill', 'currentColor');
crosshair.append('text')
  .attr('id', 'ctexty')
  .attr('x', marginx)
  .attr('dx', '0.32em')
  .attr('dy', '-0.32em')
  .attr('fill', 'currentColor');
crosshair.append('line')
  .attr('id', 'clinex')
  .attr('stroke', 'currentColor');
crosshair.append('line')
  .attr('id', 'cliney')
  .attr('stroke', 'currentColor');

const editHint = svg.append('text')
  .attr('display', 'none')
  .attr('class', 'edit-hint')
  .attr('text-anchor', 'end')
  .text('double-click graph to add a point');

const normalizeSideHandle = (handle, side) => {
  if (!Number.isFinite(+handle?.dt)) return null;

  const sign = side === 'out' ? 1 : -1;
  return {
    dt: sign * Math.abs(+handle.dt),
    dtemp: 0,
  };
};

const createPoint = (t, temp, handles={}) => ({
  id: `p${nextPointId++}`,
  t: +t,
  temp: +temp,
  in: normalizeSideHandle(handles.in, 'in'),
  out: normalizeSideHandle(handles.out, 'out'),
});

const sortPoints = (points) => points.sort((a, b) => a.t - b.t);

const symmetricHandleLength = (point) => {
  const candidates = [];
  if (Number.isFinite(+point.handle)) candidates.push(Math.abs(+point.handle));
  if (Number.isFinite(+point.sharpness)) candidates.push(Math.abs(+point.sharpness));
  return candidates.length ? Math.max(...candidates) : null;
};

const normalizePoint = (point) => {
  if (Array.isArray(point)) return createPoint(point[0], point[1]);
  const symmetric = symmetricHandleLength(point);
  return createPoint(
    point.t,
    point.temp,
    {
      in: point.in ?? (symmetric === null ? null : { dt: -symmetric }),
      out: point.out ?? (symmetric === null ? null : { dt: symmetric }),
    }
  );
};

const defaultCurveData = () => [[0, DEFAULT_TEMP], [DEFAULT_DURATION, DEFAULT_TEMP]];

const curveFromData = (data) => ({
  type: 'bezier',
  points: sortPoints((data?.length > 1 ? data : defaultCurveData()).map(normalizePoint)),
});

const segment = (points, i, side) => {
  if (side === 'out' && points[i + 1]) return { left: i, right: i + 1 };
  if (side === 'in' && points[i - 1]) return { left: i - 1, right: i };
  return null;
};

const rawHandleLength = (points, i, side) => {
  const handle = points[i][side];
  if (Number.isFinite(+handle?.dt)) return Math.max(0, Math.abs(+handle.dt));

  const s = segment(points, i, side);
  if (!s) return 0;
  return Math.max(0, (points[s.right].t - points[s.left].t) / 3);
};

const segmentHandleLengths = (points, left) => {
  const right = left + 1;
  const span = Math.max(0, points[right].t - points[left].t);
  let out = Math.min(rawHandleLength(points, left, 'out'), span);
  let inn = Math.min(rawHandleLength(points, right, 'in'), span);

  if (out + inn > span && out + inn > 0) {
    const scale = span / (out + inn);
    out *= scale;
    inn *= scale;
  }

  return { out, in: inn };
};

const sideHandleLength = (points, i, side) => {
  const s = segment(points, i, side);
  if (!s) return 0;

  const lengths = segmentHandleLengths(points, s.left);
  return side === 'out' ? lengths.out : lengths.in;
};

const control = (points, i, side) => {
  const point = points[i];
  const sign = side === 'out' ? 1 : -1;
  const dt = sideHandleLength(points, i, side);
  return [point.t + sign * dt, point.temp + sign * dt * tangentSlope(points, i)];
};

const tangentSlope = (points, i) => {
  const prev = points[i - 1];
  const point = points[i];
  const next = points[i + 1];

  if (prev && next && next.t !== prev.t) return (next.temp - prev.temp) / (next.t - prev.t);
  if (next && next.t !== point.t) return (next.temp - point.temp) / (next.t - point.t);
  if (prev && point.t !== prev.t) return (point.temp - prev.temp) / (point.t - prev.t);
  return 0;
};

const segmentControls = (points, i) => {
  return [
    control(points, i, 'out'),
    control(points, i + 1, 'in'),
  ];
};

const setHandleFromAbsolute = (points, i, side, time) => {
  const point = points[i];
  const s = segment(points, i, side);
  if (!s) return;

  const span = Math.max(0, points[s.right].t - points[s.left].t);
  const otherSide = side === 'out' ? 'in' : 'out';
  const otherIndex = side === 'out' ? s.right : s.left;
  const otherLength = rawHandleLength(points, otherIndex, otherSide);
  const length = clamp(Math.abs(time - point.t), 0, Math.max(0, span - otherLength));
  const sign = side === 'out' ? 1 : -1;
  point[side] = { dt: sign * length, dtemp: 0 };
};

const curvePath = (points) => {
  if (!points.length) return '';
  if (points.length === 1) return `M${x(points[0].t)},${y(points[0].temp)}`;

  let d = `M${x(points[0].t)},${y(points[0].temp)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const [c1, c2] = segmentControls(points, i);
    d += `C${x(c1[0])},${y(c1[1])} ${x(c2[0])},${y(c2[1])} ${x(p1.t)},${y(p1.temp)}`;
  }
  return d;
};

const solveSegment = (points, i, time) => {
  const p0 = points[i];
  const p1 = points[i + 1];
  const [c1, c2] = segmentControls(points, i);
  let lo = 0;
  let hi = 1;

  for (let n = 0; n < 24; n++) {
    const mid = (lo + hi) / 2;
    if (cubic(p0.t, c1[0], c2[0], p1.t, mid) < time) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const t = (lo + hi) / 2;
  return cubic(p0.temp, c1[1], c2[1], p1.temp, t);
};

const evaluateCurve = (curve, time) => {
  const points = sortPoints(curve.points);
  if (!points.length) return DEFAULT_TEMP;
  if (points.length === 1 || time <= points[0].t) return points[0].temp;
  if (time >= points[points.length - 1].t) return points[points.length - 1].temp;

  const i = points.findIndex((point, idx) => idx < points.length - 1 && time <= points[idx + 1].t);
  return solveSegment(points, Math.max(0, i), time);
};

const sampleCurve = (curve, interval=SAMPLE_INTERVAL) => {
  const points = sortPoints(curve.points);
  if (!points.length) return [];

  const duration = Math.max(0, points[points.length - 1].t);
  const count = Math.max(1, Math.ceil(duration / interval));
  const samples = [];
  for (let i = 0; i < count; i++) {
    const t = i * interval;
    samples.push([t, Math.round(evaluateCurve(curve, t))]);
  }

  return samples;
};

const curveDuration = (curve) => {
  const points = sortPoints(curve.points);
  return Math.max(0, points[points.length - 1]?.t ?? 0);
};

const looksUniformSamples = (data) =>
  Array.isArray(data) &&
  data.length > 8 &&
  data.every((d, i) => i === 0 || Math.abs((d[0] - data[i - 1][0]) - SAMPLE_INTERVAL) < 0.001);

const handleData = (plot) => {
  if (plot.mode !== 'curve') return [];

  const points = plot.curve.points;
  return points.flatMap((point, i) => {
    const result = [];
    if (i > 0) result.push({ point, index: i, side: 'in', coords: control(points, i, 'in') });
    if (i < points.length - 1) result.push({ point, index: i, side: 'out', coords: control(points, i, 'out') });
    return result;
  });
};

const getAllTimes = () => d3.merge(Object.values(PLOTS).flatMap(plot => {
  if (plot.mode === 'curve') return [plot.curve.points.map(p => p.t), plot.samples.map(d => d[0])];
  return [plot.data.map(d => d[0])];
}));

const getAllTemps = () => d3.merge(Object.values(PLOTS).flatMap(plot => {
  if (plot.mode === 'curve') return [plot.curve.points.map(p => p.temp), plot.samples.map(d => d[1])];
  return [plot.data.map(d => d[1])];
}));

const updateCrosshair = ([px, py]) => {
  const [time, temp] = [x.invert(px), y.invert(py)];

  const width = svg.node().clientWidth;
  const height = svg.node().clientHeight;
  const inRange = marginx < px && px < width - marginx &&
    marginy < py && py < height - marginy;

  crosshair.attr('display', inRange ? null : 'none').lower();
  crosshair.select('#ctextx').text(minsec(time)).attr('x', px);
  crosshair.select('#ctexty').text(degc(temp)).attr('y', py);
  crosshair.select('#clinex').attr('x1', px).attr('x2', px).attr('y1', marginy).attr('y2', height - marginy);
  crosshair.select('#cliney').attr('y1', py).attr('y2', py).attr('x1', marginx).attr('x2', width - marginx);
};

const refreshEditor = () => {
  const plot = ACTIVE && PLOTS[ACTIVE];
  const show = plot?.mode === 'curve';
  editor.hidden = !show;
  if (!show) return;

  editorTitle.textContent = `${ACTIVE} points`;
  const rows = editorBody.querySelectorAll('tr');
  rows.forEach(row => row.remove());

  for (const point of plot.curve.points) {
    const row = document.createElement('tr');
    row.innerHTML = `
      <td><input type="number" min="0" step="1" value="${Math.round(point.t)}" /></td>
      <td><input type="number" min="0" max="400" step="1" value="${Math.round(point.temp)}" /></td>
      <td><button type="button">x</button></td>
    `;

    const [timeInput, tempInput] = row.querySelectorAll('input');
    const del = row.querySelector('button');
    timeInput.oninput = () => {
      point.t = Math.max(0, +timeInput.value || 0);
      sortPoints(plot.curve.points);
      update(false, false);
    };
    tempInput.oninput = () => {
      point.temp = clamp(+tempInput.value || 0, 0, 400);
      update(false, false);
    };
    del.onclick = () => {
      if (plot.curve.points.length <= 1) return;
      plot.curve.points.splice(plot.curve.points.indexOf(point), 1);
      update(false);
    };

    editorBody.append(row);
  }
};

export const addPlot = (name, options={}) => {
  const interactive = !!options.interactive;
  const plot = Object.assign({
    color: 'black',
    data: options.data ?? [],
    interactive,
    visible: true,
    mode: interactive ? 'curve' : 'series',
    curve: interactive ? curveFromData(options.data) : null,
    samples: [],
  }, options);

  if (plot.mode === 'curve') {
    plot.samples = sampleCurve(plot.curve);
    plot.data = plot.samples;
  }

  plot.root = svg.append('g')
    .attr('color', plot.color)
    .attr('fill', plot.color)
    .attr('stroke', plot.color)
    .on('click', (e) => {
      if (!plot.interactive) return;
      if (name === ACTIVE) return;

      e.preventDefault();
      toggleActive(name);
      update();
    });

  plot.path = plot.root.append('path')
    .attr('class', 'curve-path')
    .attr('fill', 'none')
    .attr('stroke-width', '2');

  if (plot.interactive) {
    plot.shadow = plot.root.append('path')
      .attr('class', 'curve-shadow')
      .attr('fill', 'none')
      .attr('stroke', 'transparent')
      .attr('stroke-width', '8');

    plot.handleLines = plot.root.append('g').attr('class', 'handles');
    plot.handlePoints = plot.root.append('g').attr('class', 'handles');
    plot.samplePoints = plot.root.append('g').attr('class', 'sample-points').attr('stroke', 'none');
    plot.anchorPoints = plot.root.append('g').attr('class', 'anchor-points').attr('stroke', 'none');
  } else if (plot.mode === 'samples') {
    plot.samplePoints = plot.root.append('g').attr('class', 'sample-points').attr('stroke', 'none');
  }

  PLOTS[name] = plot;
  return plot;
};

export const toggleActive = (name) => {
  if (ACTIVE === name) {
    ACTIVE = null;
  } else if (PLOTS[name]) {
    PLOTS[name].root.raise();
    ACTIVE = name;
  }
  refreshEditor();
};

export const setSamples = (name, samples) => {
  const plot = PLOTS[name];
  if (!plot) return;

  plot.mode = 'samples';
  plot.samples = samples.map(([t, temp]) => [t, temp]);
  plot.data = plot.samples;
  plot.curve = null;
  update(false);
};

export const resetPlot = (name) => {
  const plot = PLOTS[name];
  if (!plot) return;

  if (plot.interactive) {
    plot.mode = 'curve';
    plot.curve = curveFromData(defaultCurveData());
    plot.samples = sampleCurve(plot.curve);
    plot.data = plot.samples;
  } else {
    plot.data = [];
  }
  update(false);
};

export const getSamples = (name) => {
  const plot = PLOTS[name];
  if (!plot) return [];
  if (plot.mode === 'curve') return sampleCurve(plot.curve);
  if (plot.mode === 'samples') return plot.samples;
  return plot.data;
};

export const serialize = (name, storedName) => {
  const plot = PLOTS[name];
  if (!plot) return null;

  if (plot.mode === 'curve') {
    return {
      version: 2,
      name: storedName,
      kind: 'curve',
      curve: JSON.parse(JSON.stringify(plot.curve)),
      samples: sampleCurve(plot.curve),
      duration: curveDuration(plot.curve),
      sampleInterval: SAMPLE_INTERVAL,
    };
  }

  const samples = getSamples(name).map(([t, temp]) => [t, temp]);

  return {
    version: 2,
    name: storedName,
    kind: 'samples',
    samples,
    duration: samples.length * SAMPLE_INTERVAL,
    sampleInterval: SAMPLE_INTERVAL,
  };
};

export const loadStored = (name, stored) => {
  const plot = PLOTS[name];
  if (!plot) return;

  if (stored?.version === 2 && stored.kind === 'curve') {
    plot.mode = 'curve';
    plot.curve = {
      type: 'bezier',
      points: sortPoints((stored.curve?.points ?? [[0, DEFAULT_TEMP]]).map(normalizePoint)),
    };
    plot.samples = sampleCurve(plot.curve);
    plot.data = plot.samples;
  } else if (stored?.version === 2 && stored.kind === 'samples') {
    plot.mode = 'samples';
    plot.samples = (stored.samples ?? []).map(([t, temp]) => [t, temp]);
    plot.data = plot.samples;
    plot.curve = null;
  } else if (Array.isArray(stored?.data)) {
    if (name === 'profile' && looksUniformSamples(stored.data)) {
      plot.mode = 'samples';
      plot.samples = stored.data.map(([t, temp]) => [t, temp]);
      plot.data = plot.samples;
      plot.curve = null;
    } else {
      plot.mode = 'curve';
      plot.curve = curveFromData(stored.data);
      plot.samples = sampleCurve(plot.curve);
      plot.data = plot.samples;
    }
  }

  update(false);
};

const renderCurve = (name, plot, dur) => {
  const active = name === ACTIVE;
  const points = sortPoints(plot.curve.points);
  plot.samples = sampleCurve(plot.curve);
  plot.data = plot.samples;

  const path = curvePath(points);
  plot.path
    .attr('display', null)
    .transition().duration(dur)
    .attr('d', path);
  plot.shadow
    .attr('display', null)
    .transition().duration(dur)
    .attr('d', path);

  const handleItems = active ? handleData(plot) : [];
  plot.handleLines.selectAll('line')
    .data(handleItems, d => `${d.point.id}-${d.side}`)
    .join('line')
    .attr('x1', d => x(d.point.t))
    .attr('y1', d => y(d.point.temp))
    .attr('x2', d => x(d.coords[0]))
    .attr('y2', d => y(d.coords[1]));

  plot.handlePoints.selectAll('circle')
    .data(handleItems, d => `${d.point.id}-${d.side}`)
    .join('circle')
    .attr('cx', d => x(d.coords[0]))
    .attr('cy', d => y(d.coords[1]))
    .attr('r', 4)
    .attr('cursor', active ? 'grab' : null)
    .call(
      d3.drag()
        .filter((e) => !e.ctrlKey && !e.button && active)
        .on('start', () => plot.handlePoints.attr('cursor', 'grabbing'))
        .on('drag', function (e, d) {
          setHandleFromAbsolute(points, d.index, d.side, x.invert(e.x));
          update(false);
          updateCrosshair([e.x, e.y]);
        })
        .on('end', () => plot.handlePoints.attr('cursor', 'grab'))
    );

  plot.samplePoints.selectAll('circle')
    .data(name === 'paste' ? [] : plot.samples)
    .join('circle')
    .attr('class', 'sample-dot')
    .attr('cx', d => x(d[0]))
    .attr('cy', d => y(d[1]))
    .attr('r', 2.5);

  plot.anchorPoints.selectAll('circle')
    .data(points, d => d.id)
    .join('circle')
    .attr('class', 'anchor-dot')
    .attr('cx', d => x(d.t))
    .attr('cy', d => y(d.temp))
    .attr('r', active ? 5 : 3.5)
    .attr('cursor', active ? 'grab' : null)
    .on('dblclick', function (e, d) {
      e.stopPropagation();
      if (points.length <= 1) return;
      points.splice(points.indexOf(d), 1);
      update(false);
    })
    .call(
      d3.drag()
        .filter((e) => !e.ctrlKey && !e.button && active)
        .on('start', () => plot.anchorPoints.attr('cursor', 'grabbing'))
        .on('drag', function (e, d) {
          d.t = Math.max(0, x.invert(e.x));
          d.temp = clamp(y.invert(e.y), 0, 400);
          sortPoints(points);
          update(false);
          updateCrosshair([e.x, e.y]);
        })
        .on('end', () => plot.anchorPoints.attr('cursor', 'grab'))
    );
};

const renderSamples = (plot) => {
  plot.path.attr('display', 'none');
  plot.shadow?.attr('display', 'none');
  plot.handleLines?.selectAll('*').remove();
  plot.handlePoints?.selectAll('*').remove();
  plot.anchorPoints?.selectAll('*').remove();

  plot.samplePoints ??= plot.root.append('g').attr('class', 'sample-points').attr('stroke', 'none');
  plot.samplePoints.selectAll('circle')
    .data(plot.samples)
    .join('circle')
    .attr('class', 'sample-dot')
    .attr('cx', d => x(d[0]))
    .attr('cy', d => y(d[1]))
    .attr('r', 3);
};

const renderSeries = (plot, dur) => {
  plot.path
    .attr('display', null)
    .transition().duration(dur)
    .attr('d', line(plot.data));
};

export const update = (transition=true, refresh=true) => {
  const times = getAllTimes();
  const temps = getAllTemps();

  x.domain([0, d3.max([...times, minDuration])]).nice(30);
  y.domain([0, d3.max([...temps, 200])]).nice(25);
  durationInput.value = Math.round(x.domain()[1]);

  const dur = transition ? null : 0;

  editHint.attr('display', ACTIVE && PLOTS[ACTIVE]?.mode === 'curve' ? null : 'none');
  xa.transition().duration(dur).call(d3.axisBottom(x).tickFormat(minsec));
  ya.transition().duration(dur).call(d3.axisLeft(y).tickFormat(degc));
  for (const name of Object.keys(PLOTS)) {
    const plot = PLOTS[name];
    const { root, interactive, visible } = plot;
    root
      .attr('cursor', interactive && name !== ACTIVE ? 'pointer' : 'default')
      .attr('display', visible ? null : 'none');

    if (plot.mode === 'curve') {
      renderCurve(name, plot, dur);
    } else if (plot.mode === 'samples') {
      renderSamples(plot);
    } else {
      renderSeries(plot, dur);
    }
  }

  if (refresh) refreshEditor();
};

const onresize = () => {
  const width = svg.node().clientWidth;
  const height = svg.node().clientHeight;
  svg
    .attr('width', width)
    .attr('height', height);

  x.range([marginx, width - marginx]);
  y.range([height - marginy, marginy]);
  xa.transition().call(d3.axisBottom(x).tickFormat(minsec));
  ya.transition().call(d3.axisLeft(y).tickFormat(degc));
  editHint
    .attr('x', width - marginx)
    .attr('y', marginy)
    .attr('dy', '1em');
  update(false);

  xa.attr('transform', `translate(0, ${height - marginy})`);
  ya.attr('transform', `translate(${marginx}, 0)`);
};
window.addEventListener('resize', onresize);
durationInput.onchange = () => {
  minDuration = Math.max(10, +durationInput.value || DEFAULT_DURATION);
  update(false);
};

editorAdd.onclick = () => {
  const plot = ACTIVE && PLOTS[ACTIVE];
  if (!plot || plot.mode !== 'curve') return;

  const points = sortPoints(plot.curve.points);
  const last = points[points.length - 1] ?? { t: 0, temp: DEFAULT_TEMP };
  points.push(createPoint(last.t + 30, last.temp));
  update(false);
};

svg
  .on('mousemove', (e) => {
    updateCrosshair(d3.pointer(e));
  })
  .on('dblclick', (e) => {
    const plot = ACTIVE && PLOTS[ACTIVE];
    if (!plot || plot.mode !== 'curve') return;

    const [px, py] = d3.pointer(e);
    const [time, temp] = [Math.max(0, x.invert(px)), clamp(y.invert(py), 0, 400)];
    plot.curve.points.push(createPoint(time, temp));
    sortPoints(plot.curve.points);
    update(false);
  });

onresize();
update();
