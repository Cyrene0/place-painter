import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { cleanPath, parseSize, parsePoint, matchPalette, main } from './paint.mjs';

test('reads answers', () => {
  assert.equal(cleanPath("'/a b/c.png' ", false), '/a b/c.png');
  assert.equal(cleanPath('/a\\ b/c.png', false), '/a b/c.png');
  assert.equal(cleanPath('"C:\\a b\\c.png"', true), 'C:\\a b\\c.png');
  assert.equal(cleanPath('~/c.png', false), homedir() + '/c.png');
  assert.deepEqual(parseSize('50', { w: 100, h: 60 }, { w: 500, h: 500 }), { w: 50, h: 30 });
  assert.deepEqual(parseSize('8x9', { w: 1, h: 1 }, { w: 500, h: 500 }), { w: 8, h: 9 });
  for (const bad of ['', '0', 'abc', '501', '-5']) assert.equal(parseSize(bad, { w: 10, h: 10 }, { w: 500, h: 500 }), null);
  assert.deepEqual(parsePoint('3, 4'), { x: 3, y: 4 });
  assert.equal(parsePoint('3'), null);
});

test('matches the nearest color and skips transparent pixels', () => {
  const pal = [{ rgb: [0, 0, 0] }, { rgb: [255, 0, 0] }, { rgb: [255, 255, 255] }];
  assert.deepEqual(matchPalette([250, 10, 10, 255, 9, 9, 9, 255, 255, 255, 255, 0], pal), [1, 0, -1]);
});

// A small stand-in for the site: same element names, a cooldown, and an "Are you there?" question.
const fakePage = `<!doctype html><canvas class="board" tabindex="0"></canvas><div class="pixel-line"><span class="coords"></span><span class="pixel-story"></span></div>
<button class="swatch" aria-label="Black" style="background:rgb(0,0,0)"></button><button class="swatch" aria-label="Red" style="background:rgb(255,0,0)"></button><button class="swatch" aria-label="White" style="background:rgb(255,255,255)"></button>
<button class="gate ready" aria-label="Place pixel">Place</button><div id="toast" hidden>Your next pixel is not ready yet.</div><div id="q" hidden>Are you there? <button class="swatch" aria-label="Red">Red</button></div>
<script>
const names=['Black','Red','White'],W=20,post=q=>fetch('/log?'+q);let cells=new Array(400).fill(0), x=5,y=5,pick=0,count=0;
const $=s=>document.querySelector(s),busy=()=>!$('#q').hidden;
const show=()=>{$('.coords').textContent=x+', '+y;$('.pixel-story').textContent=names[cells[y*W+x]]+' · someone'};show();setInterval(async()=>{cells=await(await fetch('/cells')).json();show()},50);
$('canvas').onkeydown=e=>{if(busy())post('touched');x=Math.max(0,Math.min(W-1,x+({ArrowRight:1,ArrowLeft:-1}[e.key]||0)));y=Math.max(0,Math.min(W-1,y+({ArrowDown:1,ArrowUp:-1}[e.key]||0)));show()};
document.querySelectorAll('.swatch').forEach((b,i)=>b.onclick=()=>{if(busy())post('touched');pick=i%3});
$('.gate').onclick=()=>{if(busy()){post('touched');return}
 if(++count===1){$('#toast').hidden=false;setTimeout(()=>{$('#toast').hidden=true},300);return}
 if(count===3){setTimeout(()=>{$('#q').hidden=false;post('asked');setTimeout(()=>{$('#q').hidden=true;post('answered')},1500)},80);return}
 const c=y*W+x,p=pick,g=$('.gate');g.disabled=true;g.classList.remove('ready');fetch('/set?c='+c+'&p='+p);setTimeout(()=>{g.disabled=false;g.classList.add('ready')},150)};
</script>`;

test('draws with 4 tabs, repairs a changed pixel and never touches the question', { timeout: 120_000 }, async () => {
  const cells = Buffer.alloc(400), seen = { touched: 0, asked: 0, answered: 0, late: 0, pages: 0, sets: 0 };
  let askedAt = 0;
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/set') {
      cells[+u.searchParams.get('c')] = +u.searchParams.get('p');
      if (seen.asked > seen.answered && Date.now() - askedAt > 500) seen.late++;
      // Someone else paints over a finished pixel once.
      if (++seen.sets === 32) setTimeout(() => { cells[3 * 20 + 10] = 0; }, 150);
      return res.end();
    }
    if (u.pathname === '/log') {
      seen[u.search.slice(1)]++;
      if (u.search === '?asked') askedAt = Date.now();
      return res.end();
    }
    if (u.pathname === '/cells') return res.end(JSON.stringify([...cells]));
    if (u.pathname === '/api/bootstrap') return res.end(JSON.stringify({ me: { placed: 0 }, canvases: [{ id: 3, state: 'open' }] }));
    if (u.pathname === '/api/canvases/3/board') {
      const head = Buffer.alloc(12); head.writeInt16BE(20, 8); head.writeInt16BE(20, 10);
      return res.end(Buffer.concat([head, cells]));
    }
    if (u.pathname === '/') seen.pages++;
    res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(fakePage);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dir = await mkdtemp(path.join(tmpdir(), 'place painter '));
  try {
    // 8x8: left half red, right half white, bottom half transparent.
    const image = path.join(dir, 'my picture.svg.png'), preview = path.join(dir, 'preview.png');
    await writeFile(image, await makePng(8, 8, (x, y) => [255, x < 4 ? 0 : 255, x < 4 ? 0 : 255, y < 4 ? 255 : 0]));
    const answers = ['missing.png', `"${image}"`, '999', '8', '18,18', '10,3', 'y'], logs = [];
    const result = await main({ ask: async () => answers.shift(), log: m => logs.push(m), site: `http://127.0.0.1:${server.address().port}/`,
      profile: path.join(dir, 'profile'), headless: true, preview, settle: 600, watch: false });
    assert.equal(result.left, 0);
    assert.ok(result.placed >= 33);
    for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) {
      const inside = x >= 10 && x < 18 && y >= 3 && y < 7;
      assert.equal(cells[y * 20 + x], inside ? (x < 14 ? 1 : 2) : 0, `pixel ${x},${y}`);
    }
    assert.equal(seen.touched, 0);
    assert.equal(seen.late, 0);
    assert.equal(seen.pages, 4);
    assert.ok(seen.asked >= 1);
    assert.ok(logs.some(l => l.includes('Are you there?')));
    assert.ok((await stat(preview)).size > 0);
  } finally {
    server.close(); server.closeAllConnections();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

async function makePng(w, h, color) {
  const { deflateSync, crc32 } = await import('node:zlib');
  const raw = Buffer.concat(Array.from({ length: h }, (_, y) => Buffer.from([0, ...Array.from({ length: w }, (_, x) => color(x, y)).flat()])));
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head.set([8, 6], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
