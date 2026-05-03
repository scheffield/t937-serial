import { ADDR, FUNC, ARG, Message } from './protocol.js';
import { hex, concat, hash } from './utils.js';
import * as plot from './plot.js?v=tangent-table';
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

let PORT = null; // { write(buf), disconnect() } | null
let STATUS = null; // null | 'connecting' | 'idle' | 'manual' | 'running'
let STATUS_MESSAGE = null;
let STATUS_TITLE = null;
let START_TIME = null;
let END_TIME = null;
let TIMEOUT;
let CONNECT_IN_PROGRESS = false;
let PROFILE_READ = null;
let PROFILE_WRITE = null;
const USE_WEBSOCKET = window.location.hash === '#ws';
const SERIAL_SUPPORTED = 'serial' in navigator;
const TRANSPORT_ERROR = !USE_WEBSOCKET && !SERIAL_SUPPORTED ? 'WebSerial unavailable' : null;
const PROFILE_SAMPLE_INTERVAL = 6;
const PROFILE_CHUNK_SAMPLES = 32;
const PROFILE_PAD_TEMPERATURE = 0xffff;
const PROFILE_MAX_TEMPERATURE = 400;

plot.addPlot('paste', {
  color: 'slategray',
  data: [[0, 24], [120, 24]],
  interactive: true,
});
plot.addPlot('profile', {
  color: 'teal',
  data: [[0, 24], [120, 24]],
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
  'storage_export', 'storage_import', 'storage_file',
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

const profileTemperature = (temp) =>
  Math.max(0, Math.min(PROFILE_MAX_TEMPERATURE, Math.round(+temp || 0)));

const parseProfileReadChunk = (msg) => {
  const data = msg.getDataArray();
  if (data.length < 6) {
    throw new Error(`profile read payload too short: ${data.length} bytes`);
  }

  const temperatureBytes = msg.get16(0);
  if (temperatureBytes % 2 !== 0) {
    throw new Error(`profile temperature byte count is odd: ${temperatureBytes}`);
  }

  const expectedTemperatures = temperatureBytes / 2;
  const secondsPerSample = PROFILE_SAMPLE_INTERVAL;
  const duration = expectedTemperatures * secondsPerSample;
  const profile = data[2];
  const chunk = data[3];
  const rawTemperatures = [];
  for (let i = 4; i + 1 < data.length; i += 2) {
    rawTemperatures.push(msg.get16(i));
  }

  return {
    temperatureBytes,
    duration,
    expectedTemperatures,
    secondsPerSample,
    profile,
    chunk,
    rawTemperatures,
    raw: formatBytes(data),
  };
};

const profileWritePayload = (profile, chunkIndex, temperatures) => {
  const temperatureBytes = temperatures.length * 2;
  if (temperatureBytes > 0xffff) {
    throw new Error(`profile is too long: ${temperatures.length} temperature points`);
  }
  if (chunkIndex > 0xff) {
    throw new Error(`profile needs too many chunks: ${chunkIndex + 1}`);
  }

  const payload = new Uint8Array(4 + PROFILE_CHUNK_SAMPLES * 2);
  const view = new DataView(payload.buffer);
  view.setUint16(0, temperatureBytes, false);
  payload[2] = profile;
  payload[3] = chunkIndex;

  const offset = chunkIndex * PROFILE_CHUNK_SAMPLES;
  for (let i = 0; i < PROFILE_CHUNK_SAMPLES; i++) {
    const temp = temperatures[offset + i] ?? PROFILE_PAD_TEMPERATURE;
    view.setUint16(4 + i * 2, temp, false);
  }

  return payload;
};

const buildProfileWrite = (profile, samples) => {
  const temperatures = samples
    .slice()
    .sort((a, b) => a[0] - b[0])
    .map(([, temp]) => profileTemperature(temp));

  if (!temperatures.length) {
    throw new Error('profile has no temperature points');
  }

  const chunks = [];
  for (let offset = 0; offset < temperatures.length; offset += PROFILE_CHUNK_SAMPLES) {
    const chunkIndex = chunks.length;
    const payload = profileWritePayload(profile, chunkIndex, temperatures);
    chunks.push({
      index: chunkIndex,
      offset,
      count: Math.min(PROFILE_CHUNK_SAMPLES, temperatures.length - offset),
      payload,
      message: Message.from8(ADDR.OVEN, FUNC.C_WRITE, Array.from(payload)),
    });
  }

  return {
    profile,
    temperatures,
    chunks,
    duration: temperatures.length * PROFILE_SAMPLE_INTERVAL,
    secondsPerSample: PROFILE_SAMPLE_INTERVAL,
  };
};

const combineProfileReadChunks = (chunks) => {
  const temperatureBytes = chunks[0]?.temperatureBytes ?? 0;
  const duration = chunks[0]?.duration ?? 0;
  const expectedTemperatures = chunks[0]?.expectedTemperatures ?? 0;
  const secondsPerSample = chunks[0]?.secondsPerSample ?? 6;
  const profile = chunks[0]?.profile ?? 0;
  const rawTemperatures = chunks.flatMap(chunk => chunk.rawTemperatures);
  const temperatures = rawTemperatures.slice(0, expectedTemperatures);
  const ignoredPaddingValues = Math.max(0, rawTemperatures.length - temperatures.length);
  const points = temperatures.map((temp, i) => [i * secondsPerSample, temp]);
  const complete = rawTemperatures.length >= expectedTemperatures;

  return {
    temperatureBytes,
    duration,
    expectedTemperatures,
    profile,
    chunks: chunks.length,
    lastChunk: chunks[chunks.length - 1]?.chunk ?? 0,
    temperatures,
    rawTemperatures,
    ignoredPaddingValues,
    secondsPerSample,
    complete,
    points,
    rawChunks: chunks.map(chunk => chunk.raw),
  };
};

const profileWriteStatusTitle = (write) =>
  `${write.temperatures.length} temperature points over ${write.duration}s; ${write.secondsPerSample}s/sample; ${write.chunks.length} chunks.`;

const storageKeys = () => Object.keys(window.localStorage)
  .filter(key => key.startsWith('profile-') || key.startsWith('paste-'))
  .sort();

const parseStorageRecord = (key) => {
  try {
    const record = JSON.parse(window.localStorage[key]);
    if (record && typeof record === 'object') return record;
  } catch (err) {
    console.warn(`ignoring invalid saved record ${key}`, err);
  }
  return null;
};

const savedRecords = () => Object.fromEntries(storageKeys()
  .map(key => [key, parseStorageRecord(key)])
  .filter(([, record]) => record));

const currentRecords = () => ({
  profile: plot.serialize('profile', 'current profile'),
  paste: plot.serialize('paste', 'current paste'),
});

const backupPayload = () => ({
  app: 't937-serial',
  version: 1,
  exportedAt: new Date().toISOString(),
  selected: {
    profile: el.profile_stored.value,
    paste: el.paste_stored.value,
  },
  records: savedRecords(),
  current: currentRecords(),
});

const downloadJson = (name, data) => {
  const blob = new Blob([JSON.stringify(data, null, 2), '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
};

const asRecordObject = (value) => {
  if (typeof value === 'string') return JSON.parse(value);
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  throw new Error('record is not an object');
};

const importRecords = (records) => {
  if (!records || typeof records !== 'object' || Array.isArray(records)) return 0;

  let count = 0;
  for (const [key, value] of Object.entries(records)) {
    if (!key.startsWith('profile-') && !key.startsWith('paste-')) {
      console.warn(`ignoring unsupported backup key ${key}`);
      continue;
    }

    const record = asRecordObject(value);
    if (!record.name || typeof record.name !== 'string') {
      throw new Error(`${key} is missing a record name`);
    }

    window.localStorage[key] = JSON.stringify(record);
    count += 1;
  }

  return count;
};

const importBackup = (backup) => {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
    throw new Error('backup file is not a JSON object');
  }

  const records = backup.records ?? backup.localStorage ?? backup;
  const count = importRecords(records);

  if (backup.current?.profile) {
    plot.loadStored('profile', asRecordObject(backup.current.profile));
    plot.PLOTS.profile.visible = true;
  }
  if (backup.current?.paste) {
    plot.loadStored('paste', asRecordObject(backup.current.paste));
    plot.PLOTS.paste.visible = true;
  }

  window.onstorage();
  if (backup.selected?.profile && window.localStorage[backup.selected.profile]) {
    el.profile_stored.value = backup.selected.profile;
  }
  if (backup.selected?.paste && window.localStorage[backup.selected.paste]) {
    el.paste_stored.value = backup.selected.paste;
  }

  return count;
};

const sendNextProfileWriteChunk = async () => {
  if (!PORT || !PROFILE_WRITE) return;

  const chunk = PROFILE_WRITE.chunks[PROFILE_WRITE.nextChunk];
  if (!chunk) {
    console.info('profile write complete', PROFILE_WRITE);
    STATUS_MESSAGE = `wrote profile ${PROFILE_WRITE.profile + 1}`;
    STATUS_TITLE = profileWriteStatusTitle(PROFILE_WRITE);
    PROFILE_WRITE = null;
    updateUI();
    return;
  }

  PROFILE_WRITE.waitingForAck = chunk.index;
  STATUS_MESSAGE = `writing profile ${PROFILE_WRITE.profile + 1}: chunk ${chunk.index + 1}/${PROFILE_WRITE.chunks.length}`;
  STATUS_TITLE = `${profileWriteStatusTitle(PROFILE_WRITE)} Last payload: ${formatBytes(chunk.payload)}`;
  console.info('writing profile chunk', {
    profile: PROFILE_WRITE.profile,
    chunk: chunk.index,
    offset: chunk.offset,
    count: chunk.count,
    payload: formatBytes(chunk.payload),
    message: chunk.message.toString(),
  }, chunk.message);
  updateUI();
  await PORT.write(chunk.message.buf);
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
  const transferringProfile = !!PROFILE_READ || !!PROFILE_WRITE;
  const idle = STATUS === 'idle';
  el.profile.disabled = STATUS === 'running' || transferringProfile;
  el.start.innerText = (STATUS !== 'running' && STATUS !== 'manual') ? 'start' : 'stop';
  el.start.disabled = !ready || transferringProfile;
  el.read.disabled = !idle || transferringProfile;
  el.write.disabled = !idle || transferringProfile;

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

  for (const key of storageKeys()) {
    const data = parseStorageRecord(key);
    if (!data) continue;

    if (key.startsWith('profile-')) {
      el.profile_stored.add(new Option(data.name, key));
    } else if (key.startsWith('paste-')) {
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
        plot.setSamples('profile', profileData.points, { record: false });
        plot.PLOTS.profile.visible = true;

        if (el.profile.options[profileData.profile + 1]) {
          el.profile.value = String(profileData.profile);
        }

        console.info('profile read chunk', chunk, profileData);
        STATUS_MESSAGE = profileData.complete
          ? `read profile ${profileData.profile + 1}`
          : `reading profile ${profileData.profile + 1}: ${profileData.chunks} chunks`;
        STATUS_TITLE = `${profileData.temperatures.length}/${profileData.expectedTemperatures} temperature points over ${profileData.duration}s; ${profileData.secondsPerSample}s/sample; ignored ${profileData.ignoredPaddingValues} extra trailing values.`;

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

    case FUNC.O_ACK_WRITE: {
      const ackRaw = formatBytes(msg.getDataArray());
      console.info('profile write acknowledged', { raw: ackRaw, write: PROFILE_WRITE });

      if (!PROFILE_WRITE) {
        STATUS_MESSAGE = 'write acknowledged';
        STATUS_TITLE = ackRaw ? `Received O_ACK_WRITE: ${ackRaw}` : 'Received O_ACK_WRITE.';
        break;
      }

      const ackedChunk = PROFILE_WRITE.waitingForAck;
      PROFILE_WRITE.nextChunk += 1;
      PROFILE_WRITE.waitingForAck = null;

      if (PROFILE_WRITE.nextChunk >= PROFILE_WRITE.chunks.length) {
        STATUS_MESSAGE = `wrote profile ${PROFILE_WRITE.profile + 1}`;
        STATUS_TITLE = `${profileWriteStatusTitle(PROFILE_WRITE)} Last ack was for chunk ${ackedChunk + 1}.`;
        console.info('profile write complete', PROFILE_WRITE);
        PROFILE_WRITE = null;
      } else {
        STATUS_MESSAGE = `wrote chunk ${ackedChunk + 1}; waiting to send next`;
        STATUS_TITLE = profileWriteStatusTitle(PROFILE_WRITE);
        await sendNextProfileWriteChunk();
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
  if (STATUS !== 'idle') return;

  if (el.profile.value === '') {
    console.warn('read requested without a selected oven profile');
    STATUS_MESSAGE = 'select a profile to read';
    STATUS_TITLE = 'Choose profile 1-8 before clicking read.';
    updateUI();
    return;
  }

  const i = +el.profile.value;
  PROFILE_WRITE = null;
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

el.write.onclick = async () => {
  if (!PORT) return;
  if (STATUS !== 'idle') return;

  if (el.profile.value === '') {
    console.warn('write requested without a selected oven profile');
    STATUS_MESSAGE = 'select a profile to write';
    STATUS_TITLE = 'Choose profile 1-8 before clicking write.';
    updateUI();
    return;
  }

  try {
    const profile = +el.profile.value;
    PROFILE_READ = null;
    const write = buildProfileWrite(profile, plot.getSamples('profile'));
    PROFILE_WRITE = {
      ...write,
      nextChunk: 0,
      waitingForAck: null,
    };

    console.info('prepared profile write', {
      profile,
      temperatures: write.temperatures,
      duration: write.duration,
      chunks: write.chunks.map(chunk => ({
        index: chunk.index,
        offset: chunk.offset,
        count: chunk.count,
        payload: formatBytes(chunk.payload),
      })),
    });

    STATUS_MESSAGE = `writing profile ${profile + 1}`;
    STATUS_TITLE = profileWriteStatusTitle(write);
    updateUI();
    await sendNextProfileWriteChunk();
  } catch (err) {
    console.error('failed to prepare profile write', err);
    PROFILE_WRITE = null;
    STATUS_MESSAGE = 'profile write failed';
    STATUS_TITLE = err?.message ?? String(err);
    updateUI();
  }
};

el.storage_export.onclick = () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = backupPayload();
  downloadJson(`t937-serial-${stamp}.json`, backup);
  STATUS_MESSAGE = `exported ${Object.keys(backup.records).length} saved records`;
  STATUS_TITLE = 'The export also includes the current reflow profile and paste spec shown on the graph.';
  updateUI();
};

el.storage_import.onclick = () => {
  el.storage_file.click();
};

el.storage_file.onchange = async () => {
  const file = el.storage_file.files?.[0];
  el.storage_file.value = '';
  if (!file) return;

  try {
    const backup = JSON.parse(await file.text());
    const count = importBackup(backup);
    STATUS_MESSAGE = `imported ${count} saved records`;
    STATUS_TITLE = file.name;
    updateUI();
  } catch (err) {
    console.error('failed to import backup', err);
    STATUS_MESSAGE = 'backup import failed';
    STATUS_TITLE = err?.message ?? String(err);
    updateUI();
  }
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
        PROFILE_READ = null;
        PROFILE_WRITE = null;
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
        PROFILE_READ = null;
        PROFILE_WRITE = null;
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
      PROFILE_READ = null;
      PROFILE_WRITE = null;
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
    plot.resetPlot(p);
    updateUI();
  };

  el[p + '_load'].onclick = () => {
    const key = el[p + '_stored'].value;
    let data = window.localStorage[key];
    if (!data) return;

    plot.loadStored(p, JSON.parse(data));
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

    const record = plot.serialize(p, name);
    if (!record) return;

    if (p === 'profile') {
      const sampled = new Uint16Array(plot.getSamples(p).map(d => Math.round(d[1])));
      key = `profile-${hash(sampled.buffer)}`;
    } else {
      key = `paste-${name}`;
    }

    window.localStorage[key] = JSON.stringify(record);
    window.onstorage();
    el[p + '_stored'].value = key;
  };

  el[p + '_delete'].onclick = () => {
    const key = el[p + '_stored'].value;
    delete window.localStorage[key];
    window.onstorage();
  };
}
