import './lib/d3.v7.min.js';

const SAMPLE_INTERVAL = 6;
const DEFAULT_DURATION = 120;
const DEFAULT_TEMP = 24;
const DERIVATIVE_GUIDE = 1;
const ANGLE_MIN = -89;
const ANGLE_MAX = 89;

const x = d3.scaleLinear([0, DEFAULT_DURATION]).nice(30);
const y = d3.scaleLinear([0, 350]).nice(25);
const yd = d3.scaleLinear([-1, 1]).nice(5);
const line = d3.line(d => x(d[0]), d => y(d[1]));
const derivativeLine = d3.line(d => x(d[0]), d => yd(d[1]));

const marginx = 3 * parseFloat(getComputedStyle(document.documentElement).fontSize);
const marginy = 2 * parseFloat(getComputedStyle(document.documentElement).fontSize);

const svg = d3.select('#plot');
const plotPanel = document.getElementById('plot-panel');
const durationInput = document.getElementById('plot_duration');
const editor = document.getElementById('curve_editor');
const editorTitle = document.getElementById('curve_editor_title');
const editorHead = document.getElementById('curve_editor_head');
const editorBody = document.getElementById('curve_editor_body');
const editorAdd = document.getElementById('curve_add');
const undoButton = document.getElementById('undo');
const redoButton = document.getElementById('redo');
const derivativeButton = document.getElementById('derivative_toggle');
let minDuration = +durationInput.value || DEFAULT_DURATION;
let nextPointId = 1;
let pendingHistory = null;
let applyingHistory = false;
let showDerivative = false;
let resizeFrame = null;

const undoStack = [];
const redoStack = [];

const xa = svg.append('g');
const ya = svg.append('g');
const yda = svg.append('g').attr('class', 'derivative-axis').attr('display', 'none');
const derivativeGuide = svg.append('g').attr('class', 'derivative-guide').attr('display', 'none');
derivativeGuide.append('line');
derivativeGuide.append('text')
  .attr('text-anchor', 'end')
  .attr('dy', '-0.35em')
  .text('1°C/s');

export const PLOTS = {};
export let ACTIVE = null;

