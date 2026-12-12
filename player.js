const output = document.querySelector('#display');
const statusLine = document.querySelector('#status');
const form = document.querySelector('form');
const device = new FieldDevices(output);
const stats = window.quakeStats = {frames: 0};
const inputSurface = document.querySelector('#input');
inputSurface.onclick = () => {
  inputSurface.focus();
  if (stats.frames && document.pointerLockElement !== inputSurface) {
    const request = inputSurface.requestPointerLock?.();
    request?.catch(() => {});
  }
};
document.addEventListener('mousemove', event => {
  if (document.pointerLockElement === inputSurface) {
    Module._fs32_mouse_motion(event.movementX * 2, event.movementY * 2);
  }
});
inputSurface.oncontextmenu = event => event.preventDefault();
const mouseButtons = [0, 2, 1];
const heldMouseButtons = new Set();
inputSurface.addEventListener('mousedown', event => {
  const button = mouseButtons[event.button];
  if (button === undefined || !stats.frames) return;
  heldMouseButtons.add(button);
  Module._fs32_mouse_button(button, 1);
});
window.addEventListener('mouseup', event => {
  const button = mouseButtons[event.button];
  if (heldMouseButtons.delete(button)) Module._fs32_mouse_button(button, 0);
});
function releaseMouseButtons() {
  for (const button of heldMouseButtons) Module._fs32_mouse_button(button, 0);
  heldMouseButtons.clear();
}
window.addEventListener('blur', releaseMouseButtons);
inputSurface.addEventListener('pointercancel', releaseMouseButtons);
document.addEventListener('pointerlockchange', () => {
  if (!document.pointerLockElement) releaseMouseButtons();
});

const gamePadKeys = {0: 207, 1: 208, 6: 210, 7: 209, 8: 211, 9: 27};
const menuPadKeys = {0: 13, 1: 27, 9: 27, 12: 128, 13: 129, 14: 130, 15: 131};
const heldPadKeys = new Map();
let padId = null;
let previousPadButtons = [];

function stick(value = 0) {
  const deadZone = 0.18;
  const scaled = Math.max(0, (Math.abs(value) - deadZone) / (1 - deadZone));
  return Math.sign(value) * scaled ** 2;
}

function pollPad() {
  const pad = document.hasFocus() && Array.from(navigator.getGamepads?.() ?? [])
    .find(candidate => candidate?.connected && candidate.mapping === 'standard');
  const identity = pad ? pad.index + ':' + pad.id : null;
  if (identity !== padId) {
    for (const key of heldPadKeys.values()) Module._fs32_pad_key(key, 0);
    heldPadKeys.clear();
    previousPadButtons = pad?.buttons.map(button => button.pressed || button.value > .5) ?? [];
    padId = identity;
  }
  const playing = Module._fs32_pad_mode();
  const [side, forward, yaw, pitch] = [0, 1, 2, 3].map(index => stick(playing ? pad?.axes[index] : 0));
  Module._fs32_pad_axes(side, -forward, yaw, pitch);
  if (!pad) return;
  const buttons = pad.buttons.map(button => button.pressed || button.value > .5);
  for (const [index, key] of heldPadKeys) {
    if (buttons[index]) continue;
    Module._fs32_pad_key(key, 0);
    heldPadKeys.delete(index);
  }
  const mapping = playing ? gamePadKeys : menuPadKeys;
  buttons.forEach((pressed, index) => {
    if (!pressed || previousPadButtons[index]) return;
    if (playing && (index === 4 || index === 5)) Module._fs32_pad_cycle(index === 4 ? -1 : 1);
    const key = mapping[index];
    if (key === undefined) return;
    heldPadKeys.set(index, key);
    Module._fs32_pad_key(key, 1);
  });
  previousPadButtons = buttons;
}
inputSurface.addEventListener('keydown', event => {
  if (stats.frames && event.key === 'Tab') event.preventDefault();
});

form.onsubmit = async event => {
  event.preventDefault();
  const files = Array.from(form.querySelector('input').files);
  const names = files.map(file => file.name.toLowerCase());
  if (!names.includes('pak0.pak') || names.some(name => !/^pak[01]\.pak$/.test(name)) ||
      new Set(names).size !== names.length) {
    statusLine.textContent = 'Choose one pak0.pak and optionally one pak1.pak from Quake id1.';
    return;
  }
  const start = form.querySelector('button');
  start.disabled = true;
  try {
    const data = await Promise.all(files.map(file => file.arrayBuffer()));
    if (data.some(buffer => new TextDecoder().decode(buffer.slice(0, 4)) !== 'PACK'))
      throw Error('Selected file is missing its Quake PACK header.');
    const map = form.querySelector('select').value;
    window.Module = {
      canvas: inputSurface,
      arguments: ['-winsize', '320', '200', '+exec', 'fs32.cfg', '+map', map],
      preRun: [() => {
        Module.FS.mkdir('/id1');
        data.forEach((buffer, i) => Module.FS.writeFile('/id1/' + names[i], new Uint8Array(buffer)));
        Module.FS.writeFile('/id1/fs32.cfg',
          'bind w +forward\nbind s +back\nbind a +moveleft\nbind d +moveright\n' +
          'bind q +left\nbind r +right\nbind e fs32_use\nbind CTRL +attack\nbind SPACE +jump\n' +
          'bind MOUSE1 +attack\nbind MOUSE2 +forward\nbind MOUSE3 +mlook\n' +
          'bind AUX1 fs32_use\nbind AUX2 +jump\nbind AUX3 +attack\nbind AUX4 +speed\nbind AUX5 +showscores\n+mlook\n');
      }],
      presentIndexed(pixels, palette, world, x, y, z, ammo, yaw, pitch, useCount, scoresVisible) {
        device.indexedFrame(pixels, palette);
        stats.ammo = ammo;
        stats.world = world;
        stats.position = [x, y, z];
        stats.yaw = yaw;
        stats.pitch = pitch;
        stats.useCount = useCount;
        stats.scoresVisible = Boolean(scoresVisible);
        pollPad();
        if (++stats.frames === 1) statusLine.textContent = 'Playing · ' + map;
      },
      onAbort(reason) {statusLine.textContent = 'Engine stopped. ' + reason;},
      printErr: console.warn
    };
    const engine = document.createElement('script');
    engine.src = 'quake.js';
    engine.onerror = () => { statusLine.textContent = 'Could not load quake.js. Verify the build and reload.'; };
    statusLine.textContent = 'Loading Quake…';
    document.body.append(engine);
    inputSurface.focus();
  } catch (error) {
    start.disabled = false;
    statusLine.textContent = error.message;
  }
};
