import { ADDR, FUNC, ARG, Message } from './protocol.js';
import { hex, concat, hash } from './utils.js';
import * as plot from './plot.js';
import * as PROTOCOL from './protocol.js';
import * as UTILS from './utils.js';

for (const key in PROTOCOL) {
  window[key] = PROTOCOL[key];
}

for (const key in UTILS) {
  window[key] = UTILS[key];
}

// send a message (uint16 data)
window.send16 = (func, ...data) => {
  const msg = Message.from16(ADDR.OVEN, func, data);
  console.info(msg.toString(), msg);
  return PORT.write(msg.buf);
};

// send a message (uint8 data)
window.send8 = (func, ...data) => {
  const msg = Message.from8(ADDR.OVEN, func, data);
  console.info(msg.toString(), msg);
  return PORT.write(msg.buf);
};

const samplePlot = (data, interval=4) => {
  if (data.length < 2) return data;
  data = data.slice();

  const result = [];

  let i = 0;
  let prev;
  while (data.length) {
    while (data.length && data[0][0] <= i) {
      prev = data.shift();
    }

    const next = data[0];
    if (!next) {
      result.push([ i,  prev[1] ]);
      break;
    }

    const dtemp = next[1] - prev[1];
    const dtime = next[0] - prev[0];
    const t = (i - prev[0]) / dtime;
    result.push([ i, Math.round(prev[1] + t * dtemp) ]);

    i += interval;
  }

  return result;
};

const unsamplePlot = (data, tolerance_interval=4) => {
  if (data.length < 2) return data;

  const result = [];
  result.push(data[0]);

  const tolerance = 1.1 / tolerance_interval;

  for (let i = 1; i < data.length - 1; i++) {
    const prev = data[i - 1];
    const curr = data[i];
    const next = data[i + 1];

    const left = (curr[1] - prev[1]) / (curr[0] - prev[0]);
    const right = (next[1] - curr[1]) / (next[0] - curr[0]);

    if (Math.abs(left - right) < tolerance) continue;
    result.push(curr);
  }

  result.push(data[data.length - 1]);
  return result;
};

let PORT = null; // { write(buf), disconnect() } | null
let STATUS = null; // null | 'connecting' | 'idle' | 'manual' | 'running'
let STATUS_MESSAGE = null;
let STATUS_TITLE = null;
let START_TIME = null;
let END_TIME = null;
let TIMEOUT;
let CONNECT_IN_PROGRESS = false;
let PROFILE_READ = null;
const USE_WEBSOCKET = window.location.hash === '#ws';
const SERIAL_SUPPORTED = 'serial' in navigator;
const TRANSPORT_ERROR = !USE_WEBSOCKET && !SERIAL_SUPPORTED ? 'WebSerial unavailable' : null;

plot.addPlot('paste', {
  color: 'slategray',
  data: [[0, 24]],
  interactive: true,
});
plot.addPlot('profile', {
  color: 'teal',
  data: [[0, 24]],
  interactive: true,
});
plot.addPlot('temp1', { color: 'plum' });
plot.addPlot('temp2', { color: 'salmon' });
plot.addPlot('temp3', { color: 'sienna' });
plot.addPlot('tempavg', { color: 'rebeccapurple' });

const elements = [
  'connect', 'status', 'temps_chamber', 'temps_controller',
  'profile', 'start', 'read', 'write',
  'heat', 'heat_mode', 'cool', 'cool_mode',
  'profile_load', 'profile_save', 'profile_delete', 'profile_show', 'profile_edit', 'profile_clear', 'profile_stored', 
  'paste_load', 'paste_save', 'paste_delete', 'paste_show', 'paste_edit', 'paste_clear', 'paste_stored',
];
const el = Object.fromEntries(elements.map(id => [id, document.getElementById(id)]));

const setStatusMessage = (message, title=message) => {
  STATUS_MESSAGE = message;
  STATUS_TITLE = title;
  updateUI();
};

const clearStatusMessage = () => {
  STATUS_MESSAGE = null;
  STATUS_TITLE = null;
};

const describeSerialError = (err, phase) => {
  if (err?.name === 'AbortError') return 'port selection canceled';
  if (err?.name === 'NotFoundError') return 'port selection canceled';
  if (err?.name === 'SecurityError') return 'serial permission denied';

  const message = err?.message ?? String(err);
  if (/permission|access denied|denied/i.test(message)) return 'device permission denied';
  if (/busy|in use|already open/i.test(message)) return 'device busy';
  if (phase === 'parse') return 'invalid serial data';
  if (phase === 'read') return 'serial read failed';
  return `serial ${phase} failed`;
};

