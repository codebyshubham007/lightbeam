/* App shell: screens, file picking, estimates and offline install. */
(function () {
  'use strict';

  const { Sender, qrInfo, fmtBytes, fmtRate, fmtTime, escapeHtml } = window.LBSender;
  const $ = (id) => document.getElementById(id);

  // ------------------------------------------------------------ navigation
  let current = 'v-home';
  function show(id, push = true) {
    leave(current);
    document.querySelectorAll('.view').forEach((v) => (v.hidden = v.id !== id));
    current = id;
    $('back').hidden = id === 'v-home';
    document.body.classList.toggle('beaming', id === 'v-beam');
    if (push && id !== 'v-home') history.pushState({ id }, '');
    enter(id);
    window.scrollTo(0, 0);
  }
  function leave(id) {
    if (id === 'v-beam') {
      sender.stop();
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
    if (id === 'v-recv') receiver.stop();
    if (id === 'v-done' && lastUrl) { URL.revokeObjectURL(lastUrl); lastUrl = null; }
    window.LBFlashUI.leave(id);
  }
  function enter(id) {
    if (id === 'v-recv') receiver.start().catch(() => {});
    window.LBFlashUI.enter(id);
  }
  const parentOf = {
    'v-send': 'v-home', 'v-beam': 'v-send', 'v-recv': 'v-home', 'v-done': 'v-home',
    'v-fsend': 'v-home', 'v-fbeam': 'v-fsend', 'v-frecv': 'v-home',
  };
  window.LBApp = { show };
  window.addEventListener('popstate', () => show(parentOf[current] || 'v-home', false));
  $('back').addEventListener('click', () => history.back());
  document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => show(b.dataset.go)));

  // ------------------------------------------------------------ send setup
  let tab = 'file';
  let picked = null; // { name, mime, data }
  let blockSize = 550;

  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
    tab = t.dataset.tab;
    document.querySelectorAll('.tab').forEach((x) => {
      x.classList.toggle('active', x === t);
      x.setAttribute('aria-selected', x === t);
    });
    document.querySelectorAll('.tabpane').forEach((p) => (p.hidden = p.dataset.pane !== tab));
    updateEstimate();
  }));

  // A phone photo has far more detail than a phone screen can show. Sending
  // a 1600-pixel JPEG of about 250 KB instead of a 1–5 MB original looks the
  // same on the receiving phone and takes seconds instead of minutes.
  const SHRINK_TARGET = 250 * 1024;
  async function shrinkImage(file) {
    if (!/^image\/(jpeg|png|webp|heic|heif|bmp)$/.test(file.type) || file.size <= SHRINK_TARGET) return null;
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (_) { return null; }
    const c = document.createElement('canvas');
    let best = null;
    for (const [side, q] of [[1600, 0.8], [1600, 0.7], [1280, 0.7], [1024, 0.65], [800, 0.6]]) {
      const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
      c.width = Math.round(bmp.width * k);
      c.height = Math.round(bmp.height * k);
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; // transparent PNG areas become white, not black
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', q));
      if (!blob) break;
      best = { blob, w: c.width, h: c.height };
      if (blob.size <= SHRINK_TARGET) break;
    }
    bmp.close && bmp.close();
    if (!best || best.blob.size >= file.size) return null;
    const base = file.name.replace(/\.[^.]+$/, '') || 'photo';
    return { name: base + '.jpg', mime: 'image/jpeg', data: new Uint8Array(await best.blob.arrayBuffer()), w: best.w, h: best.h };
  }

  async function pickFile(file) {
    if (!file) return;
    const data = new Uint8Array(await file.arrayBuffer());
    picked = { name: file.name, mime: file.type || 'application/octet-stream', data };
    picked.small = await shrinkImage(file);
    $('shrink-row').hidden = !picked.small;
    if (picked.small) $('shrink-info').textContent = `(${fmtBytes(data.length)} → ${fmtBytes(picked.small.data.length)}, ${picked.small.w}×${picked.small.h})`;
    const url = URL.createObjectURL(file);
    let thumb = '';
    if (picked.mime.startsWith('image/')) thumb = `<img src="${url}" alt="">`;
    else if (picked.mime.startsWith('video/')) thumb = `<video src="${url}" muted playsinline></video>`;
    $('file-label').innerHTML = `${thumb}<b>${escapeHtml(file.name)}</b><br><small>${fmtBytes(file.size)} · tap to change</small>`;
    updateEstimate();
  }
  $('file-input').addEventListener('change', (e) => pickFile(e.target.files[0]));
  const drop = $('drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    pickFile(e.dataTransfer.files[0]);
  });

  $('text-input').addEventListener('input', updateEstimate);
  $('sample-story').addEventListener('click', () => { $('text-input').value = SAMPLE_STORY; updateEstimate(); });

  document.querySelectorAll('.preset').forEach((p) => p.addEventListener('click', () => {
    document.querySelectorAll('.preset').forEach((x) => x.classList.toggle('active', x === p));
    blockSize = +p.dataset.block;
    $('codes').value = p.dataset.codes;
    $('fps').value = p.dataset.fps;
    $('fps-out').textContent = p.dataset.fps;
    updateEstimate();
  }));
  $('fps').addEventListener('input', () => { $('fps-out').textContent = $('fps').value; updateEstimate(); });
  $('rgb').addEventListener('change', updateEstimate);
  $('codes').addEventListener('change', updateEstimate);
  $('shrink').addEventListener('change', updateEstimate);

  function currentInput() {
    if (tab === 'text') {
      const text = $('text-input').value;
      if (!text.trim()) return null;
      return { name: 'story.txt', mime: 'text/plain;charset=utf-8', data: new TextEncoder().encode(text) };
    }
    if (picked && picked.small && $('shrink').checked) return picked.small;
    return picked;
  }

  let estimateToken = 0;
  async function updateEstimate() {
    const input = currentInput();
    $('start-send').disabled = !input;
    if (!input) { $('estimate').textContent = 'Choose something to send.'; return; }
    const token = ++estimateToken;
    const packed = await LB.packFile(input);
    if (token !== estimateToken) return;
    const fps = +$('fps').value;
    const layers = $('rgb').checked ? 3 : 1;
    const codes = +$('codes').value;
    const info = qrInfo(blockSize);
    const K = Math.ceil(packed.payload.length / blockSize);
    const rate = fps * layers * codes * blockSize;
    const secs = (K * 1.05) / (fps * layers * codes);
    let html = `<b>${fmtBytes(input.data.length)}</b>` +
      (packed.compressed ? ` (zipped to ${fmtBytes(packed.payload.length)})` : '') +
      ` → ${K} blocks · ${codes} × QR version ${info.version} (${info.modules}×${info.modules})` +
      `<br>Speed <b>${fmtRate(rate)}</b> · about <b>${fmtTime(secs)}</b> to receive`;
    if (secs > 600) html += `<br><span class="warn">That's a long time to hold a phone still. Try a smaller file, Turbo or Max, or 8-colour mode.</span>`;
    $('estimate').innerHTML = html;
  }

  // ------------------------------------------------------------ beaming
  const sender = new Sender($('qr'), $('send-stats'));

  $('start-send').addEventListener('click', async () => {
    const input = currentInput();
    if (!input) return;
    const packed = await LB.packFile(input);
    const fps = +$('fps').value;
    $('fps2').value = fps;
    $('fps2-out').textContent = fps;
    $('pause').textContent = 'Pause';
    show('v-beam');
    sender.start({ payload: packed.payload, blockSize, fps, rgb: $('rgb').checked, codes: +$('codes').value, label: input.name });
  });
  $('fps2').addEventListener('input', () => {
    $('fps2-out').textContent = $('fps2').value;
    sender.setFps(+$('fps2').value);
  });
  $('pause').addEventListener('click', () => { $('pause').textContent = sender.togglePause() ? 'Resume' : 'Pause'; });
  $('stop-send').addEventListener('click', () => history.back());
  $('fullscreen').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
  });
  document.addEventListener('fullscreenchange', () => sender._layout && sender._layout(true));

  // ------------------------------------------------------------ receiving
  let lastUrl = null;
  const receiver = new window.LBReceiver.Receiver({
    video: $('video'), msg: $('cam-msg'), aim: document.querySelector('.aim'),
    grid: $('grid'), bar: $('bar'), stats: $('recv-stats'), mode: $('recv-mode'), switchCam: $('switch-cam'),
  }, onReceived);

  $('reset-recv').addEventListener('click', () => receiver.reset());
  $('video').addEventListener('click', (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    receiver.focusAt((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  });
  $('switch-cam').addEventListener('click', () => receiver.switchCamera().catch(() => {}));
  $('again').addEventListener('click', () => { history.replaceState({ id: 'v-recv' }, ''); show('v-recv', false); });

  async function onReceived({ file, secs, payloadSize, frames, blocks }) {
    const mime = file.mime || 'application/octet-stream';
    const blob = new Blob([file.data], { type: mime });
    lastUrl = URL.createObjectURL(blob);
    const overhead = Math.max(0, frames / blocks - 1);
    $('done-stats').innerHTML = [
      ['File', escapeHtml(file.name)],
      ['Size', fmtBytes(file.data.length) + (file.compressed ? ` (sent ${fmtBytes(payloadSize)})` : '')],
      ['Time', secs.toFixed(1) + ' s'],
      ['Speed', fmtRate(file.data.length / Math.max(secs, 0.1))],
      ['Frames used', `${frames} for ${blocks} blocks (+${Math.round(overhead * 100)}%)`],
      ['Check', 'CRC-32 ✓ every bit correct'],
    ].map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('');

    const pv = $('preview');
    if (mime.startsWith('image/')) pv.innerHTML = `<img src="${lastUrl}" alt="Received image">`;
    else if (mime.startsWith('video/')) pv.innerHTML = `<video src="${lastUrl}" controls playsinline></video>`;
    else if (mime.startsWith('audio/')) pv.innerHTML = `<audio src="${lastUrl}" controls></audio>`;
    else if (mime.startsWith('text/') || /json|xml|csv/.test(mime)) {
      pv.innerHTML = '<pre></pre>';
      pv.querySelector('pre').textContent = new TextDecoder().decode(file.data);
    } else pv.innerHTML = `<div class="file">📄 ${escapeHtml(file.name)}</div>`;

    const dl = $('download');
    dl.href = lastUrl;
    dl.download = file.name;
    const shareFile = new File([blob], file.name, { type: mime });
    const canShare = navigator.canShare && navigator.canShare({ files: [shareFile] });
    $('share').hidden = !canShare;
    $('share').onclick = () => navigator.share({ files: [shareFile], title: file.name }).catch(() => {});
    history.replaceState({ id: 'v-done' }, '');
    show('v-done', false);
  }

  // ------------------------------------------------------------ offline
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').then(() => $('net-pill').classList.add('on')).catch(() => {});
  }
  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
    $('install').hidden = false;
  });
  $('install').addEventListener('click', async () => {
    if (!installEvent) return;
    installEvent.prompt();
    await installEvent.userChoice;
    installEvent = null;
    $('install').hidden = true;
  });
  const updateNet = () => { $('net-pill').textContent = navigator.onLine ? 'offline-ready' : 'offline ✓'; };
  window.addEventListener('online', updateNet);
  window.addEventListener('offline', updateNet);
  updateNet();

  const SAMPLE_STORY = `The Lamp That Learned to Talk

In a village at the edge of the hills there lived a girl named Meera who loved two things: stories and the stars. Every night she climbed onto the flat roof of her house and watched the sky blink.

"The stars are talking," her grandfather told her once. "Light is the oldest messenger in the universe. It carried news across the darkness long before there were people to read it."

Meera wondered if she could make light talk too.

She started with a torch. One flash meant yes, two meant no. Her friend Arjun, who lived across the field, answered from his window. Soon they had a whole alphabet of flashes, but sending a single sentence took so long that their tea went cold.

"Light is fast," Arjun complained, "but our hands are slow."

So Meera thought harder. What if, instead of one light blinking, she used many lights at once, a whole grid of them, each one either dark or bright? A grid of a hundred squares could say a hundred things in a single moment. And if the grid changed ten times every second, it would be like a flip-book of light.

She drew the grids on paper first. Black squares and white squares. Zeros and ones. Her teacher smiled when she saw them. "You have reinvented the QR code," she said, "and then you made it move."

But there was a problem. Arjun's camera kept missing pages of the flip-book. A bird flew past. A hand shook. A cloud of dust drifted by. Every missed page meant waiting for the whole book to come round again.

Then her grandfather told her about fountains. "When you fill a bucket at a fountain, you don't care which drops you catch. You only care that the bucket gets full."

Meera made every page of her flip-book a mixture: a little of this part of the story, a little of that, mixed together with a clever trick called XOR. Now it didn't matter which pages Arjun caught. Any pages would do, as long as he caught just a few more than the story had parts.

On the night of the science fair, Meera stood her laptop on a table. Its screen danced with flickering squares. Arjun held up his phone, and in a few seconds, without any internet, without any wires, without even a single radio wave, this very story appeared on his screen.

The judges asked her how it worked.

"It's simple," Meera said. "Light was always the messenger. We just taught it a faster language."

And up above the school roof, the stars kept blinking, as if they approved.

The End.`;
})();
