// End-to-end: node tests/e2e.cjs  (needs Playwright + Chromium)
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const PORT = 8765;

async function transfer(page, { setup, mode = 'auto', expect }) {
  const sf = page.frames()[1], rf = page.frames()[2];
  await sf.click('[data-go="v-send"]');
  await setup(sf);
  await sf.click('#start-send');
  await page.evaluate(() => window.fakeCamera());
  await rf.click('[data-go="v-recv"]');
  await rf.selectOption('#recv-mode', mode);
  const t0 = Date.now();
  await rf.waitForSelector('#v-done:not([hidden])', { timeout: 180000 });
  const secs = (Date.now() - t0) / 1000;
  const stats = await rf.$$eval('#done-stats div', (ds) => ds.map((d) => d.innerText.replace('\n', ': ')));
  await expect(rf);
  console.log(`  ✓ wall ${secs.toFixed(1)}s | ${stats.join(' | ')}`);
  // Fresh pages for the next run (the two iframes share one history).
  await page.reload();
  await page.waitForTimeout(500);
}

(async () => {
  const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 800));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1340, height: 780 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  try {
    await page.goto(`http://127.0.0.1:${PORT}/tests/harness.html`);
    await page.waitForTimeout(500);
    const story = await page.frames()[1].evaluate(() => {
      document.getElementById('sample-story').click(); return document.getElementById('text-input').value;
    });

    console.log('1) sample story, Easy preset (1 code), black & white');
    await transfer(page, {
      setup: async (f) => { await f.click('[data-tab="text"]'); await f.click('#sample-story'); await f.click('[data-codes="1"]'); },
      expect: async (rf) => {
        const got = await rf.$eval('#preview pre', (p) => p.textContent);
        if (got !== story) throw new Error('story mismatch');
      },
    });

    console.log('2) 56 KB PNG image, Fast preset (2 codes at once)');
    await transfer(page, {
      setup: async (f) => {
        await f.click('[data-tab="file"]');
        await f.setInputFiles('#file-input', path.join(ROOT, 'icons/icon-512.png'));
        await f.click('[data-codes="2"]');
      },
      expect: async (rf) => {
        const href = await rf.$eval('#download', (a) => a.href);
        const bytes = await rf.evaluate(async (u) => Array.from(new Uint8Array(await (await fetch(u)).arrayBuffer())), href);
        const want = fs.readFileSync(path.join(ROOT, 'icons/icon-512.png'));
        if (!Buffer.from(bytes).equals(want)) throw new Error('image bytes differ');
        await rf.waitForFunction(() => document.querySelector('#preview img')?.naturalWidth === 512);
      },
    });

    console.log('3) sample story in 8-colour mode, 1 code');
    await transfer(page, {
      setup: async (f) => { await f.click('[data-tab="text"]'); await f.click('#sample-story'); await f.click('[data-codes="1"]'); await f.check('#rgb'); },
      mode: 'auto',
      expect: async (rf) => {
        const got = await rf.$eval('#preview pre', (p) => p.textContent);
        if (got !== story) throw new Error('story mismatch');
      },
    });

    console.log('4) same image, Turbo preset (4 codes at once)');
    await transfer(page, {
      setup: async (f) => {
        await f.setInputFiles('#file-input', path.join(ROOT, 'icons/icon-512.png'));
        await f.click('[data-codes="4"][data-block="300"]');
      },
      mode: 'bw',
      expect: async (rf) => {
        await rf.waitForFunction(() => document.querySelector('#preview img')?.naturalWidth === 512);
      },
    });

    console.log('4b) same image, Fast preset, shaky hand (wobble, tilt, extra blur)');
    await page.evaluate(() => { window.shaky = true; });
    await transfer(page, {
      setup: async (f) => {
        await f.setInputFiles('#file-input', path.join(ROOT, 'icons/icon-512.png'));
        await f.click('[data-codes="2"]');
      },
      expect: async (rf) => {
        await rf.waitForFunction(() => document.querySelector('#preview img')?.naturalWidth === 512);
      },
    });
    await page.evaluate(() => { window.shaky = false; });

    console.log('5) same image, 2 codes in 8-colour mode');
    await transfer(page, {
      setup: async (f) => {
        await f.setInputFiles('#file-input', path.join(ROOT, 'icons/icon-512.png'));
        await f.click('[data-codes="2"]');
        await f.check('#rgb');
      },
      mode: 'rgb',
      expect: async (rf) => {
        await rf.waitForFunction(() => document.querySelector('#preview img')?.naturalWidth === 512);
      },
    });
    await page.screenshot({ path: path.join(ROOT, 'tests', 'e2e-last.png') });

    for (const [n, src] of [[6, 'screen'], [7, 'torch']]) {
      console.log(`${n}) flashlight message, ${src === 'screen' ? 'screen flash' : 'phone torch (simulated, 40 ms lag)'}, 150 ms per bit`);
      await page.reload();
      await page.waitForTimeout(500);
      const sf = page.frames()[1], rf = page.frames()[2];
      const msg = src === 'screen' ? 'Hi from the screen!' : 'Torch says नमस्ते';
      if (src === 'torch') await page.evaluate(() => window.fakeTorch());
      await page.evaluate((m) => window.flashCamera(m), src);
      await rf.click('[data-go="v-frecv"]');
      await sf.click('[data-go="v-fsend"]');
      await sf.click(`[data-src="${src}"]`);
      await sf.fill('#flash-text', msg);
      await sf.click('[data-t="150"]');
      const t0 = Date.now();
      await sf.click('#flash-start');
      await rf.waitForSelector('#fmessages li', { timeout: 120000 });
      const got = await rf.$eval('#fmessages li b', (b) => b.textContent);
      const info = await rf.$eval('#fmessages li small', (b) => b.textContent);
      if (got !== msg) throw new Error(`flash message mismatch: ${got}`);
      console.log(`  ✓ wall ${((Date.now() - t0) / 1000).toFixed(1)}s | "${got}" | ${info}`);
      await page.screenshot({ path: path.join(ROOT, 'tests', `e2e-flash-${src}.png`) });
    }

    if (errors.length) throw new Error('page errors:\n' + errors.join('\n'));
    console.log('all e2e transfers passed');
  } catch (e) {
    await page.screenshot({ path: path.join(ROOT, 'tests', 'e2e-failure.png') });
    console.error('FAILED:', e.message, errors);
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.kill();
  }
})();
