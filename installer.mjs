// Installs the newest firmware on the 3D mouse over USB (Web Serial).
// The firmware is downloaded and checked before the mouse is touched, and read
// back after writing. Saved settings (the stick mapping) are never erased.
import { ESPLoader, Transport } from './vendor/esptool-js-0.7.0.js';

const USB = { usbVendorId: 0x303a, usbProductId: 0x1001 }; // ESP32-C3 built-in USB
const CONNECT_ATTEMPTS = 3;
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let chip = ''; // the only chip these firmwares run on
let firmwares = []; // from firmwares.json, in display order
let release = null; // the chosen one, with the downloaded bytes in parts[].data
let busy = false;

// ---- Page -----------------------------------------------------------------

function log(text) {
  $('log').textContent += `${new Date().toISOString().slice(11, 23)} ${text}\n`;
}

function show(kind, title, text = '', steps = []) {
  $('status').hidden = false;
  $('status').className = kind;
  $('status-title').textContent = title;
  $('status-text').textContent = text;
  $('status-text').hidden = !text;
  $('status-steps').hidden = !steps.length;
  $('status-steps').replaceChildren(...steps.map((step) => {
    const li = document.createElement('li');
    li.textContent = step;
    return li;
  }));
  log(`[${kind || 'info'}] ${title}`);
}

function progress(percent) {
  $('progress').hidden = percent === null;
  if (percent !== null) $('progress').value = percent;
}

class UserError extends Error {
  constructor(title, text, steps) {
    super(title);
    Object.assign(this, { title, text, steps });
  }
}

const interrupted = () => new UserError(
  'The install did not finish',
  'The mouse is not broken. It just needs the install to run again:',
  [
    'Unplug the mouse, wait a few seconds and plug it back in.',
    'Click Install again.',
    'If it still fails: unplug the mouse, hold down the small BOOT button on its board, ' +
      'plug it in while holding, then let go and click Install.',
  ]);

// ---- Firmware download ----------------------------------------------------

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function download(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response;
}

async function loadParts(firmware) {
  await Promise.all(firmware.parts.map(async (part) => {
    if (part.data) return; // already downloaded
    const buffer = await (await download(part.path)).arrayBuffer();
    if (hex(await crypto.subtle.digest('SHA-256', buffer)) !== part.sha256) {
      throw new Error(`${part.path}: damaged download`);
    }
    part.data = new Uint8Array(buffer);
  }));
}

// Downloads the chosen firmware. Install stays disabled until it is complete.
async function choose(firmware) {
  release = firmware;
  $('install').disabled = true;
  $('status').hidden = true;
  log(`chosen: ${firmware.kind} ${firmware.version}`);
  try {
    await loadParts(firmware);
    if (release === firmware) $('install').disabled = false; // not changed meanwhile
  } catch (error) {
    if (release === firmware) downloadFailed(error);
  }
}

function downloadFailed(error) {
  log(`${error.name}: ${error.message}`);
  show('bad', 'Could not download the update',
    'Check your internet connection and reload this page. The mouse has not been changed.');
}

function line(className, text) {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  return span;
}

// One firmware: just show its version. Several: a list to choose from.
function showFirmwares(selected) {
  if (firmwares.length === 1) {
    $('version').textContent = `Newest version: ${selected.version} (${selected.date})`;
    $('notes').textContent = selected.notes;
    $('notes').hidden = !selected.notes;
    return;
  }
  $('version').hidden = true;
  $('kinds').hidden = false;
  for (const firmware of firmwares) {
    const label = document.createElement('label');
    label.className = 'kind';
    const input = document.createElement('input');
    Object.assign(input, { type: 'radio', name: 'kind', value: firmware.kind, checked: firmware === selected });
    input.addEventListener('change', () => choose(firmware));
    const text = document.createElement('span');
    text.append(line('title', firmware.title), line('', firmware.description),
      line('small muted', `Version ${firmware.version} (${firmware.date}): ${firmware.notes}`));
    label.append(input, text);
    $('kinds').append(label);
  }
}

// ---- Talking to the mouse -------------------------------------------------

// A reset can make the mouse drop off USB and come back as a new port object.
async function currentPort(previous) {
  const ports = (await navigator.serial.getPorts()).filter((port) => {
    const info = port.getInfo();
    return info.usbVendorId === USB.usbVendorId && info.usbProductId === USB.usbProductId;
  });
  return ports.includes(previous) ? previous : ports[0] ?? previous;
}

async function closeQuietly(transport) {
  try { await Promise.race([transport.disconnect(), sleep(2000)]); } catch { /* already gone */ }
}

async function connect(port) {
  let busyPort = false;
  for (let attempt = 1; attempt <= CONNECT_ATTEMPTS; attempt++) {
    port = await currentPort(port);
    const transport = new Transport(port);
    const terminal = { clean() {}, writeLine: log, write: log };
    try {
      const loader = new ESPLoader({ transport, baudrate: 115200, terminal });
      await loader.main();
      return { port, transport, loader };
    } catch (error) {
      log(`connect attempt ${attempt}: ${error.name}: ${error.message}`);
      busyPort = /failed to open|already open/i.test(error.message);
      await closeQuietly(transport);
      await sleep(1000);
    }
  }
  if (busyPort) {
    throw new UserError('Another program is using the mouse',
      'Close the simulator, the SolidWorks bridge and any other tab or program that uses the mouse. ' +
      'Then click Install again.');
  }
  throw interrupted();
}

