// Full-stack Playwright E2E + visual QA suite for the zh1z-campus outdoor seating system.
// Spins up a local HTTP server (serving output/site/) + local online/server.py on free
// loopback ports (never connects externally).
// Usage:
//   node work/test-seats.cjs [--screenshots=<dir>]
const {chromium} = require('playwright-core');
const esbuild = require('esbuild');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const {setTimeout: pause} = require('node:timers/promises');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'output/site');
const SEATS_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/seats.json'), 'utf8'));
const SEAT_MAP = new Map(SEATS_JSON.seats.map(s => [s.id, s]));

const shotArg = process.argv.find(a => a.startsWith('--screenshots='));
const SHOT_DIR = shotArg ? path.resolve(shotArg.slice('--screenshots='.length))
  : (process.env.SEAT_SCREENSHOTS_DIR ? path.resolve(process.env.SEAT_SCREENSHOTS_DIR) : null);

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, 'src', rel), 'utf8');
}

async function buildInstrumentedBundle(wsPort) {
  const ways = JSON.parse(readSrc('site.json')).ways;
  const bend = JSON.parse(readSrc('ground.json')).theaterBend;
  if (bend) ways[19].points.splice(-8, 4, ...bend);
  const plan = {
    walls: Object.values(ways).filter(v => v.tags.building).map(v => v.points),
    roads: [18, 19, 20, 23, 190, 193, 216, 226, 231, 70].map(k => ways[k].points)
  };
  const voiceFile = path.join(ROOT, 'local_assets/niulai/mama.mp3');
  const voice = fs.existsSync(voiceFile) ? fs.readFileSync(voiceFile, 'base64') : '';
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const birdFiles = {};
  for (const level of ['mid', 'low']) {
    const raw = fs.readFileSync(path.join(ROOT, `assets/peacock/peacock_${level}.glb`));
    birdFiles[level] = '/campus-' + sha(raw).slice(0, 16) + '.glb';
  }
  const tabby = fs.readFileSync(path.join(ROOT, 'assets/tabby/tabby.glb'));
  const tabbyFile = 'campus-' + sha(tabby).slice(0, 16) + '.glb';
  const cats = {
    routes: JSON.parse(fs.readFileSync(path.join(ROOT, 'assets/tabby/cat_routes.json'), 'utf8')),
    url: '/' + tabbyFile
  };

  const qaHook = `
window.__seatQA = {
  getState() {
    const p = player;
    const active = seats?.activeSlot || null;
    const cand = seats?.candidateSlot || null;
    return {
      phase: seats?.state ?? null,
      activeSeat: seats?.activeSeat?.id ?? null,
      activeSlot: active ? { seatId: active.seatId, slotId: active.slotId, key: active.key, position: active.position, yaw: active.yaw } : null,
      candidateSeat: seats?.candidateSeat?.id ?? null,
      candidateSlot: cand ? { seatId: cand.seatId, slotId: cand.slotId, key: cand.key } : null,
      rootPos: p ? [p.root.position.x, p.root.position.y, p.root.position.z] : null,
      rootScale: p ? p.root.scale.toArray() : null,
      rootYaw: p ? p.root.rotation.y : null,
      rootVisible: p ? p.root.visible : null,
      motorPos: p ? [p.motor.position.x, p.motor.position.y, p.motor.position.z] : null,
      m: p ? { sitting: !!p.m.sitting, air: !!p.m.air, riding: !!p.m.riding, vy: p.m.vy } : null,
      camPos: p ? [p.camera.position.x, p.camera.position.y, p.camera.position.z] : null,
      camYaw: p ? p.camera.rotation.y : null,
      flyYaw: fly.rotation.y,
      flyPitch: fly.rotation.x,
      first: p ? p.first : false,
      character: p ? p.character : null,
      sitMetrics: p ? p.sitMetrics : null,
      visitPlace: visit?.place ?? null,
      photoActive: !!photo?.active,
      onPitch: !!drawLive?.onPitch?.(),
      kickPose: !!drawLive?.kickPose?.(),
      onlineMode: !!drawLive?.isOnlineMode?.(),
      connected: !!drawLive?.isConnected?.(),
      seatsSupported: !!drawLive?.seatsSupported?.(),
      occupancy: drawLive?.getSeatOccupancy ? Array.from(drawLive.getSeatOccupancy().entries()) : [],
      seatDebugExists: typeof globalThis.seatDebug !== 'undefined',
      debugOverlayExists: !!scene.getObjectByName('SeatDebugOverlay')
    };
  },
  getRemotes() {
    return drawLive?.__qaRemotes ? drawLive.__qaRemotes() : [];
  },
  getSelfId() {
    return drawLive?.__qaSelfId ? drawLive.__qaSelfId() : 0;
  },
  auditTheater(){
    const p = player.motor.position, saved = {...p}, world = player.world, yaw = fly.rotation.y;
    const issues = [];
    let count = 0;
    for (const row of seats.index.seats.filter(s => s.type === 'theater')) {
      for (const slot of row.slots) {
        count++;
        const [x,y,z] = slot.standPosition;
        Object.assign(p,{x,y,z});
        p.y = world.ground(p,.29);
        // From each block's far end, walk the full length to the aisle.
        if ([0,14,15,29].includes(slot.id)) {
          const target = row.position[0] + (slot.id<15?-6.6:6.6);
          const walker = {...p};
          player.motor.advance(walker,{air:false,vy:0},target-x,0,Math.abs(target-x)/2.22);
          if (Math.abs(walker.x-target)>.05 || Math.abs(walker.z-z)>.05)
            issues.push([slot.key,'aisle',walker.x,target,walker.z-z]);
        }
        fly.rotation.y = slot.rearEntry ? Math.PI : 0;
        seats.updateNearby(performance.now(), true);
        if (seats.candidateSlot !== slot || Math.abs(p.y-y)>.22)
          issues.push([slot.key,'selection',seats.candidateSlot?.key,p.y,y]);
        for (const sign of [-1,1]) {
          const q = {...p,x:x+sign*.08};
          world.slide(p,q,false,player.motor.config);
          if (Math.abs(q.x-x)<.077 || Math.abs(q.z-z)>.005)
            issues.push([slot.key,'slide',q.x-x,q.z-z]);
        }
      }
    }
    Object.assign(p,saved);fly.rotation.y=yaw;
    return {count,failed:issues.length,examples:issues.slice(0,8)};
  },
  warpTo(x, y, z, lookX, lookY, lookZ) {
    if (!visit) selectWalk();
    if (seats?.isActive?.()) seats.leave({ immediate: true, skipMove: true });
    contextFor(null);
    player.motor.reset();
    walkPosition([x, -z, y]);
    if (Number.isFinite(lookX) && Number.isFinite(lookY) && Number.isFinite(lookZ)) {
      fly.lookAt(lookX, lookY, lookZ);
    }
    walkHud();
    seats?.updateNearby(performance.now(), true);
    seats?.syncUI();
    redraw();
    drawLive?.sendPose?.(true);
  },
  frameCamera(camYaw, camPitch) {
    fly.rotation.y = camYaw;
    fly.rotation.x = camPitch;
    redraw();
  },
  zoomBy(lines) {
    player.zoomBy(lines);
    redraw();
  },
  setNight(on) {
    if (night !== !!on) { night = !!on; redraw(); }
  },
  toggleSit() {
    return seats?.toggle?.();
  },
  redraw() {
    redraw();
  }
};
`;

  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/viewer.js')],
    nodePaths: [path.join(__dirname, 'node_modules')],
    bundle: true,
    minify: false,
    write: false,
    charset: 'utf8',
    define: {
      campusCats: JSON.stringify(cats),
      campusBirdFiles: JSON.stringify(birdFiles),
      niulaiVoice: JSON.stringify(voice),
      campusPlan: JSON.stringify(plan),
      border: JSON.stringify(JSON.parse(readSrc('site.json')).ways['34'].points)
    },
    plugins: [{
      name: 'seat-qa-hooks',
      setup(build) {
        build.onLoad({filter: /[\\/](viewer|live)\.js$/}, args => {
          const base = path.basename(args.path);
          let contents = fs.readFileSync(args.path, 'utf8');
          if (base === 'viewer.js') {
            contents = contents.replace('start().catch', qaHook + '\nstart().catch');
            assert.ok(contents.includes('window.__seatQA'), 'viewer QA hook injection');
          } else if (base === 'live.js') {
            contents = contents.replace(
              "const host='127.0.0.1:18785';",
              `const host='127.0.0.1:${wsPort}';`
            );
            const liveQA = `
 draw.__qaSelfId = () => id;
 draw.__qaRemotes = () => {
   const out = [];
   for (const [k, p] of people) {
     if (k === id) continue;
     const o = characters.get(k);
     out.push({
       uid: k,
       name: p.name,
       character: p.character,
       kit: p.kit,
       color: p.color,
       sitting: !!p.sitting,
       seat: p.seat ? { seatId: p.seat.seatId, slotId: p.seat.slotId } : null,
       target: p.target ? [p.target.x, p.target.y, p.target.z] : null,
       rendered: !!o,
       visible: !!o?.group.visible,
       pos: o ? [o.group.position.x, o.group.position.y, o.group.position.z] : null,
       yaw: o ? o.group.rotation.y : null,
       sitState: o ? o.sit.state : null,
       sitWeight: o ? o.sit.weight : 0,
       labelY: o ? o.label.sprite.position.y : null,
       offset: o?.offset ? [o.offset.x, o.offset.y, o.offset.z] : null,
       spot: o?.spot ? [o.spot.x, o.spot.y, o.spot.z] : null
     });
   }
   return out;
 };
`;
            contents = contents.replace('return draw;', liveQA + '\n return draw;');
            assert.ok(contents.includes('draw.__qaRemotes'), 'live QA hook injection');
          }
          return {contents, loader: 'js'};
        });
      }
    }]
  });
  return result.outputFiles[0].text;
}

