// Production renderer and CSS, in an isolated Electron window with fake IPC.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.tmp/instant-inline');
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let server;
app.whenReady().then(async () => {
  const { createServer } = await import('vite');
  server = await createServer({ configFile: false, root: path.join(root, 'src/renderer'),
    cacheDir: path.join(output, 'vite'), logLevel: 'error',
    resolve: { alias: { '@phosphor-icons/web': path.join(root, 'node_modules/@phosphor-icons/web/src') } },
    server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } },
    plugins: [{ name: 'ipc-fixture', transformIndexHtml(html) {
      return html.replace('</head>', '<script src="/composer-fixture.js"></script></head>');
    }, configureServer(vite) {
      vite.middlewares.use((req, res, next) => {
        if (req.url !== '/composer-fixture.js') return next();
        res.setHeader('Content-Type', 'text/javascript');
        res.end(fs.readFileSync(path.join(__dirname, 'fixtures/composer-ui.js')));
      });
    } }]
  });
  await server.listen();
  const win = new BrowserWindow({ show: false, width: 640, height: 900,
    webPreferences: { sandbox: true, offscreen: true, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  await win.loadURL('http://127.0.0.1:' + server.httpServer.address().port);
  const js = code => win.webContents.executeJavaScript(code);
  const until = async (label, condition) => {
    for (const end = Date.now() + 10_000; Date.now() < end;) {
      if (await js(condition)) return;
      await delay(50);
    }
    assert.fail(label);
  };
  await until('Composer did not load', `!!document.getElementById('composerSettings')&&!!document.querySelector('#sessionList [data-id="composer-preview"]')`);
  await js(`composerFixture.enableInstant(); document.getElementById('newChat').click();`);
  await js(`document.querySelector('#composerSettings > summary').click(); document.getElementById('composerInstant').click();`);
  await until('Instant did not arm in the original composer', `!document.getElementById('instantPanel').hidden&&!document.getElementById('instantPanel').closest('dialog')&&!document.querySelector('#instantChatTarget')&&document.getElementById('chatSend').getAttribute('aria-label')==='Create plan'`);
  await js(`{
    const input = document.getElementById('chatInput');
    input.value = 'Check the layout without editing it.';
    input.dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('chatSend').click();
  }`);
  await until('Original draft and inline schedule or plan were not visible', `window.instantFixtureDraft?.sessionId===null&&window.instantFixtureDraft?.concurrency===2&&document.getElementById('instantNextText').textContent==='Check the layout.'&&document.getElementById('instantPlanDetails').open&&!document.getElementById('instantSetupNote').hidden`);
  await until('The dock did not finish its normal size transition', `(()=>{const dock=document.getElementById('composerDock');return +getComputedStyle(dock).opacity===1&&dock.getAnimations().length===0})()`);
  await js(`document.getElementById('instantStart').scrollIntoView({block:'nearest'});`);
  assert.equal(await js(`getComputedStyle(document.getElementById('timelineEmpty')).visibility`), 'hidden', 'The New Chat welcome does not paint over the plan');
  await until('Approve is not visible above the input', `(()=>{const a=document.getElementById('instantStart').getBoundingClientRect(),dock=document.getElementById('composerDock').getBoundingClientRect();return a.height>0&&a.top>=dock.top&&a.bottom<=dock.bottom+1})()`);
  const layout = await js(`(()=>{const a=document.getElementById('instantPanel').getBoundingClientRect(),b=document.getElementById('chatInput').getBoundingClientRect();const p=document.getElementById('instantPanel'),d=document.getElementById('composerDock');return {plan:a.toJSON(),draft:b.toJSON(),width:innerWidth,panelHidden:p.hidden,dockHidden:d.hidden,opacity:getComputedStyle(d).opacity,dock:d.getBoundingClientRect().toJSON(),motion:d.getAnimations().map(a=>a.playState),status:document.getElementById('instantStatus').textContent}})()`);
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'review-640.png'), (await win.webContents.capturePage()).toPNG());
  assert.ok(layout.dock.bottom <= layout.draft.top + 1 && layout.plan.left >= 0 && layout.plan.right <= layout.width + 1 && layout.draft.height > 0,
    'Inline plan and original draft fit together at 640 pixels: ' + JSON.stringify(layout));
  assert.deepEqual(errors.filter(message => !message.startsWith('ResizeObserver loop')), []);
  console.log('Verified the actual composer, current New Chat, inline plan and schedule, and narrow layout.');
  win.destroy(); await server.close(); app.quit();
}).catch(async error => { console.error(error); await server?.close(); app.exit(1); });