const formatBytes = (data) =>
  Array.from(data, byte => byte.toString(16).padStart(2, '0')).join(' ');

const parseProfileReadChunk = (msg) => {
  const data = msg.getDataArray();
  if (data.length < 6) {
    throw new Error(`profile read payload too short: ${data.length} bytes`);
  }

  const durationTicks = msg.get16(0);
  const duration = durationTicks * 3;
  const expectedTemperatures = duration % 6 === 0 ? duration / 6 : null;
  const profile = data[2];
  const chunk = data[3];
  const rawTemperatures = [];
  for (let i = 4; i + 1 < data.length; i += 2) {
    rawTemperatures.push(msg.get16(i));
  }

  const temperatures = rawTemperatures.slice();
  while (temperatures[temperatures.length - 1] === 0xffff) {
    temperatures.pop();
  }

  return {
    durationTicks,
    duration,
    expectedTemperatures,
    profile,
    chunk,
    temperatures,
    rawTemperatures,
    ignoredPaddingValues: rawTemperatures.length - temperatures.length,
    complete: temperatures.length < rawTemperatures.length,
    raw: formatBytes(data),
  };
};

const combineProfileReadChunks = (chunks) => {
  const durationTicks = chunks[0]?.durationTicks ?? 0;
  const duration = chunks[0]?.duration ?? 0;
  const expectedTemperatures = chunks[0]?.expectedTemperatures ?? null;
  const profile = chunks[0]?.profile ?? 0;
  let temperatures = chunks.flatMap(chunk => chunk.temperatures);
  if (expectedTemperatures !== null && temperatures.length > expectedTemperatures) {
    temperatures = temperatures.slice(0, expectedTemperatures);
  }

  const rawTemperatures = chunks.flatMap(chunk => chunk.rawTemperatures);
  const ignoredPaddingValues = chunks.reduce((sum, chunk) => sum + chunk.ignoredPaddingValues, 0);
  const interval = temperatures.length > 1 ? duration / (temperatures.length - 1) : 0;
  const points = temperatures.map((temp, i) => [Math.round(i * interval), temp]);
  const complete = chunks.some(chunk => chunk.complete)
    || (expectedTemperatures !== null && temperatures.length >= expectedTemperatures);

  return {
    durationTicks,
    duration,
    expectedTemperatures,
    profile,
    chunks: chunks.length,
    lastChunk: chunks[chunks.length - 1]?.chunk ?? 0,
    temperatures,
    rawTemperatures,
    ignoredPaddingValues,
    complete,
    points,
    rawChunks: chunks.map(chunk => chunk.raw),
  };
};

const updateUI = () => {
  el.connect.innerText = CONNECT_IN_PROGRESS ? 'connecting' : (!PORT ? 'connect' : 'disconnect');
  el.connect.disabled = (!!TRANSPORT_ERROR && !PORT) || CONNECT_IN_PROGRESS;

  const title = TRANSPORT_ERROR
    ? 'Web Serial is not available in this browser. Use Chrome, Edge, or Chromium for hardware serial, or add #ws to use WebSocket development mode.'
    : (STATUS_TITLE ?? '');
  el.connect.title = title;
  el.status.title = title;

  const ready = STATUS && STATUS !== 'connecting';
  el.profile.disabled = STATUS === 'running';
  el.start.innerText = (STATUS !== 'running' && STATUS !== 'manual') ? 'start' : 'stop';
  el.start.disabled = !ready;
  el.read.disabled = !ready;
  el.write.disabled = !ready;

  el.profile_show.firstElementChild.firstElementChild.href.baseVal = plot.PLOTS.profile.visible ? '#i-eye' : '#i-no-eye';
  el.paste_show.firstElementChild.firstElementChild.href.baseVal = plot.PLOTS.paste.visible ? '#i-eye' : '#i-no-eye';
  el.profile_edit.firstElementChild.firstElementChild.href.baseVal = plot.ACTIVE === 'profile' ? '#i-pencil' : '#i-no-pencil';
  el.paste_edit.firstElementChild.firstElementChild.href.baseVal = plot.ACTIVE === 'paste' ? '#i-pencil' : '#i-no-pencil';

  const end = END_TIME ?? Date.now();
  const duration = START_TIME && Math.floor((end - START_TIME) / 1000);

  switch (STATUS) {
    case null:
      if (TRANSPORT_ERROR) {
        el.status.innerText = `(${TRANSPORT_ERROR})`;
      } else if (STATUS_MESSAGE) {
        el.status.innerText = `(${STATUS_MESSAGE})`;
      } else {
        el.status.innerText = '(disconnected)';
      }
      el.temps_chamber.innerText = '-';
      el.temps_controller.innerText = '-';
      break;

    case 'connecting':
      el.status.innerText = STATUS_MESSAGE ? `(connecting: ${STATUS_MESSAGE})` : '(connecting)';
      break;

    case 'idle':
      el.status.innerText = STATUS_MESSAGE ?? 'idle';
      break;

    case 'manual':
      el.status.innerText = `manual mode - ${duration}s`;
      break;

    case 'running':
      el.status.innerText = `profile ${+el.profile.value + 1} - ${duration}s`;
      break;
  }

  plot.update();
};

