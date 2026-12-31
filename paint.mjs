import { chromium } from 'playwright';
import { createInterface } from 'node:readline/promises';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SITE = 'https://place.trulyno.dev/';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Terminals quote or backslash-escape a dragged-in file.
export function cleanPath(text, windows = process.platform === 'win32') {
  let p = text.trim().replace(/^& /, '').replace(/^(['"])(.*)\1$/, '$2');
  if (!windows) p = p.replace(/\\(.)/g, '$1');
  return p.replace(/^~(?=$|[\\/])/, homedir());
}

// "80" is the width and keeps the shape; "80x60" sets both.
export function parseSize(text, image, max) {
  const m = text.trim().match(/^(\d+)(?:\s*[x×]\s*(\d+))?$/i);
  if (!m) return null;
  const w = +m[1], h = m[2] ? +m[2] : Math.max(1, Math.round(w * image.h / image.w));
  return w > 0 && h > 0 && w <= max.w && h <= max.h ? { w, h } : null;
}

export function parsePoint(text) {
  const m = text.trim().match(/^(-?\d+)\s*[, ]\s*(-?\d+)$/);
  return m && { x: +m[1], y: +m[2] };
}

function oklab([r, g, b]) {
  const [R, G, B] = [r, g, b].map(v => (v /= 255) > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

// Returns the palette index for each pixel, or -1 where the image is transparent.
export function matchPalette(rgba, palette) {
  const labs = palette.map(p => oklab(p.rgb)), seen = new Map(), out = [];
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < 128) { out.push(-1); continue; }
    const key = rgba[i] << 16 | rgba[i + 1] << 8 | rgba[i + 2];
    if (!seen.has(key)) {
      const c = oklab([rgba[i], rgba[i + 1], rgba[i + 2]]);
      const d = labs.map(p => p.reduce((s, v, k) => s + (v - c[k]) ** 2, 0));
      seen.set(key, d.indexOf(Math.min(...d)));
    }
    out.push(seen.get(key));
  }
  return out;
}

// Chromium decodes and scales the image, so no image library is needed.
async function loadImage(page, file) {
  const data = (await readFile(file)).toString('base64');
  return page.evaluate(async b64 => {
    const blob = new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))]);
    globalThis.source = await createImageBitmap(blob);
    return { w: source.width, h: source.height };
  }, data);
}

function scaleImage(page, size) {
  return page.evaluate(({ w, h }) => {
    let from = source, cw = source.width, ch = source.height;
    // Halving in steps keeps detail that one big downscale would lose.
    for (;;) {
      const nw = Math.max(w, Math.ceil(cw / 2)), nh = Math.max(h, Math.ceil(ch / 2));
      const last = nw === w && nh === h, c = new OffscreenCanvas(nw, nh), g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(from, 0, 0, nw, nh);
      if (last) return [...g.getImageData(0, 0, w, h).data];
      from = c; cw = nw; ch = nh;
    }
  }, size);
}

async function savePreview(page, size, indexes, palette, file) {
  const zoom = Math.max(1, Math.min(8, Math.floor(1000 / Math.max(size.w, size.h))));
  const b64 = await page.evaluate(({ size, indexes, colors, zoom }) => {
    const c = document.createElement('canvas'), g = c.getContext('2d');
    c.width = size.w * zoom; c.height = size.h * zoom;
    indexes.forEach((n, i) => {
      if (n < 0) return;
      g.fillStyle = `rgb(${colors[n]})`;
      g.fillRect(i % size.w * zoom, Math.floor(i / size.w) * zoom, zoom, zoom);
    });
    return c.toDataURL('image/png').split(',')[1];
  }, { size, indexes, colors: palette.map(p => p.rgb.join()), zoom });
  await writeFile(file, Buffer.from(b64, 'base64'));
}

async function waitForSignIn(page, site, log) {
  let told = false;
  for (;;) {
    if (page.isClosed()) throw Error('The browser window was closed.');
    try {
      if (page.url().startsWith(site)) {
        const info = await page.evaluate(async () => {
          const r = await fetch('/api/bootstrap', { cache: 'no-store' });
          return r.ok && document.querySelector('canvas.board') && document.querySelector('button.gate')
            && document.querySelector('button.swatch') ? r.json() : null;
        });
        if (info?.me) return info;
      }
    } catch { /* the page is still loading or moving through sign-in */ }
    if (!told) { log('Sign in in the browser window.'); told = true; }
    await sleep(1500);
  }
}

