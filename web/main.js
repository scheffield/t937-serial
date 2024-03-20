import { ADDR, FUNC, ARG, Message } from './protocol.js';
import { hex, concat } from './utils.js';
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

let PORT = null; // { write(buf), disconnect() } | null
let STATUS = null; // null | 'connecting' | 'idle' | 'manual' | 'running'
let START_TIME = null;
let END_TIME = null;
let TIMEOUT;

const PLOTS = {
  paste: plot.addPlot('paste', 'slategray', [[0, 24]], true),
  setpoint: plot.addPlot('setpoint', 'teal', [[0, 24]], true),
  temp1: plot.addPlot('temp1', 'plum'),
  temp2: plot.addPlot('temp2', 'salmon'),
  temp3: plot.addPlot('temp3', 'sienna'),
  tempavg: plot.addPlot('tempavg', 'rebeccapurple'),
};

const elements = [
  'temps_chamber', 'temps_controller',
  'connect', 'status', 'profile', 'start', 'read', 'write',
  'heat', 'heat_mode', 'cool', 'cool_mode',
];
const el = Object.fromEntries(elements.map(id => [id, document.getElementById(id)]));

const updateUI = () => {
  el.connect.innerText = !PORT ? 'connect' : 'disconnect';
  const ready = STATUS && STATUS !== 'connecting';
  el.profile.disabled = STATUS === 'running';
  el.start.innerText = (STATUS !== 'running' && STATUS !== 'manual') ? 'start' : 'stop';
  el.start.disabled = !ready;
  el.read.disabled = !ready;
  el.write.disabled = !ready;

  const end = END_TIME ?? Date.now();
  const duration = START_TIME && Math.floor((end - START_TIME) / 1000);

  switch (STATUS) {
    case null:
      el.status.innerText = '(disconnected)';
      el.temps_chamber.innerText = '-';
      el.temps_controller.innerText = '-';
      break;

    case 'connecting':
      el.status.innerText = '(connecting)';
      break;

    case 'idle':
      el.status.innerText = 'idle';
      break;

    case 'manual':
      el.status.innerText = `manual mode - ${duration}s`;
      break;

    case 'running':
      el.status.innerText = `profile ${+el.profile.value + 1} - ${duration}s`;
      break;
  }
};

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
          const res = Message.from16(ADDR.OVEN, FUNC.C_ACK_CONNECT, [ARG.CONNECT_CONNECTED]);
          await PORT.write(res.buf);
          break;

        case ARG.CONNECT_CONNECTED:
          console.log('connection established');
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
        STATUS = 'idle';
      } else if (STATUS === 'running' || STATUS == 'manual') {
        const t = PLOTS.temp1.data.length;
        PLOTS.temp1.data.push([t, temp1]);
        PLOTS.temp2.data.push([t, temp2]);
        PLOTS.temp3.data.push([t, temp3]);
        PLOTS.tempavg.data.push([t, (temp1 + temp2) / 2]);
        plot.update();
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
    START_TIME = Date.now();
    END_TIME = null;

    PLOTS.temp1.data.length = 0;
    PLOTS.temp2.data.length = 0;
    PLOTS.temp3.data.length = 0;
    PLOTS.tempavg.data.length = 0;
    plot.update();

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

if (window.location.hash !== '#ws') {
  el.connect.onclick = async () => {
    if (!!PORT) return PORT.disconnect();

    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 38400 });
    console.log('opened port');

    let reader, writer;
    try {
      reader = port.readable.getReader();
      writer = port.writable.getWriter();

      const write = (buf) => writer.write(buf);

      const disconnect = async () => {
        PORT = null;
        STATUS = null;
        updateUI();

        await reader.cancel().catch(() => null);
        await writer.close().catch(() => null);
        await port.close();
      };

      PORT = { write, disconnect };
      STATUS = 'connecting';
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
    } finally {
      console.log('shutting down');
      reader.releaseLock();
      writer.releaseLock();
    }
  };
} else {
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