async function write({ loader }) {
  const same = async (part) => (await loader.flashMd5sum(part.offset, part.data.length)) === part.md5;

  // Usually only the program itself changed, so the boot files stay untouched.
  const changed = [];
  for (const part of release.parts) {
    if (!(await same(part))) changed.push(part);
  }
  log(`parts to write: ${changed.map((part) => part.path).join(', ') || 'none'}`);
  if (!changed.length) return false;

  const total = changed.reduce((sum, part) => sum + part.data.length, 0);
  let before = 0, current = 0;
  await loader.writeFlash({
    fileArray: changed.map((part) => ({ data: part.data, address: part.offset })),
    flashSize: 'keep', flashMode: 'keep', flashFreq: 'keep',
    eraseAll: false, compress: true,
    reportProgress(index, written, size) {
      if (index !== current) { before += changed[current].data.length; current = index; }
      progress(Math.floor(100 * (before + changed[index].data.length * written / size) / total));
    },
  });
  for (const part of changed) {
    if (!(await same(part))) throw new Error(`${part.path}: read-back does not match`);
  }
  return true;
}

// Asks the running firmware for its version. Returns null if it never answers.
async function askVersion(port, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    port = await currentPort(port);
    let reader, asking;
    try {
      await port.open({ baudRate: 115200 });
      reader = port.readable.getReader();
      const ask = async () => {
        const writer = port.writable.getWriter();
        try { await writer.write(new TextEncoder().encode('\nversion\n')); } finally { writer.releaseLock(); }
      };
      asking = setInterval(() => ask().catch(() => {}), 500);
      const stop = setTimeout(() => reader.cancel().catch(() => {}), end - Date.now());
      const decoder = new TextDecoder();
      let text = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text = (text + decoder.decode(value, { stream: true })).slice(-4000);
          const match = text.match(/# firmware (\S+)\r?\n/);
          if (match) return match[1];
        }
      } finally { clearTimeout(stop); }
    } catch (error) {
      log(`waiting for the mouse: ${error.message}`);
    } finally {
      clearInterval(asking);
      try { await reader?.cancel(); } catch { /* port gone */ }
      try { reader?.releaseLock(); } catch { /* port gone */ }
      try { await port.close(); } catch { /* port gone */ }
    }
    await sleep(500);
  }
  return null;
}

// ---- Install button -------------------------------------------------------

async function choosePort() {
  try {
    return await navigator.serial.requestPort({ filters: [USB] });
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    throw new UserError('No mouse was chosen', 'If the list in the small window was empty:', [
      'Check that both ends of the USB cable are pushed all the way in.',
      'Try another USB cable. Some cables only charge and cannot carry data.',
      'Click Install again.',
    ]);
  }
}

async function install() {
  const chosen = await choosePort();
  const title = `${release.title} ${release.version}`;
  busy = true;
  progress(0);
  show('', 'Connecting to the mouse…');
  const session = await connect(chosen);
  let written;
  try {
    log(`chip: ${session.loader.chip.CHIP_NAME}`);
    if (session.loader.chip.CHIP_NAME !== chip) {
      throw new UserError('This is not the 3D mouse',
        `The chosen device has a different chip (${session.loader.chip.CHIP_NAME}). Nothing was changed.`);
    }
    show('', `Installing ${title}…`, 'Do not unplug the mouse.');
    written = await write(session);
    await session.transport.setRTS(true); // restart into the new firmware
    await sleep(100);
    await session.loader.after('hard_reset');
  } finally {
    await closeQuietly(session.transport);
  }

  progress(100);
  show('', 'Checking that the mouse starts…', 'Keep it still for a few seconds.');
  const version = await askVersion(session.port);
  log(`mouse reports: ${version}`);
  if (version === `${release.kind}-${release.version}`) {
    show('good', written ? 'Done' : 'Already installed',
      `The mouse is running ${title}. You can close this page.`);
  } else {
    throw new UserError('Installed, but the mouse did not answer', 'Try this:', [
      'Unplug the mouse, wait a few seconds and plug it back in.',
      'Click Install again.',
      'If you see this message again, copy the technical details below and send them to whoever gave you this link.',
    ]);
  }
}

async function onInstall() {
  $('install').disabled = $('kinds').disabled = true;
  try {
    await install();
  } catch (error) {
    log(`${error.name}: ${error.message}`);
    const shown = error instanceof UserError ? error : interrupted();
    show('bad', shown.title, shown.text, shown.steps);
  } finally {
    busy = false;
    progress(null);
    $('install').disabled = $('kinds').disabled = false;
  }
}

$('copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('log').textContent);
  $('copy').textContent = 'Copied';
  setTimeout(() => { $('copy').textContent = 'Copy details'; }, 2000);
});
addEventListener('beforeunload', (event) => { if (busy) event.preventDefault(); });
$('install').addEventListener('click', onInstall);

log(navigator.userAgent);
if (!('serial' in navigator)) {
  $('version').hidden = true;
  show('bad', 'This browser cannot install updates',
    'Open this page in Google Chrome or Microsoft Edge on a computer, not on a phone.');
} else {
  try {
    const list = await (await download(`firmwares.json?t=${Date.now()}`, { cache: 'no-store' })).json();
    ({ chip, firmwares } = list);
    // A link ending in ?firmware=<kind> opens with that firmware selected.
    const wanted = new URLSearchParams(location.search).get('firmware');
    const linked = firmwares.find((firmware) => firmware.kind === wanted);
    showFirmwares(linked ?? firmwares[0]);
    await choose(linked ?? firmwares[0]);
    if (wanted && !linked) {
      show('bad', 'The firmware in your link is no longer available',
        'Ask whoever sent you the link which one to install.');
    }
  } catch (error) {
    $('version').hidden = true;
    downloadFailed(error);
  }
}