const readPalette = page => page.evaluate(() => [...document.querySelectorAll('button.swatch')].map(e => ({
  name: e.getAttribute('aria-label') || e.title || e.innerText.trim(),
  rgb: getComputedStyle(e).backgroundColor.match(/\d+/g).slice(0, 3).map(Number),
})));

async function readBoard(page, id) {
  const bytes = Buffer.from(await page.evaluate(async id => {
    const r = await fetch(`/api/canvases/${id}/board`, { cache: 'no-store' });
    if (!r.ok) throw Error('Could not read the canvas: ' + r.status);
    const u = new Uint8Array(await r.arrayBuffer());
    let s = '';
    for (let k = 0; k < u.length; k += 8192) s += String.fromCharCode(...u.subarray(k, k + 8192));
    return btoa(s);
  }, id), 'base64');
  const [x0, y0, w, h] = [4, 6, 8, 10].map(o => bytes.readInt16BE(o));
  if (bytes.length !== 12 + w * h) throw Error('The site changed its canvas format, so this tool needs an update.');
  return { x0, y0, w, h, at: (x, y) => bytes[12 + (y - y0) * w + x - x0] };
}

// One small action per call. The "Are you there?" test comes first and in the same tick as any click,
// so the tool can never move, pick a color or click while that question is open. Only the user answers it.
export const step = (page, target) => page.evaluate(({ x, y, name, picked }) => {
  const text = document.body.innerText;
  if (text.includes('Are you there?')) return 'check';
  if (text.includes('Too many attempts')) return 'limited';
  const label = e => e.getAttribute('aria-label') || e.title || e.innerText.trim();
  const press = (key, n) => {
    const board = document.querySelector('canvas.board');
    board.focus();
    for (let i = 0; i < Math.min(n, 60); i++) board.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
  };
  const at = document.querySelector('.pixel-line .coords')?.innerText.match(/(-?\d+)\s*,\s*(-?\d+)/)?.slice(1).map(Number);
  if (!at) { press('ArrowRight', 1); return 'moving'; }
  if (at[0] !== x || at[1] !== y) {
    press(x > at[0] ? 'ArrowRight' : 'ArrowLeft', Math.abs(x - at[0]));
    press(y > at[1] ? 'ArrowDown' : 'ArrowUp', Math.abs(y - at[1]));
    return 'moving';
  }
  const color = document.querySelector('.pixel-line .pixel-story')?.textContent.split('·')[0].trim();
  if (color === name) return 'done';
  const gate = document.querySelector('button.gate');
  if (!picked) {
    [...document.querySelectorAll('button.swatch')].find(e => label(e) === name).click();
    return 'picked';
  }
  if (!gate.classList.contains('ready') || gate.disabled) return 'cooldown';
  gate.click();
  return 'clicked';
}, target);

async function placePixel(page, target, log) {
  let picked = false, clicks = 0, quiet = Date.now();
  while (clicks < 3) {
    const state = await step(page, { ...target, picked });
    if (state === 'done') return true;
    if (state === 'check') {
      log('\n\x07"Are you there?" is showing. Answer it in the browser window.');
      await page.bringToFront();
      while ((await step(page, { ...target, picked: false })) === 'check') await sleep(1000);
      picked = false; quiet = Date.now();
    } else if (state === 'limited') {
      await sleep(3000); quiet = Date.now();
    } else if (state === 'picked') {
      picked = true; await sleep(50);
    } else if (state === 'clicked') {
      clicks++; quiet = Date.now();
      // Give the save up to 5 seconds to show, then look again.
      for (let k = 0; k < 50; k++) {
        await sleep(100);
        const s = await page.evaluate(({ x, y, name }) => {
          if (document.body.innerText.includes('Are you there?')) return 'check';
          const c = document.querySelector('.pixel-line .coords')?.innerText.match(/(-?\d+)\s*,\s*(-?\d+)/);
          return c && +c[1] === x && +c[2] === y
            && document.querySelector('.pixel-line .pixel-story')?.textContent.split('·')[0].trim() === name ? 'done' : '';
        }, target);
        if (s === 'done') return true;
        if (s === 'check') { clicks--; break; }
      }
      picked = false;
    } else {
      if (Date.now() - quiet > 15 * 60_000) throw Error('Nothing moved for 15 minutes. The canvas may be closed or paused.');
      await sleep(state === 'cooldown' ? 200 : 60);
    }
  }
  return false;
}

