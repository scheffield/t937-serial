import { ADDR, FUNC, ARG, Message } from './protocol.js';
import { hex, concat } from './utils.js';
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
  return PORT.writer.write(msg.buf);
};

// send a message (uint8 data)
window.send8 = (func, ...data) => {
  const msg = Message.from8(ADDR.OVEN, func, data);
  console.info(msg.toString(), msg);
  return PORT.writer.write(msg.buf);
};

let PORT = null; // { port, reader, writer } | null
let STATUS = null; // null | 'connecting' | 'manual' | 'running'
let TIMEOUT;
let TEMPS = '';

const elements = [
	'connect', 'disconnect', 'status',
	'heat', 'heat_mode', 'cool', 'cool_mode',
];
const el = Object.fromEntries(elements.map(id => [id, document.getElementById(id)]));

const updateUI = () => {
	el.connect.disabled = !!PORT;
	el.disconnect.disabled = !PORT;

	switch (STATUS) {
		case null:
			el.status.innerText = '(disconnected)';
			break;

		case 'connecting':
			el.status.innerText = '(connecting)';
			break;

		case 'manual':
		case 'running':
			el.status.innerText = TEMPS;
			break;
	}
};

updateUI();

const disconnect = async () => {
  const port = PORT;
  PORT = null;
  STATUS = null;
  updateUI();

	await port.reader.cancel().catch(() => null);
	await port.writer.close().catch(() => null);
  await port.port.close();
};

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
          await PORT.writer.write(res.buf);
          break;

        case ARG.CONNECT_CONNECTED:
          console.log('connection established');
			    STATUS = 'manual';
          break;
      }
      break;
    }

    case FUNC.O_TEMPS: {
	    clearTimeout(TIMEOUT);
	    TIMEOUT = setTimeout(() => {
		    if (!PORT) return;
		    console.error('port timed out');
		    disconnect();
	    }, 2500);

      const temp1 = msg.get16(0);
      const temp2 = msg.get16(2);
      const temp3 = msg.get16(4);
      TEMPS = `${temp1}°C - ${temp2}°C // ${temp3}°C`;
	    STATUS = 'manual';
      break;
    }

    default:
      console.warn(`unknown func ${hex(msg.func)}`, msg);
      break;
  }

	updateUI();
}

const loop = async () => {
  let buffer = new Uint8Array();

  while (true) {
    const { value, done } = await PORT.reader.read();
    if (done) throw new Error("reader cancelled");

    buffer = concat(buffer, value);
    do {
      const msg = Message.tryParse(buffer);
      if (!msg) break;

      await onMessage(msg);
      buffer = buffer.slice(msg.length);
    } while (buffer.length);
  }
};

el.connect.onclick = async () => {
  const port = await navigator.serial.requestPort();
  await port.open({ baudRate: 38400 });
  console.log('opened port');

  let reader, writer;
  try {
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    PORT = { port, reader, writer };
	  STATUS = 'connecting';
	  updateUI();

    await loop();
  } finally {
    console.log('shutting down');
    reader.releaseLock();
    writer.releaseLock();
  }
};

el.disconnect.onclick = disconnect;


const pwms = [
	[el.heat, el.heat_mode],
	[el.cool, el.cool_mode],
];
for (const [slider, checkbox] of pwms) {
	slider.onchange = async () => {
		checkbox.checked = +slider.value;
		await send8(FUNC.C_PWM_HEAT, +el.heat.value, el.heat_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
		await send8(FUNC.C_PWM_COOL, +el.cool.value, el.cool_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
	};
	checkbox.onchange = async () => {
		if (checkbox.checked && +slider.value === 0) {
			slider.value = 0x64;
		}
		await send8(FUNC.C_PWM_HEAT, +el.heat.value, el.heat_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
		await send8(FUNC.C_PWM_COOL, +el.cool.value, el.cool_mode.checked ? ARG.PWM_ON : ARG.PWM_OFF);
	};
}