window.onstorage = () => {
  const profile = el.profile_stored.value;
  const paste = el.paste_stored.value;

  el.profile_stored.innerHTML = '<option value="" class="new">(new profile)</option>';
  el.paste_stored.innerHTML = '<option value="" class="new">(new paste)</option>';

  for (const key of Object.keys(window.localStorage)) {
    if (key.startsWith('profile-')) {
      const data = JSON.parse(window.localStorage[key]);
      el.profile_stored.add(new Option(data.name, key));
    } else if (key.startsWith('paste-')) {
      const data = JSON.parse(window.localStorage[key]);
      el.paste_stored.add(new Option(data.name, key));
    }
  }

  el.profile_stored.value = profile;
  el.paste_stored.value = paste;
};

window.onstorage();
updateUI();

const onMessage = async (msg) => {
  if (msg.func === FUNC.O_TEMPS) {
    console.debug(msg.toString(), msg);
  } else {
    console.info(msg.toString(), msg);
  }

  if (msg.address !== ADDR.CTRL) {
    console.warn(`unknown address ${hex(msg.address)}`);
    return;
  }

  switch (msg.func) {
    case FUNC.O_CONNECT: {
      switch (msg.get16(0)) {
        case ARG.CONNECT_CONNECTING:
          console.log('oven found');
          STATUS_MESSAGE = 'handshake ACK sent';
          STATUS_TITLE = 'Received an oven connection request and sent the acknowledgement.';
          const res = Message.from16(ADDR.OVEN, FUNC.C_ACK_CONNECT, [ARG.CONNECT_CONNECTED]);
          await PORT.write(res.buf);
          break;

        case ARG.CONNECT_CONNECTED:
          console.log('connection established');
          clearStatusMessage();
          STATUS = 'idle';
          break;
      }
      break;
    }

    case FUNC.O_TEMPS: {
      clearTimeout(TIMEOUT);
      TIMEOUT = setTimeout(() => {
        if (!PORT) return;
        console.error('port timed out');
        PORT.disconnect();
      }, 2500);

      const temp1 = msg.get16(0);
      const temp2 = msg.get16(2);
      const temp3 = msg.get16(4);
      el.temps_chamber.innerText = `${temp1}°C / ${temp2}°C`;
      el.temps_controller.innerText = `${temp3}°C`;

      if (!STATUS || STATUS === 'connecting') {
        clearStatusMessage();
        STATUS = 'idle';
      } else if (STATUS === 'running' || STATUS == 'manual') {
        const t = plot.PLOTS.temp1.data.length;
        plot.PLOTS.temp1.data.push([t, temp1]);
        plot.PLOTS.temp2.data.push([t, temp2]);
        plot.PLOTS.temp3.data.push([t, temp3]);
        plot.PLOTS.tempavg.data.push([t, (temp1 + temp2) / 2]);
      }
      break;
    }

    case FUNC.O_READ: {
      try {
        const chunk = parseProfileReadChunk(msg);

        if (!PROFILE_READ || PROFILE_READ.profile !== chunk.profile) {
          PROFILE_READ = {
            profile: chunk.profile,
            chunks: [],
          };
        }

        PROFILE_READ.chunks.push(chunk);
        const profileData = combineProfileReadChunks(PROFILE_READ.chunks);
        plot.PLOTS.profile.data = profileData.points;
        plot.PLOTS.profile.visible = true;

        if (el.profile.options[profileData.profile + 1]) {
          el.profile.value = String(profileData.profile);
        }

        console.info('profile read chunk', chunk, profileData);
        STATUS_MESSAGE = profileData.complete
          ? `read profile ${profileData.profile + 1}`
          : `reading profile ${profileData.profile + 1}: ${profileData.chunks} chunks`;
        STATUS_TITLE = `${profileData.temperatures.length} merged temperature points over ${profileData.duration}s; expected ${profileData.expectedTemperatures ?? 'unknown'}; ignored ${profileData.ignoredPaddingValues} trailing 0xffff values.`;

        const res = Message.from16(ADDR.OVEN, FUNC.C_ACK_READ, [ARG.READ_ACK]);
        console.info('acknowledging profile read', res.toString(), res);
        await PORT.write(res.buf);

        if (profileData.complete) {
          console.info('profile read complete', profileData);
          PROFILE_READ = null;
        }
      } catch (err) {
        console.error('failed to parse profile read response', err, msg);
        STATUS_MESSAGE = 'profile read parse failed';
        STATUS_TITLE = err?.message ?? String(err);
      }
      break;
    }

    default:
      console.warn(`unknown func ${hex(msg.func)}`, msg);
      break;
  }

  updateUI();
}