export async function main({ ask, log = console.log, site = SITE, profile = path.join(homedir(), '.place-painter', 'profile'),
  headless = false, channel, preview = path.resolve('preview.png'), settle = 100_000 }) {
  const until = async (question, parse, problem) => {
    for (;;) {
      const v = await parse(await ask(question));
      if (v) return v;
      log(problem);
    }
  };
  log('Opening the browser...');
  const browser = await chromium.launchPersistentContext(profile, { headless, channel, viewport: null });
  try {
    const page = browser.pages()[0] ?? await browser.newPage();
    await page.goto(site);
    const info = await waitForSignIn(page, site, log);
    const open = info.canvases.filter(c => c.state === 'open');
    if (!open.length) throw Error('No canvas is open right now.');
    const canvas = open.length === 1 ? open[0] : await until(
      `Which canvas is showing? ${open.map(c => c.id).join(', ')}: `, t => open.find(c => String(c.id) === t.trim()), 'Type one of those numbers.');
    const palette = await readPalette(page), board = await readBoard(page, canvas.id);
    log(`Signed in. The canvas goes from ${board.x0},${board.y0} to ${board.x0 + board.w - 1},${board.y0 + board.h - 1}.`);

    const tools = await browser.newPage();
    const image = await until('Image file: ', async t => {
      try { return await loadImage(tools, cleanPath(t)); } catch { return null; }
    }, 'Could not open that image. Use a PNG, JPG, WebP or GIF file.');
    log(`The image is ${image.w}x${image.h}.`);
    const size = await until('Size (80 or 80x60): ', t => parseSize(t, image, board),
      `Type a size that fits the ${board.w}x${board.h} canvas.`);
    const pos = await until('Top-left position (x,y): ', t => {
      const p = parsePoint(t);
      return p && p.x >= board.x0 && p.y >= board.y0 && p.x + size.w <= board.x0 + board.w && p.y + size.h <= board.y0 + board.h && p;
    }, 'The image does not fit there.');

    const indexes = matchPalette(await scaleImage(tools, size), palette);
    await savePreview(tools, size, indexes, palette, preview);
    await tools.close();
    const targets = indexes.map((n, i) => ({ n, x: pos.x + i % size.w, y: pos.y + Math.floor(i / size.w), name: palette[n]?.name })).filter(t => t.n >= 0);
    const wrong = b => targets.filter(t => b.at(t.x, t.y) !== t.n);
    let todo = wrong(board);
    log(`Preview saved: ${preview}\n${todo.length} pixels to place. Existing pixels there are overwritten.`);
    if (!/^y(es)?$/i.test((await ask('Start drawing? (y/n): ')).trim())) return { placed: 0, left: todo.length };

    let placed = 0, failed = 0;
    for (let pass = 0; pass < 3 && todo.length; pass++) {
      const started = Date.now();
      for (const [i, t] of todo.entries()) {
        if (await placePixel(page, t, log)) { placed++; failed = 0; } else if (++failed >= 5) throw Error('5 pixels in a row were refused, so drawing stopped.');
        const minutes = (Date.now() - started) / (i + 1) * (todo.length - i - 1) / 60_000;
        if (process.stdout.isTTY) process.stdout.write(`\r${i + 1}/${todo.length} pixels, about ${Math.ceil(minutes)} min left   `);
        else if ((i + 1) % 100 === 0) log(`${i + 1}/${todo.length} pixels`);
      }
      log('\nChecking the canvas...');
      // The canvas download runs behind the live canvas.
      await sleep(settle);
      todo = wrong(await readBoard(page, canvas.id));
    }
    log(todo.length ? `${todo.length} pixels still differ. Run again to fix.` : 'Done.');
    return { placed, left: todo.length };
  } finally {
    await browser.close().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  main({ ask: q => rl.question(q), channel: process.argv.includes('--chrome') ? 'chrome' : undefined })
    .catch(e => { console.error('\n' + e.message); process.exitCode = 1; })
    .finally(() => rl.close());
}