const sec = d3.format('02');
const min = d3.format(' ');
const minsec = v => `${min(Math.floor(v / 60))}:${sec(Math.floor(v % 60))}`;
const degc = v => `${Math.floor(v)}°C`;
const degcsec = v => `${d3.format('.2f')(v)}°C/s`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const isFiniteNumber = v => v !== null && v !== '' && Number.isFinite(+v);
const clampAngle = v => clamp(v, ANGLE_MIN, ANGLE_MAX);
const angleFromSlope = slope => clampAngle(Math.atan(slope) * 180 / Math.PI);
const slopeFromAngle = angle => Math.tan(clampAngle(angle) * Math.PI / 180);
const cubic = (a, b, c, d, t) => {
  const mt = 1 - t;
  return mt * mt * mt * a + 3 * mt * mt * t * b + 3 * mt * t * t * c + t * t * t * d;
};
const cubicDerivative = (a, b, c, d, t) => {
  const mt = 1 - t;
  return 3 * mt * mt * (b - a) + 6 * mt * t * (c - b) + 3 * t * t * (d - c);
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
  .attr('text-anchor', 'start')
  .text('double-click graph to add a point');

const normalizeSideHandle = (handle, side) => {
  if (!isFiniteNumber(handle?.dt)) return null;

  const sign = side === 'out' ? 1 : -1;
  return {
    dt: sign * Math.abs(+handle.dt),
    dtemp: 0,
  };
};

const handleAngle = (handle) => {
  if (!isFiniteNumber(handle?.dt) || !isFiniteNumber(handle?.dtemp) || +handle.dt === 0) {
    return null;
  }
  if (Math.abs(+handle.dtemp) < 1e-9) return null;

  return angleFromSlope(+handle.dtemp / +handle.dt);
};

const pointStoredAngle = (point) => {
  const angle = point?.angle ?? point?.tangentAngle;
  if (isFiniteNumber(angle)) return clampAngle(+angle);
  return handleAngle(point?.out) ?? handleAngle(point?.in);
};

const createPoint = (t, temp, handles={}) => ({
  id: `p${nextPointId++}`,
  t: +t,
  temp: +temp,
  angle: isFiniteNumber(handles.angle) ? clampAngle(+handles.angle) : null,
  in: normalizeSideHandle(handles.in, 'in'),
  out: normalizeSideHandle(handles.out, 'out'),
});

const sortPoints = (points) => points.sort((a, b) => a.t - b.t);

const symmetricHandleLength = (point) => {
  const candidates = [];
  if (isFiniteNumber(point.handle)) candidates.push(Math.abs(+point.handle));
  if (isFiniteNumber(point.sharpness)) candidates.push(Math.abs(+point.sharpness));
  return candidates.length ? Math.max(...candidates) : null;
};

const normalizePoint = (point) => {
  if (Array.isArray(point)) return createPoint(point[0], point[1]);
  const symmetric = symmetricHandleLength(point);
  return createPoint(
    point.t,
    point.temp,
    {
      angle: pointStoredAngle(point),
      in: point.in ?? (symmetric === null ? null : { dt: -symmetric }),
      out: point.out ?? (symmetric === null ? null : { dt: symmetric }),
    }
  );
};

const defaultCurveData = () => [[0, DEFAULT_TEMP], [DEFAULT_DURATION, DEFAULT_TEMP]];

const assignMissingAngles = (points) => {
  points.forEach((point, i) => {
    if (!isFiniteNumber(point.angle)) point.angle = angleFromSlope(tangentSlope(points, i));
  });
  return points;
};

const curveFromData = (data) => ({
  type: 'bezier',
  points: assignMissingAngles(sortPoints((data?.length > 1 ? data : defaultCurveData()).map(normalizePoint))),
});

const segment = (points, i, side) => {
  if (side === 'out' && points[i + 1]) return { left: i, right: i + 1 };
  if (side === 'in' && points[i - 1]) return { left: i - 1, right: i };
  return null;
};

const rawHandleLength = (points, i, side) => {
  const handle = points[i][side];
  if (isFiniteNumber(handle?.dt)) return Math.max(0, Math.abs(+handle.dt));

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

const pointAngle = (points, i) => {
  const angle = points[i]?.angle;
  if (isFiniteNumber(angle)) return clampAngle(+angle);
  return angleFromSlope(tangentSlope(points, i));
};

const setHandleLength = (points, i, side, value) => {
  const point = points[i];
  const s = segment(points, i, side);
  if (!point || !s) return;

  const span = Math.max(0, points[s.right].t - points[s.left].t);
  const otherSide = side === 'out' ? 'in' : 'out';
  const otherIndex = side === 'out' ? s.right : s.left;
  const otherLength = rawHandleLength(points, otherIndex, otherSide);
  const length = clamp(+value || 0, 0, Math.max(0, span - otherLength));
  const sign = side === 'out' ? 1 : -1;
  point[side] = { dt: sign * length, dtemp: 0 };
};

const control = (points, i, side) => {
  const point = points[i];
  const sign = side === 'out' ? 1 : -1;
  const dt = sideHandleLength(points, i, side);
  return [point.t + sign * dt, point.temp + sign * dt * slopeFromAngle(pointAngle(points, i))];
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

const allControls = (points) => points.flatMap((_, i) => (
  i < points.length - 1 ? segmentControls(points, i) : []
));

const setHandleFromAbsolute = (points, i, side, time, temp) => {
  const point = points[i];
  const s = segment(points, i, side);
  if (!s) return;

  setHandleLength(points, i, side, Math.abs(time - point.t));

  const dx = time - point.t;
  const dy = temp - point.temp;
  if (Math.abs(dx) > 1e-9) point.angle = angleFromSlope(dy / dx);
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

const curveDerivativeData = (curve) => {
  const points = sortPoints(curve.points);
  if (points.length < 2) return [];

  const data = [];
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const [c1, c2] = segmentControls(points, i);
    const steps = Math.max(8, Math.ceil((p1.t - p0.t) / 5));

    for (let j = 0; j <= steps; j++) {
      if (i > 0 && j === 0) continue;

      const t = j / steps;
      const time = cubic(p0.t, c1[0], c2[0], p1.t, t);
      const dxdt = cubicDerivative(p0.t, c1[0], c2[0], p1.t, t);
      const dydt = cubicDerivative(p0.temp, c1[1], c2[1], p1.temp, t);
      if (Math.abs(dxdt) < 1e-9) continue;

      const slope = dydt / dxdt;
      if (Number.isFinite(slope)) data.push([time, slope]);
    }
  }

  return data;
};

const samplesDerivativeData = (samples) => {
  const data = [];
  for (let i = 0; i < samples.length - 1; i++) {
    const [t0, temp0] = samples[i];
    const [t1, temp1] = samples[i + 1];
    if (t1 === t0) continue;
    data.push([(t0 + t1) / 2, (temp1 - temp0) / (t1 - t0)]);
  }
  return data;
};

const derivativeData = (plot) => {
  if (!showDerivative || !plot.visible) return [];
  if (plot.mode === 'curve') return curveDerivativeData(plot.curve);
  if (plot.mode === 'samples') return samplesDerivativeData(plot.samples);
  return [];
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
  if (plot.mode === 'curve') return [
    plot.curve.points.map(p => p.temp),
    plot.samples.map(d => d[1]),
    allControls(plot.curve.points).map(d => d[1]),
  ];
  return [plot.data.map(d => d[1])];
}));

const clone = (value) => JSON.parse(JSON.stringify(value));

const snapshotState = () => Object.fromEntries(Object.entries(PLOTS)
  .filter(([, plot]) => plot.interactive)
  .map(([name, plot]) => [name, {
    mode: plot.mode,
    curve: clone(plot.curve),
    samples: clone(plot.samples),
    data: clone(plot.data),
  }]));

const restoreState = (state) => {
  applyingHistory = true;
  for (const [name, saved] of Object.entries(state)) {
    const plot = PLOTS[name];
    if (!plot) continue;

    plot.mode = saved.mode;
    plot.curve = clone(saved.curve);
    plot.samples = clone(saved.samples);
    plot.data = clone(saved.data);
  }
  update(false);
  applyingHistory = false;
  updateHistoryControls();
};

const updateHistoryControls = () => {
  if (undoButton) undoButton.disabled = undoStack.length === 0;
  if (redoButton) redoButton.disabled = redoStack.length === 0;
};

const updateDerivativeControl = () => {
  derivativeButton?.setAttribute('aria-pressed', showDerivative ? 'true' : 'false');
};

const beginHistory = () => {
  if (applyingHistory) return null;
  pendingHistory ??= snapshotState();
  return pendingHistory;
};

const commitHistory = (start=pendingHistory) => {
  if (applyingHistory || !start) return;

  const end = snapshotState();
  if (JSON.stringify(start) !== JSON.stringify(end)) {
    undoStack.push(start);
    redoStack.length = 0;
  }

  pendingHistory = null;
  updateHistoryControls();
};

const commitPendingHistory = () => {
  if (pendingHistory) commitHistory();
};

export const undo = () => {
  commitPendingHistory();
  const previous = undoStack.pop();
  if (!previous) return;

  redoStack.push(snapshotState());
  restoreState(previous);
};

export const redo = () => {
  commitPendingHistory();
  const next = redoStack.pop();
  if (!next) return;

  undoStack.push(snapshotState());
  restoreState(next);
};

const plotSize = () => {
  const element = plotPanel ?? svg.node();
  const { width, height } = element.getBoundingClientRect();
  return {
    width: Math.max(0, width),
    height: Math.max(0, height),
  };
};

const updateCrosshair = ([px, py]) => {
  const [time, temp] = [x.invert(px), y.invert(py)];

  const { width, height } = plotSize();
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
  const show = plot?.mode === 'curve' || plot?.mode === 'samples';
  editor.hidden = !show;
  if (!show) return;

  const editingSamples = plot.mode === 'samples';
  editorTitle.textContent = `${ACTIVE} ${editingSamples ? 'samples' : 'points'}`;
  editorAdd.textContent = editingSamples ? 'add sample' : 'add point';
  editorHead.innerHTML = editingSamples
    ? '<th>time s</th><th>temp °C</th><th></th>'
    : '<th>time s</th><th>temp °C</th><th>in s</th><th>angle °</th><th>out s</th><th></th>';
  const rows = editorBody.querySelectorAll('tr');
  rows.forEach(row => row.remove());

  const entries = editingSamples ? plot.samples : plot.curve.points;
  for (const entry of entries) {
    const row = document.createElement('tr');
    if (editingSamples) {
      const [time, temp] = entry;
      row.innerHTML = `
        <td><input data-field="time" type="number" min="0" step="1" value="${Math.round(time)}" /></td>
        <td><input data-field="temp" type="number" min="0" max="400" step="1" value="${Math.round(temp)}" /></td>
        <td><button type="button">x</button></td>
      `;
    } else {
      const points = plot.curve.points;
      const index = points.indexOf(entry);
      const canIn = !!segment(points, index, 'in');
      const canOut = !!segment(points, index, 'out');
      const inLength = canIn ? Math.round(sideHandleLength(points, index, 'in') * 10) / 10 : '';
      const outLength = canOut ? Math.round(sideHandleLength(points, index, 'out') * 10) / 10 : '';
      const angle = Math.round(pointAngle(points, index) * 10) / 10;
      row.innerHTML = `
        <td><input data-field="time" type="number" min="0" step="1" value="${Math.round(entry.t)}" /></td>
        <td><input data-field="temp" type="number" min="0" max="400" step="1" value="${Math.round(entry.temp)}" /></td>
        <td><input data-field="in" type="number" min="0" step="0.1" value="${inLength}" ${canIn ? '' : 'disabled'} /></td>
        <td><input data-field="angle" type="number" min="${ANGLE_MIN}" max="${ANGLE_MAX}" step="0.1" value="${angle}" /></td>
        <td><input data-field="out" type="number" min="0" step="0.1" value="${outLength}" ${canOut ? '' : 'disabled'} /></td>
        <td><button type="button">x</button></td>
      `;
    }

    const timeInput = row.querySelector('[data-field="time"]');
    const tempInput = row.querySelector('[data-field="temp"]');
    const inInput = row.querySelector('[data-field="in"]');
    const angleInput = row.querySelector('[data-field="angle"]');
    const outInput = row.querySelector('[data-field="out"]');
    const del = row.querySelector('button');
    timeInput.onfocus = beginHistory;
    timeInput.oninput = () => {
      beginHistory();
      if (editingSamples) {
        entry[0] = Math.max(0, +timeInput.value || 0);
        plot.samples.sort((a, b) => a[0] - b[0]);
        plot.data = plot.samples;
      } else {
        entry.t = Math.max(0, +timeInput.value || 0);
        sortPoints(plot.curve.points);
      }
      update(false, false);
    };
    timeInput.onchange = () => commitHistory();
    timeInput.onblur = () => commitHistory();
    tempInput.onfocus = beginHistory;
    tempInput.oninput = () => {
      beginHistory();
      if (editingSamples) {
        entry[1] = clamp(+tempInput.value || 0, 0, 400);
        plot.data = plot.samples;
      } else {
        entry.temp = clamp(+tempInput.value || 0, 0, 400);
      }
      update(false, false);
    };
    tempInput.onchange = () => commitHistory();
    tempInput.onblur = () => commitHistory();
    if (angleInput) {
      angleInput.onfocus = beginHistory;
      angleInput.oninput = () => {
        beginHistory();
        entry.angle = clampAngle(+angleInput.value || 0);
        update(false, false);
      };
      angleInput.onchange = () => commitHistory();
      angleInput.onblur = () => commitHistory();
    }
    for (const [input, side] of [[inInput, 'in'], [outInput, 'out']]) {
      if (!input || input.disabled) continue;
      input.onfocus = beginHistory;
      input.oninput = () => {
        beginHistory();
        setHandleLength(plot.curve.points, plot.curve.points.indexOf(entry), side, +input.value || 0);
        update(false, false);
      };
      input.onchange = () => commitHistory();
      input.onblur = () => commitHistory();
    }
    del.onclick = () => {
      if (entries.length <= 1) return;
      beginHistory();
      entries.splice(entries.indexOf(entry), 1);
      if (editingSamples) plot.data = plot.samples;
      update(false);
      commitHistory();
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
    plot.derivativePath = plot.root.append('path')
      .attr('class', 'derivative-path')
      .attr('display', 'none');
  }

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

export const setSamples = (name, samples, options={}) => {
  const plot = PLOTS[name];
  if (!plot) return;

  if (options.record !== false) beginHistory();
  plot.mode = 'samples';
  plot.samples = samples.map(([t, temp]) => [t, temp]);
  plot.data = plot.samples;
  plot.curve = null;
  update(false);
  if (options.record !== false) commitHistory();
};

export const resetPlot = (name) => {
  const plot = PLOTS[name];
  if (!plot) return;

  beginHistory();
  if (plot.interactive) {
    plot.mode = 'curve';
    plot.curve = curveFromData(defaultCurveData());
    plot.samples = sampleCurve(plot.curve);
    plot.data = plot.samples;
  } else {
    plot.data = [];
  }
  update(false);
  commitHistory();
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

  const samples = getSamples(name)
    .map(([t, temp]) => [t, temp])
    .sort((a, b) => a[0] - b[0]);
  const duration = samples.reduce((max, [t]) => Math.max(max, t), 0);

  return {
    version: 2,
    name: storedName,
    kind: 'samples',
    samples,
    duration,
    sampleInterval: SAMPLE_INTERVAL,
  };
};

export const loadStored = (name, stored) => {
  const plot = PLOTS[name];
  if (!plot) return;

  beginHistory();
  if (stored?.version === 2 && stored.kind === 'curve') {
    plot.mode = 'curve';
    const points = stored.curve?.points;
    plot.curve = {
      type: 'bezier',
      points: assignMissingAngles(sortPoints((points?.length > 1 ? points : defaultCurveData()).map(normalizePoint))),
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
  commitHistory();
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
        .on('start', () => {
          beginHistory();
          plot.handlePoints.attr('cursor', 'grabbing');
        })
        .on('drag', function (e, d) {
          setHandleFromAbsolute(points, d.index, d.side, x.invert(e.x), y.invert(e.y));
          update(false);
          updateCrosshair([e.x, e.y]);
        })
        .on('end', () => {
          plot.handlePoints.attr('cursor', 'grab');
          commitHistory();
        })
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
      beginHistory();
      points.splice(points.indexOf(d), 1);
      update(false);
      commitHistory();
    })
    .call(
      d3.drag()
        .filter((e) => !e.ctrlKey && !e.button && active)
        .on('start', () => {
          beginHistory();
          plot.anchorPoints.attr('cursor', 'grabbing');
        })
        .on('drag', function (e, d) {
          d.t = Math.max(0, x.invert(e.x));
          d.temp = clamp(y.invert(e.y), 0, 400);
          sortPoints(points);
          update(false);
          updateCrosshair([e.x, e.y]);
        })
        .on('end', () => {
          plot.anchorPoints.attr('cursor', 'grab');
          commitHistory();
        })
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

const renderDerivative = (name, plot, dur) => {
  if (!plot.derivativePath) return;

  const data = (name === 'profile' || name === 'paste') ? (plot.derivative ?? []) : [];
  plot.derivativePath
    .attr('display', showDerivative && data.length ? null : 'none')
    .transition().duration(dur)
    .attr('d', derivativeLine(data));
};

const renderDerivativeGuide = () => {
  const [x0, x1] = x.range();
  const gy = yd(DERIVATIVE_GUIDE);
  derivativeGuide.attr('display', showDerivative ? null : 'none');
  derivativeGuide.select('line')
    .attr('x1', x0)
    .attr('x2', x1)
    .attr('y1', gy)
    .attr('y2', gy);
  derivativeGuide.select('text')
    .attr('x', x1 - 4)
    .attr('y', gy)
    .text(`${DERIVATIVE_GUIDE}°C/s`);
};

const renderSeries = (plot, dur) => {
  plot.path
    .attr('display', null)
    .transition().duration(dur)
    .attr('d', line(plot.data));
};

export const update = (transition=true, refresh=true) => {
  for (const [name, plot] of Object.entries(PLOTS)) {
    plot.derivative = (name === 'profile' || name === 'paste') ? derivativeData(plot) : [];
  }

  const times = getAllTimes();
  const temps = getAllTemps();
  const derivativeValues = Object.values(PLOTS).flatMap(plot => plot.derivative?.map(d => d[1]) ?? []);

  x.domain([0, d3.max([...times, minDuration])]).nice(30);
  y.domain([0, d3.max([...temps, 200])]).nice(25);
  durationInput.value = Math.round(x.domain()[1]);

  if (showDerivative) {
    const [minDerivative, maxDerivative] = d3.extent([...derivativeValues, 0, DERIVATIVE_GUIDE]);
    const spread = Math.max(0.25, maxDerivative - minDerivative);
    yd.domain([minDerivative - spread * 0.1, maxDerivative + spread * 0.1]).nice(5);
  } else {
    yd.domain([-1, 1]).nice(5);
  }

  const dur = transition ? null : 0;

  editHint.attr('display', ACTIVE && PLOTS[ACTIVE]?.mode === 'curve' ? null : 'none');
  xa.transition().duration(dur).call(d3.axisBottom(x).tickFormat(minsec));
  ya.transition().duration(dur).call(d3.axisLeft(y).tickFormat(degc));
  yda
    .attr('display', showDerivative ? null : 'none')
    .transition().duration(dur)
    .call(d3.axisRight(yd).ticks(5).tickFormat(degcsec));
  renderDerivativeGuide();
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
    renderDerivative(name, plot, dur);
  }

  if (refresh) refreshEditor();
};

const onresize = () => {
  resizeFrame = null;
  const { width, height } = plotSize();
  if (!width || !height) return;

  svg
    .attr('viewBox', `0 0 ${width} ${height}`)
    .attr('preserveAspectRatio', 'none');

  x.range([marginx, width - marginx]);
  y.range([height - marginy, marginy]);
  yd.range([height - marginy, marginy]);
  xa.attr('transform', `translate(0, ${height - marginy})`);
  ya.attr('transform', `translate(${marginx}, 0)`);
  yda.attr('transform', `translate(${width - marginx}, 0)`);
  editHint
    .attr('x', marginx)
    .attr('y', marginy * 2)
    .attr('dy', '1em');
  update(false);
};

const scheduleResize = () => {
  if (resizeFrame !== null) return;
  resizeFrame = requestAnimationFrame(onresize);
};

window.addEventListener('resize', scheduleResize);
if ('ResizeObserver' in window && plotPanel) {
  new ResizeObserver(scheduleResize).observe(plotPanel);
}
durationInput.onchange = () => {
  minDuration = Math.max(10, +durationInput.value || DEFAULT_DURATION);
  update(false);
};

undoButton?.addEventListener('click', undo);
redoButton?.addEventListener('click', redo);
derivativeButton?.addEventListener('click', () => {
  showDerivative = !showDerivative;
  updateDerivativeControl();
  update(false);
});

document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;

  const key = e.key.toLowerCase();
  const redoShortcut = key === 'y' || (key === 'z' && e.shiftKey);
  const undoShortcut = key === 'z' && !e.shiftKey;
  if (!undoShortcut && !redoShortcut) return;

  e.preventDefault();
  if (redoShortcut) {
    redo();
  } else {
    undo();
  }
});

editorAdd.onclick = () => {
  const plot = ACTIVE && PLOTS[ACTIVE];
  if (!plot || (plot.mode !== 'curve' && plot.mode !== 'samples')) return;

  beginHistory();
  if (plot.mode === 'samples') {
    const samples = plot.samples.sort((a, b) => a[0] - b[0]);
    const last = samples[samples.length - 1] ?? [0, DEFAULT_TEMP];
    samples.push([last[0] + SAMPLE_INTERVAL, last[1]]);
    plot.data = samples;
  } else {
    const points = sortPoints(plot.curve.points);
    const last = points[points.length - 1] ?? { t: 0, temp: DEFAULT_TEMP };
    points.push(createPoint(last.t + 30, last.temp));
    sortPoints(points);
    assignMissingAngles(points);
  }
  update(false);
  commitHistory();
};

svg
  .on('mousemove', (e) => {
    updateCrosshair(d3.pointer(e));
  })
  .on('dblclick', (e) => {
    const plot = ACTIVE && PLOTS[ACTIVE];
    if (!plot || plot.mode !== 'curve') return;

    beginHistory();
    const [px, py] = d3.pointer(e);
    const [time, temp] = [Math.max(0, x.invert(px)), clamp(y.invert(py), 0, 400)];
    plot.curve.points.push(createPoint(time, temp));
    sortPoints(plot.curve.points);
    assignMissingAngles(plot.curve.points);
    update(false);
    commitHistory();
  });

onresize();
update();
updateHistoryControls();
updateDerivativeControl();