const pwms = [
  [el.heat, el.heat_mode],
  [el.cool, el.cool_mode],
];
for (const [slider, checkbox] of pwms) {
  slider.onchange = async (e) => {
    if (!PORT) return;

    checkbox.checked = +slider.value;
    await send8(FUNC.C_PWM_HEAT, +el.heat.value, el.heat_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
    await sleep(0.05);
    await send8(FUNC.C_PWM_COOL, +el.cool.value, el.cool_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
    if (STATUS === 'idle' && el.heat_mode.checked) {
      STATUS = 'manual';
      START_TIME = Date.now();
      END_TIME = null;
      updateUI();
    }
  };
  checkbox.onchange = async (e) => {
    if (!PORT) return;

    if (checkbox.checked && +slider.value === 0) {
      slider.value = 0x64;
    }
    await send8(FUNC.C_PWM_HEAT, +el.heat.value, el.heat_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
    await sleep(0.05);
    await send8(FUNC.C_PWM_COOL, +el.cool.value, el.cool_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
    if (STATUS === 'idle' && el.heat_mode.checked) {
      STATUS = 'manual';
      START_TIME = Date.now();
      END_TIME = null;
      updateUI();
    }
  };
}

el.start.onclick = () => {
  if (STATUS === 'idle') {
    STATUS = el.profile.value === '' ? 'manual' : 'running';
    clearStatusMessage();
    START_TIME = Date.now();
    END_TIME = null;

    plot.PLOTS.temp1.data.length = 0;
    plot.PLOTS.temp2.data.length = 0;
    plot.PLOTS.temp3.data.length = 0;
    plot.PLOTS.tempavg.data.length = 0;

    if (el.profile.value !== '') {
      const i = +el.profile.value;
      send8(FUNC.C_STARTSTOP, i, ARG.STARTSTOP_START);
    }
  } else if (STATUS === 'running') {
    STATUS = 'idle';
    END_TIME = Date.now();

    const i = +el.profile.value;
    send8(FUNC.C_STARTSTOP, i, ARG.STARTSTOP_STOP);
  } else if (STATUS === 'manual') {
    STATUS = 'idle';
    END_TIME = Date.now();
  }

  updateUI();
};

el.read.onclick = async () => {
  if (!PORT) return;

  if (el.profile.value === '') {
    console.warn('read requested without a selected oven profile');
    STATUS_MESSAGE = 'select a profile to read';
    STATUS_TITLE = 'Choose profile 1-8 before clicking read.';
    updateUI();
    return;
  }

  const i = +el.profile.value;
  PROFILE_READ = {
    profile: i,
    chunks: [],
  };
  const msg = Message.from8(ADDR.OVEN, FUNC.C_REQ_READ, [i, ARG.REQUEST_READ]);
  console.info(`requesting profile ${i + 1}`, msg.toString(), msg);
  STATUS_MESSAGE = `reading profile ${i + 1}`;
  STATUS_TITLE = `Sent C_REQ_READ for profile ${i + 1}; waiting for O_READ.`;
  updateUI();
  await PORT.write(msg.buf);
};

if (!USE_WEBSOCKET && SERIAL_SUPPORTED) {
  el.connect.onclick = async () => {
    if (!!PORT) return PORT.disconnect();

    let port, reader, writer;
    let disconnecting = false;

    try {
      CONNECT_IN_PROGRESS = true;
      setStatusMessage('selecting port');

      port = await navigator.serial.requestPort();
      setStatusMessage('opening port');

      await port.open({ baudRate: 38400 });
      console.log('opened port');

      reader = port.readable.getReader();
      writer = port.writable.getWriter();

      const write = (buf) => writer.write(buf);

      const disconnect = async () => {
        disconnecting = true;
        PORT = null;
        STATUS = null;
        clearStatusMessage();
        updateUI();

        await reader.cancel().catch(() => null);
        await writer.close().catch(() => null);
      };

      PORT = { write, disconnect };
      STATUS = 'connecting';
      STATUS_MESSAGE = 'waiting for oven';
      STATUS_TITLE = 'The serial port opened. Waiting for the oven to send a T-937/M protocol frame.';
      CONNECT_IN_PROGRESS = false;
      updateUI();

      let buffer = new Uint8Array();

      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("reader cancelled");

        buffer = concat(buffer, value);
        do {
          const msg = Message.tryParse(buffer);
          if (!msg) break;

          await onMessage(msg);
          buffer = buffer.slice(msg.length);
        } while (buffer.length);
      }
    } catch (err) {
      CONNECT_IN_PROGRESS = false;

      if (!disconnecting) {
        const message = err?.message ?? String(err);
        const phase = /checksum mismatch/i.test(message) ? 'parse' : (reader ? 'read' : 'open');
        console.error('serial connection failed', err);

        PORT = null;
        STATUS = null;
        STATUS_MESSAGE = describeSerialError(err, phase);
        STATUS_TITLE = `${STATUS_MESSAGE}: ${err?.name ?? 'Error'}${message ? `: ${message}` : ''}`;
        updateUI();
      }
    } finally {
      console.log('shutting down');
      reader?.releaseLock();
      writer?.releaseLock();
      await port?.close().catch(() => null);
    }
  };
} else if (USE_WEBSOCKET) {
  el.connect.onclick = async () => {
    if (!!PORT) return disconnect();

    const sock = new WebSocket('ws://localhost:8001');
    sock.binaryType = 'arraybuffer';

    const write = (buf) => sock.send(buf);
    const disconnect = () => sock.close();

    PORT = { write, disconnect };
    STATUS = 'connecting';
    updateUI();

    sock.onmessage = (e) => {
      const msg = Message.tryParse(new Uint8Array(e.data));
      if (!msg) console.error('invalid WS message', msg);
      onMessage(msg);
    };

    sock.onclose = () => {
      console.log('shutting down');
      PORT = null;
      STATUS = null;
      updateUI();
    };

    console.log('opened websocket');
  };
}

for (const p of ['profile', 'paste']) {
  el[p + '_show'].onclick = () => {
    plot.PLOTS[p].visible = !plot.PLOTS[p].visible;
    updateUI();
  };
  el[p + '_edit'].onclick = () => {
    plot.toggleActive(p);
    updateUI();
  };
  el[p + '_clear'].onclick = () => {
    plot.PLOTS[p].data = [[0, 24]];
    updateUI();
  };

  el[p + '_load'].onclick = () => {
    const key = el[p + '_stored'].value;
    let data = window.localStorage[key];
    if (!data) return;

    plot.PLOTS[p].data = JSON.parse(data).data;
    updateUI();
  };

  el[p + '_save'].onclick = () => {
    let key = el[p + '_stored'].value;
    let name;
    if (key === '') {
      name = window.prompt('please enter the new profile name');
      if (!name) return;
    } else {
      name = JSON.parse(window.localStorage[key]).name;
      delete window.localStorage[key];
    }

    const data = plot.PLOTS[p].data;
    if (p === 'profile') {
      const sampled = new Uint8Array(samplePlot(data).map(d => Math.round(d[1])));
      key = `profile-${hash(sampled)}`;
    } else {
      key = `paste-${name}`;
    }

    window.localStorage[key] = JSON.stringify({ name, data });
    window.onstorage();
    el[p + '_stored'].value = key;
  };

  el[p + '_delete'].onclick = () => {
    const key = el[p + '_stored'].value;
    delete window.localStorage[key];
    window.onstorage();
  };
}