function startStaticServer(httpPort, wsPort) {
  assert.ok(fs.existsSync(path.join(SITE, 'index.html')), 'Run `node src/pack.cjs` first');
  const server = http.createServer((req, res) => {
    const clean = (req.url || '/').split('?')[0];
    if (clean === '/' || clean === '/campus/') {
      const body = fs.readFileSync(path.join(SITE, 'index.html'));
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache'});
      res.end(body);
      return;
    }
    if (/^\/(campus-[a-f0-9]{16}\.glb|tour-[a-f0-9]{16}\.js)$/.test(clean)) {
      const gzPath = path.join(SITE, clean.slice(1) + '.gz');
      if (!fs.existsSync(gzPath)) {
        res.writeHead(404); res.end('Not found'); return;
      }
      if (clean.startsWith('/tour-') && wsPort !== 18785) {
        const rawJs = zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf8');
        const patched = rawJs.replaceAll('127.0.0.1:18785', `127.0.0.1:${wsPort}`);
        res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache'});
        res.end(patched);
        return;
      }
      const ctype = clean.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'model/gltf-binary';
      res.writeHead(200, {'Content-Type': ctype, 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache'});
      fs.createReadStream(gzPath).pipe(res);
      return;
    }
    res.writeHead(404); res.end('Not found');
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(httpPort, '127.0.0.1', () => resolve(server));
  });
}

async function startWsServer(wsPort, httpPort) {
  const py = process.platform === 'win32'
    ? path.join(ROOT, '.venv/Scripts/python.exe')
    : path.join(ROOT, '.venv/bin/python');
  const env = {
    ...process.env,
    CAMPUS_PORT: String(wsPort),
    CAMPUS_PRIVATE: '1',
    CAMPUS_FOOTBALL: '1',
    CAMPUS_ORIGINS: `http://127.0.0.1:${httpPort} http://localhost:${httpPort}`
  };
  const proc = spawn(py, ['-B', 'online/server.py'], {cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']});
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d.toString(); });
  for (let i = 0; i < 60; i++) {
    if (proc.exitCode !== null) throw new Error(`online/server.py exited early (${proc.exitCode}): ${stderr}`);
    const ok = await new Promise(resolve => {
      const sock = net.connect(wsPort, '127.0.0.1', () => { sock.end(); resolve(true); });
      sock.on('error', () => resolve(false));
    });
    if (ok) return proc;
    await pause(100);
  }
  proc.kill();
  throw new Error(`Timed out waiting for online/server.py on port ${wsPort}: ${stderr}`);
}

function approx(a, b, tol, label) {
  assert.ok(Math.abs(a - b) <= tol, `${label}: expected ${a} ≈ ${b} (tol ${tol}, diff ${Math.abs(a - b).toFixed(4)})`);
}

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function angleDiff(a, b) {
  return Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
}

function standSpotFor(seatId, slotIdx = 0) {
  const seat = SEAT_MAP.get(seatId);
  assert.ok(seat, `Unknown seat ${seatId}`);
  const slot = seat.slots[slotIdx];
  assert.ok(slot, `Unknown slot ${seatId}:${slotIdx}`);
  const sp = slot.standPosition;
  return {
    seat, slot,
    x: sp[0], y: sp[1], z: sp[2],
    lookX: slot.position[0], lookY: slot.position[1] + 0.15, lookZ: slot.position[2]
  };
}

async function openClient(browser, baseUrl, opts = {}) {
  const {
    name = 'qa_' + Math.floor(Math.random() * 9000 + 1000),
    character = 'frog',
    kit = 0,
    color = character === 'niulai' ? 3 : 0,
    mobile = false,
    viewport = mobile ? {width: 844, height: 390} : {width: 1280, height: 720},
    instrumented = true,
    qaBundle = null,
    urlSuffix = '',
    online = true,
    errors = []
  } = opts;
  const ctx = await browser.newContext({
    isMobile: mobile,
    hasTouch: mobile,
    viewport,
    deviceScaleFactor: 1
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => { errors.push(`[${name}] pageerror: ${e.message}`); console.error(`[${name}] pageerror:`, e.message); });
  page.on('console', m => {
    if (m.type() === 'error') {
      errors.push(`[${name}] console.error: ${m.text()}`);
      console.error(`[${name}] console.error:`, m.text());
    }
  });
  if (instrumented && qaBundle) {
    await page.route(/\/tour-[a-f0-9]{16}\.js$/, route => route.fulfill({
      contentType: 'application/javascript; charset=utf-8',
      body: qaBundle
    }));
  }
  await page.addInitScript(({name, character, kit, color, online}) => {
    localStorage.setItem('zhyz.look.v2', JSON.stringify({name, character, kit, color, enabled: online}));
  }, {name, character, kit, color, online});

  await page.goto(baseUrl + urlSuffix, {timeout: 60000});
  await page.waitForSelector('#cover', {state: 'detached', timeout: 90000});
  if (online && instrumented) {
    await page.waitForFunction(() => window.__seatQA?.getState().connected && window.__seatQA?.getState().seatsSupported, null, {timeout: 15000});
  } else if (online) {
    await page.waitForFunction(() => parseInt(document.getElementById('liveCount').textContent) > 0, null, {timeout: 15000});
  }
  return {ctx, page, name};
}

const lastWarpByPage = new WeakMap();
async function warpNearSlot(page, seatId, slotIdx = 0) {
  const prev = lastWarpByPage.get(page) || 0;
  const wait = 1150 - (Date.now() - prev);
  if (wait > 0) await pause(wait);
  const sp = standSpotFor(seatId, slotIdx);
  await page.evaluate(s => window.__seatQA.warpTo(s.x, s.y, s.z, s.lookX, s.lookY, s.lookZ), sp);
  lastWarpByPage.set(page, Date.now());
  await pause(150);
  return sp;
}

async function waitSeated(page, seatId, slotId = null, timeout = 8000) {
  await page.waitForFunction(({seatId, slotId}) => {
    const st = window.__seatQA.getState();
    return st.phase === 'seated' && st.activeSlot && st.activeSlot.seatId === seatId && (slotId === null || st.activeSlot.slotId === slotId);
  }, {seatId, slotId}, {timeout});
}

async function waitStanding(page, timeout = 6000) {
  await page.waitForFunction(() => {
    const st = window.__seatQA.getState();
    return st.phase === 'standing' && !st.m.sitting;
  }, null, {timeout});
}

async function waitRemoteSeated(page, remoteName, seatId, slotId = null, timeout = 8000) {
  await page.waitForFunction(({remoteName, seatId, slotId}) => {
    const r = window.__seatQA.getRemotes().find(x => x.name === remoteName);
    return r && r.sitting && r.seat && r.seat.seatId === seatId && (slotId === null || r.seat.slotId === slotId) && r.visible && r.sitWeight >= 0.99;
  }, {remoteName, seatId, slotId}, {timeout});
}

async function shot(page, filename) {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, {recursive: true});
  await pause(220);
  const full = path.join(SHOT_DIR, filename);
  await page.screenshot({path: full});
  console.log('SHOT:', full);
}

async function frameSeatedShot(page, slotYaw, relYaw = 0.72, pitch = 0.02, targetZoom = 2.65) {
  await page.evaluate(({yaw, pitch, targetZoom}) => {
    window.__seatQA.frameCamera(yaw, pitch);
    window.__seatQA.zoomBy(-9999);
    const lines = Math.log(Math.max(1.48, Math.min(6.8, targetZoom)) / 1.48) / 0.0012;
    window.__seatQA.zoomBy(lines);
    window.__seatQA.redraw();
  }, {yaw: slotYaw + relYaw, pitch, targetZoom});
  await pause(320);
}

function rectsOverlap(a, b, margin = 0) {
  if (!a || !b) return false;
  return !(a.x + a.width + margin <= b.x || b.x + b.width + margin <= a.x ||
           a.y + a.height + margin <= b.y || b.y + b.height + margin <= a.y);
}

async function main() {
  const httpPort = await findFreePort();
  const wsPort = await findFreePort();
  const baseUrl = `http://127.0.0.1:${httpPort}/`;
  console.log(`Starting local seat E2E on HTTP=${httpPort} WS=${wsPort}`);

  const qaBundle = await buildInstrumentedBundle(wsPort);
  const staticSrv = await startStaticServer(httpPort, wsPort);
  const wsProc = await startWsServer(wsPort, httpPort);
  const errors = [];
  let browser;
  const openContexts = [];

  try {
    browser = await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || 'chrome',
      args: [
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows'
      ]
    });

    // =========================================================================
    if (process.argv.includes('--theater')) {
      const {ctx,page} = await openClient(browser,baseUrl,{qaBundle,errors,name:'Theater'});
      openContexts.push(ctx);
      await warpNearSlot(page,'theater_lower_01',0);
      const audit = await page.evaluate(()=>window.__seatQA.auditTheater());
      console.log(audit);
      assert.equal(audit.count,690);
      assert.equal(audit.failed,0);
      for(const [id,i] of [['theater_lower_01',0],['theater_lower_06',14],['theater_lower_08',18],['theater_lower_09',14],['theater_lower_17',29],
                            ['theater_upper_01',8],['theater_upper_04',5],['theater_upper_06',21]]){
        const sp = await warpNearSlot(page,id,i);
        await page.keyboard.press('g');
        await waitSeated(page,id,i);
        if(id==='theater_lower_06' && SHOT_DIR){
          await frameSeatedShot(page,0,.28,-.31,2.4);
          await shot(page,'theater-table.png');
        }
        await page.keyboard.press('g');
        await waitStanding(page);
        const st = await page.evaluate(()=>window.__seatQA.getState());
        assert.ok(dist3(st.motorPos,sp.slot.standPosition)<.25,JSON.stringify(st.motorPos));
        await page.keyboard.down('d');
        await pause(450);
        await page.keyboard.up('d');
        const after = await page.evaluate(()=>window.__seatQA.getState());
        assert.ok(Math.abs(after.motorPos[0]-st.motorPos[0])>.15,JSON.stringify(after.motorPos));
        console.log('PASS',id,i);
      }
      const second = await openClient(browser,baseUrl,{qaBundle,errors,name:'Neighbor',character:'niulai',mobile:true});
      openContexts.push(second.ctx);
      const row = 'theater_lower_06';
      await warpNearSlot(page,row,1);
      await page.keyboard.press('g');
      await waitSeated(page,row,1);
      await warpNearSlot(second.page,row,2);
      await second.page.tap('#touchSit');
      await waitSeated(second.page,row,2);
      for (const client of [page, second.page]) {
        const scale = await client.evaluate(()=>window.__seatQA.getState().rootScale);
        assert.deepEqual(scale,[1,1,1],'Theater seats must preserve avatar proportions');
      }
      await waitRemoteSeated(page,second.name,row,2);
      await waitRemoteSeated(second.page,'Theater',row,1);
      await frameSeatedShot(page,0,.35,-.25,2.4);
      await shot(page,'theater.png');
      await second.page.tap('#touchSit');
      await waitStanding(second.page);
      console.log('PASS adjacent frog and niulai, mobile sit/stand');
      assert.deepEqual(errors,[]);
      return;
    }
    // 0. Unpatched production bundle check (default clean + ?seatDebug=1 lazy)
    // =========================================================================
    {
      const prod = await openClient(browser, baseUrl, {
        name: 'ProdClean', instrumented: false, online: true, errors
      });
      openContexts.push(prod.ctx);
      const cleanCheck = await prod.page.evaluate(() => ({
        hasSeatDebugGlobal: typeof window.seatDebug !== 'undefined',
        hasDebugBar: !!document.getElementById('seatDebugBar'),
        wHelpHasG: document.querySelector('.wHelp')?.textContent?.includes('G 就座')
      }));
      assert.equal(cleanCheck.hasSeatDebugGlobal, false, 'Default URL must not leak window.seatDebug');
      assert.equal(cleanCheck.hasDebugBar, false, 'Default URL must not render #seatDebugBar');
      assert.equal(cleanCheck.wHelpHasG, true, 'Desktop .wHelp must include G 就座');
      await prod.ctx.close();
      openContexts.pop();

      // Now open unpatched production bundle WITH ?seatDebug=1
      const dbg = await openClient(browser, baseUrl, {
        name: 'ProdDebug', instrumented: false, online: true, urlSuffix: '?seatDebug=1', errors
      });
      openContexts.push(dbg.ctx);
      await dbg.page.waitForSelector('#seatDebugBar', {state: 'visible', timeout: 8000});
      const dbgInfo = await dbg.page.evaluate(() => ({
        count: window.seatDebug?.count,
        slotCount: window.seatDebug?.slotCount,
        buttons: document.querySelectorAll('#seatDebugBar button').length
      }));
      assert.equal(dbgInfo.count, 56, 'Expected 33 outdoor groups and 23 theater rows');
      assert.equal(dbgInfo.slotCount, 780, 'Expected 90 outdoor and 690 theater slots');
      assert.ok(dbgInfo.buttons >= 8, 'seatDebugBar must have representative teleport buttons');
      // Jump to roadside_bench_01 via seatDebug and capture screenshot
      await dbg.page.evaluate(() => window.seatDebug.jumpTo('roadside_bench_01'));
      await pause(300);
      await dbg.page.waitForSelector('#sitPrompt:not([hidden])');
      await dbg.page.keyboard.press('g');
      await dbg.page.waitForSelector('body.sitting', {state: 'attached'});
      await pause(500);
      await shot(dbg.page, '11_seat_debug_overlay.png');
      await dbg.ctx.close();
      openContexts.pop();
      console.log('PASS [0] Unpatched production bundle clean default + ?seatDebug=1 lazy overlay');
    }

    // =========================================================================
    // Launch primary desktop clients A (frog) & B (niulai)
    // =========================================================================
    const clientA = await openClient(browser, baseUrl, {
      name: 'FrogA', character: 'frog', color: 0, kit: 8, qaBundle, errors
    });
    openContexts.push(clientA.ctx);

    // =========================================================================
    // Scenario (1): 奶蛙 (frog) sit & stand (G, WASD seamless walk, Space seamless jump)
    // =========================================================================
    {
      const sp = await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.waitForSelector('#sitPrompt:not([hidden])');
      const promptTxt = await clientA.page.textContent('#sitPrompt');
      assert.ok(promptTxt.includes('G') && promptTxt.includes('坐下'), `Expected G 坐下 prompt, got ${promptTxt}`);

      // Sit with G
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      const st = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.equal(st.character, 'frog');
      assert.equal(st.m.sitting, true);
      assert.ok(dist3(st.rootPos, sp.slot.position) < 0.005, `Frog rootPos mismatch: ${st.rootPos} vs ${sp.slot.position}`);
      assert.ok(angleDiff(st.rootYaw, sp.slot.yaw) < 0.005, `Frog yaw mismatch: ${st.rootYaw} vs ${sp.slot.yaw}`);
      assert.ok((await clientA.page.textContent('#sitPrompt')).includes('起身'), 'Seated prompt must say 起身');

      // Visual shot 01: Frog solo close 3/4 view on roadside_bench_01 (clear of bottom HUD)
      await frameSeatedShot(clientA.page, sp.slot.yaw, 0.92, -0.06, 3.45);
      await shot(clientA.page, '01_frog_solo_roadside.png');

      // Stand with G
      await clientA.page.keyboard.press('g');
      await waitStanding(clientA.page);
      const stoodSt = await clientA.page.evaluate(() => window.__seatQA.getState());
      approx(stoodSt.motorPos[1], sp.seat.floorHeight, 0.15, 'Frog stand floor height');
      assert.ok(Math.hypot(stoodSt.motorPos[0] - sp.slot.position[0], stoodSt.motorPos[2] - sp.slot.position[2]) >= 0.45,
        'Frog stand spot must clear bench');

      // Re-sit & stand via WASD (seamless move without 2nd keypress; face outward onto walkway)
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.evaluate(y => window.__seatQA.frameCamera(y, 0), sp.slot.yaw + Math.PI);
      await pause(120);
      await clientA.page.keyboard.down('w');
      await pause(650);
      await clientA.page.keyboard.up('w');
      await waitStanding(clientA.page);
      const walkedSt = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.ok(Math.hypot(walkedSt.motorPos[0] - sp.slot.position[0], walkedSt.motorPos[2] - sp.slot.position[2]) > 1.2,
        `Holding W from seated must seamlessly stand and walk forward, got ${JSON.stringify(walkedSt.motorPos)}`);

      // Re-sit & stand via Space (seamless chained jump)
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('Space');
      await clientA.page.waitForFunction(() => {
        const s = window.__seatQA.getState();
        return s.phase === 'standing' && s.m.air && s.m.vy > 0;
      }, null, {timeout: 4000});
      // Wait for landing
      await clientA.page.waitForFunction(() => !window.__seatQA.getState().m.air, null, {timeout: 4000});
      console.log('PASS [1] Frog sit & stand (G, WASD walk, Space chained jump)');
    }

    // =========================================================================
    // Scenario (2): 牛来 (niulai) sit & stand
    // =========================================================================
    const clientB = await openClient(browser, baseUrl, {
      name: 'NiulaiB', character: 'niulai', color: 3, kit: 9, qaBundle, errors
    });
    openContexts.push(clientB.ctx);
    {
      // Move clientA away so solo Niulai shot is uncluttered
      await clientA.page.evaluate(() => window.__seatQA.warpTo(-90, 0.15, 110, -90, 1, 100));
      lastWarpByPage.set(clientA.page, Date.now());
      const sp = await warpNearSlot(clientB.page, 'roadside_bench_01', 0);
      await clientB.page.keyboard.press('g');
      await waitSeated(clientB.page, 'roadside_bench_01', 0);
      const st = await clientB.page.evaluate(() => window.__seatQA.getState());
      assert.equal(st.character, 'niulai');
      assert.ok(dist3(st.rootPos, sp.slot.position) < 0.005, 'Niulai rootPos exact slot snap');
      await frameSeatedShot(clientB.page, sp.slot.yaw, 0.92, -0.06, 3.45);
      await shot(clientB.page, '02_niulai_solo_roadside.png');

      // Also verify Niulai on sishui_bench_01
      await clientB.page.keyboard.press('g');
      await waitStanding(clientB.page);
      const sp2 = await warpNearSlot(clientB.page, 'sishui_bench_01', 0);
      await clientB.page.keyboard.press('g');
      await waitSeated(clientB.page, 'sishui_bench_01', 0);
      await frameSeatedShot(clientB.page, sp2.slot.yaw, 0.88, -0.06, 3.45);
      await shot(clientB.page, '02b_niulai_solo_sishui.png');
      await clientB.page.keyboard.press('g');
      await waitStanding(clientB.page);
      console.log('PASS [2] Niulai sit & stand (roadside_bench_01 + sishui_bench_01)');
    }

    // =========================================================================
    // Scenario (3) & (12): 奶蛙 + 牛来 side-by-side + Orbit/V/1P(C)/Polaroid(I)
    // =========================================================================
    {
      const sp0 = await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      const sp1 = await warpNearSlot(clientB.page, 'roadside_bench_01', 1);

      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await clientB.page.keyboard.press('g');
      await waitSeated(clientB.page, 'roadside_bench_01', 1);

      await waitRemoteSeated(clientA.page, 'NiulaiB', 'roadside_bench_01', 1);
      await waitRemoteSeated(clientB.page, 'FrogA', 'roadside_bench_01', 0);

      // Verify exact remote coordinates, zero overlap spread, lowered label
      const remOnA = await clientA.page.evaluate(() => window.__seatQA.getRemotes().find(r => r.name === 'NiulaiB'));
      assert.ok(dist3(remOnA.pos, sp1.slot.position) < 0.006, `Remote Niulai pos drift: ${remOnA.pos} vs ${sp1.slot.position}`);
      assert.ok(angleDiff(remOnA.yaw, sp1.slot.yaw) < 0.006, 'Remote Niulai yaw drift');
      assert.equal(remOnA.offset, null, 'Seated remote must have zero overlap offset');
      assert.equal(remOnA.spot, null, 'Seated remote must have zero photoSpot');
      approx(remOnA.labelY, 1.30, 0.04, 'Remote Niulai seated label height');

      // Frame both avatars side-by-side clearly above HUD
      await frameSeatedShot(clientA.page, sp0.slot.yaw, 0.42, -0.02, 3.35);
      await shot(clientA.page, '03_frog_niulai_side_by_side.png');

      // Scenario (12a): Free 360° orbit while seated does NOT rotate avatar or clobber visit.place
      const beforeOrbit = await clientA.page.evaluate(() => window.__seatQA.getState());
      await clientA.page.mouse.move(640, 360);
      await clientA.page.mouse.down();
      await clientA.page.mouse.move(820, 340, {steps: 8});
      await clientA.page.mouse.up();
      await pause(120);
      const afterOrbit = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.ok(Math.abs(afterOrbit.flyYaw - beforeOrbit.flyYaw) > 0.3, 'Camera orbit must rotate freely while seated');
      assert.ok(angleDiff(afterOrbit.rootYaw, sp0.slot.yaw) < 0.005, 'Avatar yaw must remain locked to seat during orbit');

      // Scenario (12b): V front-flip camera
      const yawBeforeV = afterOrbit.flyYaw;
      await clientA.page.keyboard.press('v');
      await pause(200);
      const afterV = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.ok(angleDiff(afterV.flyYaw, yawBeforeV) > 0.1 || angleDiff(afterV.flyYaw, sp0.slot.yaw) < 0.05 || angleDiff(afterV.flyYaw, sp0.slot.yaw + Math.PI) < 0.05, 'V front flip must reorient camera');
      assert.equal(afterV.phase, 'seated', 'V front flip must keep player seated');

      // Scenario (12c): 1st-person (C) seated eye height
      await clientA.page.keyboard.press('c');
      await pause(350);
      const fp = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.equal(fp.first, true, 'C must toggle 1st person while seated');
      assert.equal(fp.rootVisible, false, '1st person must hide local avatar');
      approx(fp.camPos[1], sp0.slot.position[1] + fp.sitMetrics.seatedEyeHeight, 0.04, '1st-person frog seated eye height');
      // Look slightly toward Niulai sitting next to us for visual screenshot!
      await clientA.page.evaluate(y => window.__seatQA.frameCamera(y, 0.0), sp0.slot.yaw - 1.9);
      await pause(250);
      await shot(clientA.page, '09_first_person_seated.png');

      // Switch back to 3rd person
      await clientA.page.keyboard.press('c');
      await pause(350);
      const tp = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.equal(tp.first, false);
      assert.equal(tp.rootVisible, true);

      // Scenario (12d): Polaroid (I) capturing self + seated companion without displacing seated players
      await frameSeatedShot(clientA.page, sp0.slot.yaw, 0.45, 0.0, 3.25);
      await clientA.page.keyboard.press('i');
      await clientA.page.waitForSelector('#instant[open]');
      await pause(350);
      assert.equal(await clientA.page.isHidden('#sitPrompt'), true, '#sitPrompt must hide during Polaroid');
      const polState = await clientA.page.evaluate(() => ({
        self: window.__seatQA.getState(),
        rem: window.__seatQA.getRemotes().find(r => r.name === 'NiulaiB')
      }));
      assert.equal(polState.self.phase, 'seated', 'Polaroid must keep self seated');
      assert.ok(dist3(polState.self.rootPos, sp0.slot.position) < 0.005, 'Polaroid must not move seated self');
      assert.ok(dist3(polState.rem.pos, sp1.slot.position) < 0.006, 'Polaroid must not displace seated companion');
      assert.equal(polState.rem.spot, null, 'Seated companion photoSpot must stay null in Polaroid');
      await shot(clientA.page, '10_polaroid_seated.png');

      await clientA.page.keyboard.press('Escape');
      await clientA.page.waitForSelector('#instant', {state: 'hidden'});
      await pause(150);
      assert.equal(await clientA.page.isVisible('#sitPrompt'), true, '#sitPrompt must reappear after closing Polaroid');
      console.log('PASS [3] & [12] Frog + Niulai side-by-side, orbit, V flip, 1P (C), Polaroid (I)');
    }

    // =========================================================================
    // Scenario (7) & (8): Full bench shows 座位已满 -> seated player disconnects -> slot reusable
    // =========================================================================
    const clientC = await openClient(browser, baseUrl, {
      name: 'FrogC', character: 'frog', color: 2, kit: 0, qaBundle, errors
    });
    openContexts.push(clientC.ctx);
    {
      // Client A is on slot 0, Client B is on slot 1 of roadside_bench_01
      await warpNearSlot(clientC.page, 'roadside_bench_01', 1);
      await clientC.page.waitForFunction(() => {
        const b = document.getElementById('sitPrompt');
        return b && !b.hidden && b.disabled && b.textContent.includes('座位已满');
      }, null, {timeout: 8000});

      // Pressing G while full must block sit and show toast
      await clientC.page.keyboard.press('g');
      await pause(250);
      const cState = await clientC.page.evaluate(() => window.__seatQA.getState());
      assert.equal(cState.phase, 'standing', 'Full bench must block sitting');
      const toastTxt = await clientC.page.textContent('#sitToast');
      assert.ok(toastTxt.includes('座位已满'), `Expected full toast, got: ${toastTxt}`);
      console.log('PASS [7] Full bench shows 座位已满 and blocks sit');

      // Scenario (8): Disconnect Client B -> slot 1 released & reusable by Client C
      await clientB.ctx.close();
      openContexts.splice(openContexts.indexOf(clientB.ctx), 1);

      await clientC.page.waitForFunction(() => {
        const b = document.getElementById('sitPrompt');
        return b && !b.hidden && !b.disabled && b.textContent.includes('坐下');
      }, null, {timeout: 8000});
      await clientC.page.keyboard.press('g');
      await waitSeated(clientC.page, 'roadside_bench_01', 1);
      console.log('PASS [8] Seated player disconnect releases slot & reusable');
    }

    // =========================================================================
    // Scenario (9), (15), & (10): Late joiner + Long-idle (>6s) + >85m AOI leave & re-enter
    // =========================================================================
    {
      // Client A has been seated on roadside_bench_01:0; let's trigger brief laugh and stay stationary >6.2s
      await clientA.page.keyboard.down('e');
      await pause(250);
      await clientA.page.keyboard.up('e');
      const idleStart = Date.now();

      // Stand Client C so only A is seated on slot 0, then open Late Joiner D
      await clientC.page.keyboard.press('g');
      await waitStanding(clientC.page);

      const clientD = await openClient(browser, baseUrl, {
        name: 'LateD', character: 'niulai', color: 1, kit: 8, qaBundle, errors
      });
      openContexts.push(clientD.ctx);
      await warpNearSlot(clientD.page, 'roadside_bench_01', 1);
      await waitRemoteSeated(clientD.page, 'FrogA', 'roadside_bench_01', 0);
      const remD = await clientD.page.evaluate(() => window.__seatQA.getRemotes().find(r => r.name === 'FrogA'));
      const slot0Pos = SEAT_MAP.get('roadside_bench_01').slots[0].position;
      assert.ok(dist3(remD.pos, slot0Pos) < 0.006, 'Late joiner sees seated player at exact slot');
      assert.equal(remD.sitState, 'seated', 'Late joiner must snap seated pose instantly');
      console.log('PASS [9] Late joiner sees already-seated player at exact slot in seated pose');

      // Wait until >6.2s stationary idle on Client A (Scenario 15)
      const remain = Math.max(0, 6300 - (Date.now() - idleStart));
      if (remain > 0) await pause(remain);
      const aIdle = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.equal(aIdle.phase, 'seated', 'Long-idle seated player (>6s) must stay seated locally');
      const remDAfterIdle = await clientD.page.evaluate(() => window.__seatQA.getRemotes().find(r => r.name === 'FrogA'));
      assert.equal(remDAfterIdle.sitting, true, 'Long-idle seated player (>6s) must stay seated on remote');
      console.log('PASS [15] Long-idle seated player (>6s stationary) stays seated');

      // Scenario (10): Client D leaves >85m AOI (roadside_bench_02 is ~179m away) and re-enters
      await warpNearSlot(clientD.page, 'roadside_bench_02', 0);
      await clientD.page.waitForFunction(() => {
        const st = window.__seatQA.getState();
        return !st.occupancy.some(([k]) => k === 'roadside_bench_01:0');
      }, null, {timeout: 8000});
      const remFar = await clientD.page.evaluate(() => window.__seatQA.getRemotes().find(r => r.name === 'FrogA'));
      assert.equal(remFar.sitting, false, 'Remote seated state must clean up on >85m AOI exit');

      // Re-enter AOI (Client A is STILL completely stationary/idle!)
      await warpNearSlot(clientD.page, 'roadside_bench_01', 1);
      await waitRemoteSeated(clientD.page, 'FrogA', 'roadside_bench_01', 0);
      const remBack = await clientD.page.evaluate(() => window.__seatQA.getRemotes().find(r => r.name === 'FrogA'));
      assert.ok(dist3(remBack.pos, slot0Pos) < 0.006, 'AOI re-entry restores exact slot pos for idle seated player');
      console.log('PASS [10] >85m AOI exit cleans up & re-entry restores long-idle seated player');

      // Clean up Client A standing for next tests
      await clientA.page.keyboard.press('g');
      await waitStanding(clientA.page);
      // Keep clientD as our 3rd client (alongside A and C)!
      var clientDRef = clientD;
    }

    // =========================================================================
    // Scenario (4) & (6): 3 players on houde_terrace_ring_01 -> middle stands -> outer 2 stay fixed
    //                     + V1.44 curved limestone pergola bench (houde_pergola_bench_01) check
    // =========================================================================
    {
      const bench = SEAT_MAP.get('houde_terrace_ring_01');
      await warpNearSlot(clientA.page, 'houde_terrace_ring_01', 0);
      await warpNearSlot(clientC.page, 'houde_terrace_ring_01', 1);
      await warpNearSlot(clientDRef.page, 'houde_terrace_ring_01', 2);

      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'houde_terrace_ring_01', 0);
      await clientC.page.keyboard.press('g');
      await waitSeated(clientC.page, 'houde_terrace_ring_01', 1);
      await clientDRef.page.keyboard.press('g');
      await waitSeated(clientDRef.page, 'houde_terrace_ring_01', 2);

      await waitRemoteSeated(clientA.page, 'FrogC', 'houde_terrace_ring_01', 1);
      await waitRemoteSeated(clientA.page, 'LateD', 'houde_terrace_ring_01', 2);

      // Visual shot 04: 3 players on houde_terrace_ring_01
      await frameSeatedShot(clientC.page, bench.slots[1].yaw, 0.48, -0.02, 4.10);
      await shot(clientC.page, '04_three_players_houde_terrace.png');
      console.log('PASS [4] 3 players consecutively sitting on houde_terrace_ring_01');

      // Scenario (6): Middle player (Client C, slot 1) stands up -> A (slot 0) & D (slot 2) stay fixed
      const aBefore = await clientA.page.evaluate(() => window.__seatQA.getState());
      const dBefore = await clientDRef.page.evaluate(() => window.__seatQA.getState());
      await clientC.page.keyboard.press('g');
      await waitStanding(clientC.page);
      await pause(300);
      const aAfter = await clientA.page.evaluate(() => window.__seatQA.getState());
      const dAfter = await clientDRef.page.evaluate(() => window.__seatQA.getState());
      assert.equal(aAfter.activeSlot.slotId, 0, 'Left player must remain on slot 0');
      assert.equal(dAfter.activeSlot.slotId, 2, 'Right player must remain on slot 2');
      assert.ok(dist3(aAfter.rootPos, aBefore.rootPos) < 0.002, 'Left player coords must not shift');
      assert.ok(dist3(dAfter.rootPos, dBefore.rootPos) < 0.002, 'Right player coords must not shift');
      // Middle slot 1 is reusable
      await warpNearSlot(clientC.page, 'houde_terrace_ring_01', 1);
      await clientC.page.keyboard.press('g');
      await waitSeated(clientC.page, 'houde_terrace_ring_01', 1);
      console.log('PASS [6] Middle player stands -> outer players stay fixed & middle slot reusable');

      for (const c of [clientA, clientC, clientDRef]) {
        await c.page.keyboard.press('g');
        await waitStanding(c.page);
      }

      // V1.44 new curved limestone pergola bench (houde_pergola_bench_01): Frog + Niulai side-by-side
      const curved = SEAT_MAP.get('houde_pergola_bench_01');
      assert.equal(curved.type, 'curved', 'houde_pergola_bench_01 must be curved in V1.44');
      assert.equal(curved.slots.length, 2, 'houde_pergola_bench_01 must have 2 radial slots');
      await warpNearSlot(clientA.page, 'houde_pergola_bench_01', 0);
      await warpNearSlot(clientDRef.page, 'houde_pergola_bench_01', 1);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'houde_pergola_bench_01', 0);
      await clientDRef.page.keyboard.press('g');
      await waitSeated(clientDRef.page, 'houde_pergola_bench_01', 1);
      await waitRemoteSeated(clientA.page, 'LateD', 'houde_pergola_bench_01', 1);

      const stCurvedA = await clientA.page.evaluate(() => window.__seatQA.getState());
      const stCurvedD = await clientDRef.page.evaluate(() => window.__seatQA.getState());
      assert.ok(dist3(stCurvedA.rootPos, curved.slots[0].position) < 0.005, 'Curved bench slot 0 exact snap');
      assert.ok(angleDiff(stCurvedA.rootYaw, curved.slots[0].yaw) < 0.005, 'Curved bench slot 0 exact radial yaw');
      assert.ok(dist3(stCurvedD.rootPos, curved.slots[1].position) < 0.005, 'Curved bench slot 1 exact snap');
      assert.ok(angleDiff(stCurvedD.rootYaw, curved.slots[1].yaw) < 0.005, 'Curved bench slot 1 exact radial yaw');

      // Capture front 3/4 + near-side visual shots on new V1.44 curved stone pergola bench
      await frameSeatedShot(clientA.page, curved.slots[0].yaw, -0.45, -0.04, 3.35);
      await shot(clientA.page, '04b_v144_curved_pergola_bench.png');
      await frameSeatedShot(clientA.page, curved.slots[0].yaw, 1.32, 0.05, 2.75);
      await shot(clientA.page, '04c_v144_curved_pergola_side.png');

      await clientA.page.keyboard.press('g');
      await clientDRef.page.keyboard.press('g');
      await waitStanding(clientA.page);
      await waitStanding(clientDRef.page);
      const curvedStandA = await clientA.page.evaluate(() => window.__seatQA.getState());
      approx(curvedStandA.motorPos[1], curved.floorHeight, 0.25, 'Curved pergola bench stand-up on walkway');
      console.log('PASS [4b] V1.44 curved stone pergola bench (houde_pergola_bench_01) Frog + Niulai radial sit/stand');
    }

    // =========================================================================
    // Scenario (5): 2 clients concurrently requesting the SAME slot
    // =========================================================================
    {
      // Multi-slot bench: both A and C stand at slot 0 of roadside_bench_01 and press G simultaneously
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await warpNearSlot(clientC.page, 'roadside_bench_01', 0);
      await pause(200);
      await Promise.all([
        clientA.page.keyboard.press('g'),
        clientC.page.keyboard.press('g')
      ]);
      await clientA.page.waitForFunction(() => window.__seatQA.getState().phase === 'seated', null, {timeout: 8000});
      await clientC.page.waitForFunction(() => window.__seatQA.getState().phase === 'seated', null, {timeout: 8000});
      const stA = await clientA.page.evaluate(() => window.__seatQA.getState());
      const stC = await clientC.page.evaluate(() => window.__seatQA.getState());
      assert.equal(stA.activeSlot.seatId, 'roadside_bench_01');
      assert.equal(stC.activeSlot.seatId, 'roadside_bench_01');
      assert.notEqual(stA.activeSlot.slotId, stC.activeSlot.slotId, 'Concurrent race must assign distinct slots');
      assert.deepEqual([stA.activeSlot.slotId, stC.activeSlot.slotId].sort(), [0, 1], 'Loser must auto-retry into slot 1');

      await clientA.page.keyboard.press('g');
      await clientC.page.keyboard.press('g');
      await waitStanding(clientA.page);
      await waitStanding(clientC.page);

      // Single-slot seat race (gengdu_stool_01): one wins slot 0, other gets clear failure & stays standing
      await warpNearSlot(clientA.page, 'gengdu_stool_01', 0);
      await warpNearSlot(clientC.page, 'gengdu_stool_01', 0);
      await pause(200);
      await Promise.all([
        clientA.page.keyboard.press('g'),
        clientC.page.keyboard.press('g')
      ]);
      await pause(700);
      const rA = await clientA.page.evaluate(() => window.__seatQA.getState());
      const rC = await clientC.page.evaluate(() => window.__seatQA.getState());
      const seatedCount = [rA, rC].filter(r => r.phase === 'seated').length;
      const standCount = [rA, rC].filter(r => r.phase === 'standing').length;
      assert.equal(seatedCount, 1, 'Single-slot race must have exactly 1 winner');
      assert.equal(standCount, 1, 'Single-slot race loser must stay standing');
      const winner = rA.phase === 'seated' ? clientA : clientC;
      const loser = rA.phase === 'seated' ? clientC : clientA;
      const loserToast = await loser.page.textContent('#sitToast');
      assert.ok(loserToast.includes('座位已满'), `Single-slot race loser toast expected 座位已满, got: ${loserToast}`);
      await winner.page.keyboard.press('g');
      await waitStanding(winner.page);
      console.log('PASS [5] Concurrent same-slot race (2-slot auto-retry + 1-slot clean failure)');
    }

    // =========================================================================
    // Scenario (11): Outfit edit (stay seated!), character switch (stand!), mount F (stand!), teleport (stand!), reset (stand!)
    // =========================================================================
    {
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await warpNearSlot(clientC.page, 'roadside_bench_01', 1);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await waitRemoteSeated(clientC.page, 'FrogA', 'roadside_bench_01', 0);

      // 11a. Outfit/dye edit -> STAYS seated!
      await clientA.page.click('#lookBtn');
      await clientA.page.locator('#dyes button').nth(2).click();
      await clientA.page.locator('#kits button[value="9"]').click();
      await pause(400);
      const afterOutfit = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.equal(afterOutfit.phase, 'seated', 'Dye/uniform edit must keep player seated');
      assert.equal(afterOutfit.activeSlot.key, 'roadside_bench_01:0');
      const remSeeOutfit = await clientC.page.evaluate(() => window.__seatQA.getRemotes().find(r => r.name === 'FrogA'));
      assert.equal(remSeeOutfit.sitting, true, 'Remote must still see player seated after outfit edit');

      // 11b. Character switch -> STANDS UP!
      await clientA.page.locator('#characterChoices button[data-character="niulai"]').click();
      await waitStanding(clientA.page);
      await clientC.page.waitForFunction(() => !window.__seatQA.getState().occupancy.some(([k]) => k === 'roadside_bench_01:0'), null, {timeout: 6000});
      await clientA.page.click('#closeLive');

      // 11c. Mount / ride F -> STANDS UP!
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('f');
      await clientA.page.waitForSelector('body.riding', {state: 'attached'});
      const ridingSt = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.equal(ridingSt.phase, 'standing', 'Mount F must stand up from seat');
      assert.equal(ridingSt.m.riding, true);
      await clientC.page.waitForFunction(() => !window.__seatQA.getState().occupancy.some(([k]) => k === 'roadside_bench_01:0'), null, {timeout: 6000});
      await clientA.page.keyboard.press('f');
      await clientA.page.waitForFunction(() => !document.body.classList.contains('riding'));

      // 11d. Teleport (#warp) -> STANDS UP!
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.selectOption('#warp', 'plaza');
      lastWarpByPage.set(clientA.page, Date.now());
      await waitStanding(clientA.page);
      await clientC.page.waitForFunction(() => !window.__seatQA.getState().occupancy.some(([k]) => k === 'roadside_bench_01:0'), null, {timeout: 6000});

      // 11e. Reset (R / #restart) -> STANDS UP!
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('r');
      lastWarpByPage.set(clientA.page, Date.now());
      await waitStanding(clientA.page);
      await clientC.page.waitForFunction(() => !window.__seatQA.getState().occupancy.some(([k]) => k === 'roadside_bench_01:0'), null, {timeout: 6000});

      // Switch Client A back to frog for remaining shots
      await clientA.page.click('#lookBtn');
      await clientA.page.locator('#characterChoices button[data-character="frog"]').click();
      await clientA.page.locator('#dyes button').nth(0).click();
      await clientA.page.locator('#kits button[value="8"]').click();
      await clientA.page.click('#closeLive');
      console.log('PASS [11] Outfit stays seated; char-switch, mount F, teleport, reset all stand up cleanly');
    }

    // =========================================================================
    // Scenario (14): Single-player <-> online mode switching
    // =========================================================================
    {
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);

      // Switch Online -> Single-player while seated -> must stand up & release slot
      await clientA.page.click('#lookBtn');
      await clientA.page.click('#mode');
      await waitStanding(clientA.page);
      await clientA.page.waitForFunction(() => !window.__seatQA.getState().onlineMode && !window.__seatQA.getState().connected);
      await clientC.page.waitForFunction(() => !window.__seatQA.getState().occupancy.some(([k]) => k === 'roadside_bench_01:0'), null, {timeout: 6000});
      await clientA.page.click('#closeLive');

      // Sit & stand purely offline (no WS!)
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      const offSt = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.equal(offSt.connected, false, 'Offline sit must work without WS');
      assert.equal(offSt.m.sitting, true);

      // Switch Single-player -> Online while seated locally -> must stand up & reconnect with zero stale state
      await clientA.page.click('#lookBtn');
      await clientA.page.click('#mode');
      await waitStanding(clientA.page);
      await clientA.page.waitForFunction(() => window.__seatQA.getState().connected && window.__seatQA.getState().seatsSupported, null, {timeout: 15000});
      await clientA.page.click('#closeLive');
      // Verify can sit online again
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.keyboard.press('g');
      await waitStanding(clientA.page);
      console.log('PASS [14] Single-player <-> online mode switching with zero stale state');
    }

    // =========================================================================
    // Visual Spot-Checks on Special Benches from #20 (gengdu, dorm ring, houde terrace, canteen2 balcony)
    // =========================================================================
    {
      // 1) gengdu_stool_01 (stone stool near stone table)
      const spG = await warpNearSlot(clientA.page, 'gengdu_stool_01', 0);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'gengdu_stool_01', 0);
      // Camera positioned north (-Z) and slightly toward table (+X) -> side-3/4 view of stool + legs + table
      await frameSeatedShot(clientA.page, spG.slot.yaw, 1.25, -0.05, 3.35);
      await shot(clientA.page, '05_special_gengdu_stool.png');
      await clientA.page.keyboard.press('g');
      await waitStanding(clientA.page);
      const gStand = await clientA.page.evaluate(() => window.__seatQA.getState());
      assert.ok(gStand.motorPos[1] > 0.45, 'gengdu_stool_01 stand-up must stay on terrace above pond water');

      // 2) dorm_zhicheng_ring_01 (tree-pit ring, Frog + Niulai side-by-side radially)
      const spR0 = await warpNearSlot(clientA.page, 'dorm_zhicheng_ring_01', 0);
      await warpNearSlot(clientDRef.page, 'dorm_zhicheng_ring_01', 1);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'dorm_zhicheng_ring_01', 0);
      await clientDRef.page.keyboard.press('g');
      await waitSeated(clientDRef.page, 'dorm_zhicheng_ring_01', 1);
      await waitRemoteSeated(clientA.page, 'LateD', 'dorm_zhicheng_ring_01', 1);
      await frameSeatedShot(clientA.page, spR0.slot.yaw, 0.55, -0.02, 3.40);
      await shot(clientA.page, '06_special_dorm_zhicheng_ring.png');
      await clientA.page.keyboard.press('g');
      await clientDRef.page.keyboard.press('g');
      await waitStanding(clientA.page);
      await waitStanding(clientDRef.page);

      // 3) houde_terrace_ring_01 (5F terrace ring WITH backrest)
      const spT = await warpNearSlot(clientA.page, 'houde_terrace_ring_01', 0);
      await warpNearSlot(clientDRef.page, 'houde_terrace_ring_01', 1);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'houde_terrace_ring_01', 0);
      await clientDRef.page.keyboard.press('g');
      await waitSeated(clientDRef.page, 'houde_terrace_ring_01', 1);
      await waitRemoteSeated(clientA.page, 'LateD', 'houde_terrace_ring_01', 1);
      // Side 3/4 view to inspect backrest vs frog/niulai back!
      await frameSeatedShot(clientA.page, spT.slot.yaw, 1.15, -0.05, 3.45);
      await shot(clientA.page, '07_special_houde_terrace_ring.png');
      await clientA.page.keyboard.press('g');
      await clientDRef.page.keyboard.press('g');
      await waitStanding(clientA.page);
      await waitStanding(clientDRef.page);
      const tStand = await clientA.page.evaluate(() => window.__seatQA.getState());
      approx(tStand.motorPos[1], spT.seat.floorHeight, 0.3, '5F terrace stand-up stays on 5F slab');

      // 4) canteen2_balcony_bench_01 (2F balcony bench near table — inspect legs/toes vs table!)
      const spC = await warpNearSlot(clientA.page, 'canteen2_balcony_bench_01', 0);
      await warpNearSlot(clientDRef.page, 'canteen2_balcony_bench_01', 1);
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'canteen2_balcony_bench_01', 0);
      await clientDRef.page.keyboard.press('g');
      await waitSeated(clientDRef.page, 'canteen2_balcony_bench_01', 1);
      await waitRemoteSeated(clientA.page, 'LateD', 'canteen2_balcony_bench_01', 1);
      // Side profile view along the bench-table gap to inspect knees/toes vs table!
      await frameSeatedShot(clientA.page, spC.slot.yaw, -1.28, -0.05, 3.45);
      await shot(clientA.page, '08_special_canteen2_balcony.png');
      await clientA.page.keyboard.press('g');
      await clientDRef.page.keyboard.press('g');
      await waitStanding(clientA.page);
      await waitStanding(clientDRef.page);
      const cStand = await clientA.page.evaluate(() => window.__seatQA.getState());
      approx(cStand.motorPos[1], spC.seat.floorHeight, 0.3, '2F balcony stand-up stays on balcony floor');
      console.log('PASS [visual-spots] gengdu_stool_01, dorm_zhicheng_ring_01, houde_terrace_ring_01, canteen2_balcony_bench_01');
    }

    // =========================================================================
    // Scenario (17): Regressions — chat 'g' guard, football KeyQ block while seated & works standing
    // =========================================================================
    {
      // 17a. Chat focus guard: typing 'g' in chat does NOT sit
      await warpNearSlot(clientA.page, 'roadside_bench_01', 0);
      await clientA.page.waitForSelector('#sitPrompt:not([hidden])');
      await clientA.page.click('#chatBtn');
      await clientA.page.locator('#words').click();
      await clientA.page.keyboard.type('g');
      await pause(200);
      assert.equal(await clientA.page.inputValue('#words'), 'g');
      assert.equal((await clientA.page.evaluate(() => window.__seatQA.getState())).phase, 'standing', 'Typing g in chat must not sit');
      await clientA.page.fill('#words', '');
      await clientA.page.click('#closeLive');

      // 17b. Football KeyQ guard: sit on roadside_bench_05 (66m from pitch center -> football active!)
      await warpNearSlot(clientA.page, 'roadside_bench_05', 0);
      await clientA.page.waitForFunction(() => window.__seatQA.getState().onPitch, null, {timeout: 8000});
      await clientA.page.keyboard.press('g');
      await waitSeated(clientA.page, 'roadside_bench_05', 0);
      await clientA.page.keyboard.down('q');
      await pause(300);
      const fbSeated = await clientA.page.evaluate(() => ({
        kickPose: window.__seatQA.getState().kickPose,
        ready: document.getElementById('shoot')?.classList.contains('ready') ?? false
      }));
      await clientA.page.keyboard.up('q');
      assert.equal(fbSeated.kickPose, false, 'Football Q kick must be blocked while seated');
      assert.equal(fbSeated.ready, false, 'Football #shoot must not show ready while seated');
      await clientA.page.keyboard.press('g');
      await waitStanding(clientA.page);

      // Stand on pitch next to center ball ([46, 0.25, 200]) and confirm Q kick works while standing
      await pause(1150);
      await clientA.page.evaluate(() => window.__seatQA.warpTo(46, 0.3, 200.6, 46, 0.4, 195));
      lastWarpByPage.set(clientA.page, Date.now());
      await pause(350);
      await clientA.page.waitForFunction(() => document.getElementById('shoot')?.classList.contains('ready'), null, {timeout: 8000});
      await clientA.page.keyboard.down('q');
      await pause(250);
      const kickCharging = await clientA.page.evaluate(() => window.__seatQA.getState().kickPose);
      await clientA.page.keyboard.up('q');
      assert.equal(kickCharging, true, 'Football Q kick must still work normally while standing');
      console.log('PASS [17] Regressions: chat g guard, football KeyQ block seated & works standing');
    }

    // =========================================================================
    // Scenario (13): Mobile viewport (touchMode) — #touchSit visibility, zero overlap,
    //                坐下/起身, joystick stand-up, #touchJump stand-up + jump
    // =========================================================================
    {
      const phone = await openClient(browser, baseUrl, {
        name: 'MobileM', character: 'frog', color: 1, kit: 8,
        mobile: true, viewport: {width: 844, height: 390}, qaBundle, errors
      });
      openContexts.push(phone.ctx);

      // Away from benches -> #touchSit hidden
      await phone.page.evaluate(() => window.__seatQA.warpTo(-90, 0.15, 110, -90, 1, 100));
      lastWarpByPage.set(phone.page, Date.now());
      await pause(200);
      assert.equal(await phone.page.isHidden('#touchSit'), true, '#touchSit must be hidden away from benches');

      // Near roadside_bench_01 -> #touchSit visible with 坐下 & ZERO overlap
      await warpNearSlot(phone.page, 'roadside_bench_01', 0);
      await phone.page.waitForSelector('#touchSit:not([hidden])');
      assert.equal((await phone.page.textContent('#touchSit span')).trim(), '坐下');

      async function assertNoTouchOverlap(label) {
        const boxes = {};
        for (const sel of ['#touchStick', '#touchJump', '#touchSit', '#broom', '#laugh', '#shoot']) {
          const loc = phone.page.locator(sel);
          if (await loc.count() && await loc.isVisible()) {
            boxes[sel] = await loc.boundingBox();
          }
        }
        const keys = Object.keys(boxes);
        for (let i = 0; i < keys.length; i++) {
          for (let j = i + 1; j < keys.length; j++) {
            assert.equal(rectsOverlap(boxes[keys[i]], boxes[keys[j]], -1), false,
              `Mobile UI overlap (${label}): ${keys[i]} ${JSON.stringify(boxes[keys[i]])} vs ${keys[j]} ${JSON.stringify(boxes[keys[j]])}`);
          }
        }
        return boxes;
      }

      await assertNoTouchOverlap('landscape-stand');
      await shot(phone.page, '12_mobile_touch_sit_landscape.png');

      // Portrait 390x844 check too
      await phone.page.setViewportSize({width: 390, height: 844});
      await pause(250);
      await assertNoTouchOverlap('portrait-stand');
      await shot(phone.page, '12b_mobile_touch_sit_portrait.png');

      // Back to landscape and tap #touchSit -> sits down, label switches to 起身
      await phone.page.setViewportSize({width: 844, height: 390});
      await pause(200);
      await phone.page.tap('#touchSit');
      await waitSeated(phone.page, 'roadside_bench_01', 0);
      assert.equal((await phone.page.textContent('#touchSit span')).trim(), '起身');
      assert.equal(await phone.page.locator('body.sitting').count(), 1);
      await assertNoTouchOverlap('landscape-seated');
      await shot(phone.page, '12c_mobile_seated.png');

      // Joystick push stands up & moves seamlessly (face outward onto walkway first)
      await phone.page.evaluate(() => window.__seatQA.frameCamera(Math.PI, 0));
      await pause(120);
      const stickBox = await phone.page.locator('#touchStick').boundingBox();
      const cdp = await phone.page.context().newCDPSession(phone.page);
      const cx = stickBox.x + stickBox.width / 2, cy = stickBox.y + stickBox.height / 2;
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{id: 1, x: cx, y: cy}]});
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{id: 1, x: cx, y: cy - stickBox.height * 0.4}]});
      await pause(550);
      await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
      await cdp.detach();
      await waitStanding(phone.page);
      const movedM = await phone.page.evaluate(() => window.__seatQA.getState());
      const slot0 = SEAT_MAP.get('roadside_bench_01').slots[0].position;
      assert.ok(Math.hypot(movedM.motorPos[0] - slot0[0], movedM.motorPos[2] - slot0[2]) > 0.8,
        'Mobile joystick push must stand up and move');

      // Re-sit & tap #touchJump -> stands up & jumps
      await warpNearSlot(phone.page, 'roadside_bench_01', 0);
      await phone.page.tap('#touchSit');
      await waitSeated(phone.page, 'roadside_bench_01', 0);
      await phone.page.tap('#touchJump');
      await phone.page.waitForFunction(() => {
        const s = window.__seatQA.getState();
        return s.phase === 'standing' && s.m.air && s.m.vy > 0;
      }, null, {timeout: 4000});
      await phone.page.waitForFunction(() => !window.__seatQA.getState().m.air, null, {timeout: 4000});

      // Near pitch bench (roadside_bench_05) -> verify #touchSit & #shoot zero overlap!
      await warpNearSlot(phone.page, 'roadside_bench_05', 0);
      await phone.page.waitForFunction(() => window.__seatQA.getState().onPitch, null, {timeout: 8000});
      await phone.page.waitForSelector('#touchSit:not([hidden])');
      await assertNoTouchOverlap('landscape-pitch-bench');

      await phone.ctx.close();
      openContexts.splice(openContexts.indexOf(phone.ctx), 1);
      console.log('PASS [13] Mobile touchMode (#touchSit zero overlap, 坐下/起身, joystick & jump stand-up, pitch layout)');
    }

    // =========================================================================
    // Scenario (16): >15 players occupancy integrity (18 seated bots within 75m of sishui!)
    // =========================================================================
    {
      // Move C and D out of the way
      await clientC.page.evaluate(() => window.__seatQA.warpTo(-150, 0.15, -10, -150, 1, -20));
      await clientDRef.page.evaluate(() => window.__seatQA.warpTo(-150, 0.15, -10, -150, 1, -20));

      const clusterSeats = [
        'sishui_bench_01', 'sishui_bench_02', 'sishui_bench_03',
        'sishui_bench_04', 'sishui_bench_05', 'sishui_bench_06',
        'roadside_bench_03', 'roadside_bench_04', 'roadside_bench_05'
      ];
      const botTargets = [];
      for (const sid of clusterSeats) {
        const s = SEAT_MAP.get(sid);
        for (const sl of s.slots) {
          botTargets.push({seatId: sid, slotId: sl.id, pos: sl.position, yaw: sl.yaw});
        }
      }
      assert.equal(botTargets.length, 18, 'Expected 18 slots in sishui cluster');

      // Spawn 18 lightweight WS bot clients from inside clientA's page (inherits valid Origin header!)
      await warpNearSlot(clientA.page, 'sishui_bench_01', 0);
      const botSeated = await clientA.page.evaluate(async ({wsPort, targets}) => {
        window.__qaBots = [];
        const results = await Promise.all(targets.map((t, idx) => new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/campus/live`);
          window.__qaBots.push(ws);
          let selfId = 0;
          const timer = setTimeout(() => reject(new Error(`Bot ${idx} timeout`)), 10000);
          ws.onopen = () => ws.send(JSON.stringify(['join', `BotSeat_${idx}`, idx % 6]));
          ws.onmessage = ev => {
            if (typeof ev.data !== 'string') return;
            const msg = JSON.parse(ev.data);
            if (msg[0] === 'self') {
              selfId = msg[1];
              const [x, y, z] = t.pos;
              ws.send(JSON.stringify(['pose', Math.round(x * 50), Math.round(y * 50), Math.round(z * 50), 0, 0]));
              ws.send(JSON.stringify(['sit', t.seatId, t.slotId]));
            } else if (msg[0] === 'sat' && msg[1] === selfId) {
              clearTimeout(timer);
              resolve(`${msg[2]}:${msg[3]}`);
            } else if (msg[0] === 'sit_failed') {
              clearTimeout(timer);
              reject(new Error(`Bot ${idx} sit_failed: ${msg[1]}`));
            }
          };
          ws.onerror = () => { clearTimeout(timer); reject(new Error(`Bot ${idx} ws error`)); };
        })));
        return results;
      }, {wsPort, targets: botTargets});
      assert.equal(botSeated.length, 18, 'All 18 bots must confirm seated on server');

      // Client A must hold ALL 18 slots in drawLive.getSeatOccupancy() despite 15-player render cap!
      await clientA.page.waitForFunction(() => window.__seatQA.getState().occupancy.length >= 18, null, {timeout: 8000});
      const occ = await clientA.page.evaluate(() => ({
        occCount: window.__seatQA.getState().occupancy.length,
        renderedCount: window.__seatQA.getRemotes().filter(r => r.visible).length
      }));
      assert.ok(occ.occCount >= 18, `Expected >=18 occupied slots in live.js map, got ${occ.occCount}`);
      assert.ok(occ.renderedCount <= 15, `3D rendered remote cap should stay <=15, got ${occ.renderedCount}`);

      // Approach the farthest bench in the cluster (roadside_bench_04) -> must STILL show 座位已满!
      await warpNearSlot(clientA.page, 'roadside_bench_04', 0);
      await clientA.page.waitForFunction(() => {
        const b = document.getElementById('sitPrompt');
        return b && !b.hidden && b.disabled && b.textContent.includes('座位已满');
      }, null, {timeout: 8000});

      // Disconnect all 18 bots -> occupancy must drop cleanly to 0
      await clientA.page.evaluate(() => {
        for (const ws of window.__qaBots || []) ws.close();
        window.__qaBots = [];
      });
      await clientA.page.waitForFunction(() => window.__seatQA.getState().occupancy.length === 0, null, {timeout: 8000});
      console.log(`PASS [16] >15 players occupancy integrity (tracked=${occ.occCount}, rendered=${occ.renderedCount} <= 15)`);
    }

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
    console.log('ALL 17 OUTDOOR SEATING E2E SCENARIOS PASSED!');
  } finally {
    for (const ctx of openContexts) {
      try { await ctx.close(); } catch {}
    }
    await browser?.close();
    staticSrv.close();
    wsProc.kill();
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
