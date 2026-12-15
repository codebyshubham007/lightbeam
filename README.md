# LightBeam: send files through light

A science-exhibition project. A photo, video or long story moves from one screen to a phone camera as a stream of animated QR codes ("motion QR"). It uses no internet, Wi-Fi, Bluetooth or cable: only light.

It also has a **flashlight mode**: a short message blinked one bit at a time with a phone flashlight (or the screen) and read by another phone's camera. It works like Li-Fi, and it's about 3,000× slower than motion QR, which makes it the perfect comparison for the exhibit.

The same web app is both the **sender** and the **receiver**. After the first visit it works fully **offline**, and it can be installed like an app.

## Quick start at the exhibition

1. **Sender** (laptop or phone): open the app → **Send** → pick a photo or video, or type a story → choose a speed → **Start beaming**. Press **Full screen** and turn the screen brightness up.
2. **Receiver** (any phone): open the app → **Receive** → point the camera at the moving code so it fills the square. The grid lights up as blocks unlock. When it's done you can preview, save or share the file.

## Flashlight mode (Li-Fi style)

1. **Blink** (sender): choose **Phone flashlight** (Android Chrome) or **Screen flash** (any phone or laptop, and the only option on iPhone). Type a short message (up to 255 bytes), pick a speed and press **Start blinking**. The message repeats until you stop it. The screen shows the character being sent and its 10 bits as they go out.
2. **Watch** (receiver): point the camera at the light, 10–30 cm away, ideally in a darker spot. A live graph shows the brightness, the threshold and the 0/1 decision. Letters appear as they arrive, and a ✓ appears when the checksum confirms the message.

Press **Test my flashlight** on the sender first. It measures how fast your phone's torch switches and picks a speed for you.

**How it works:** the message starts with a long ON pulse (12 bit-times) and a short pause (3). The receiver measures them to learn the speed automatically. It also works out how much slower the torch is to turn on than off, and corrects for it. Each byte is then sent like an old serial cable (UART): a start bit, 8 data bits and a stop bit, with a CRC-8 checksum at the end. The receiver measures how long each ON/OFF stretch lasts instead of sampling at fixed moments, which copes with a jittery 30 fps camera.

| Speed | Bits per second | 20-letter message | Reliability (simulated, harsh conditions) |
|---|---|---|---|
| Safe (250 ms) | 4 | ~59 s | 20/20 |
| Normal (150 ms) | 6.7 | ~35 s | 20/20 |
| Fast (100 ms) | 10 | ~24 s | ~13/20 per pass (repeats fill the gaps) |
| Turbo (66 ms) | 15 | ~16 s | needs a 60 fps camera, often fails |

The physics lesson: a 30 fps camera can't reliably see a bit shorter than about 3 frames (100 ms). That's the Nyquist limit, and it caps the flashlight near 10 bits/s. Motion QR sends ~2,400 bits in **every** frame instead of 1.

**Phones:** web pages can switch the flashlight in Chrome on most Android phones (Samsung, Realme and others). On iPhone, and on any phone where the test says it's not allowed, use **Screen flash**. Every phone can receive.

## Getting the app onto devices

The camera only works on pages served over **https** (or `localhost`). That's a browser security rule.

- **Best option: host it once and install it.** Upload this `lightbeam/` folder to any free static host, such as GitHub Pages, Netlify Drop or Cloudflare Pages. Open the link on each phone once and tap **Install as app** (or "Add to Home screen"). After that it runs with no internet at all.
- **Sender only:** you can just double-click `index.html` on a laptop. Sending doesn't need the camera, so `file://` works.
- **Local testing on a laptop:** `cd lightbeam && python3 -m http.server 8000`, then open `http://localhost:8000`.

## Phones

| Phone | Send | Receive | Scanner used |
|---|---|---|---|
| Samsung / Realme / other Android (Chrome) | ✅ | ✅ fastest | built-in `BarcodeDetector` |
| iPhone (Safari) | ✅ | ✅ | jsQR (JavaScript) |
| Laptop (Chrome / Edge / Firefox) | ✅ | ✅ with webcam | built-in on macOS, otherwise jsQR |

## Speed settings

| Preset | Bytes per frame | QR size | At 10 fps |
|---|---|---|---|
| Easy | 120 | version 7 | 1.2 KB/s |
| Normal | 300 | version 12 | 3 KB/s |
| Fast | 550 | version 17 | 5.5 KB/s |
| Turbo | 900 | version 22 | 9 KB/s |

**8-colour mode** layers three QR codes in red, green and blue, so each frame carries 3× the data. How much faster it really is depends on the receiver. Phones with the built-in scanner (Android Chrome) get close to 3×. With jsQR (iPhone) the camera has to decode three codes per frame, so the gain is smaller. It is experimental: it needs a bright, steady screen.

Measured in the automated test, where a simulated camera is slightly blurred, rotated and dimmed, and the sender and receiver share one CPU:

| File | Mode | Time | Speed | Extra frames needed |
|---|---|---|---|---|
| 2.4 KB story (zipped to 1.2 KB) | Normal, B&W | 0.5 s | ~4 KB/s | 1–3 extra frames (only 5 blocks) |
| 55 KB PNG | Normal, B&W, 10 fps | 19.4 s | 2.8 KB/s | +1% |
| 55 KB PNG | Fast, B&W, 15 fps | 9.8 s | 5.6 KB/s | +5% |
| 55 KB PNG | Fast, 8-colour, 15 fps | 8.3 s | 6.6 KB/s | +2% |

Real phones will differ. Measuring your own devices is part of the experiment.

## Tips for a smooth demo

- Use **Normal** at 10 fps first. Move to Fast or Turbo once it works with your phones.
- Fill the on-screen square with the code, hold 20–40 cm away, and avoid reflections on the screen.
- Keep files small for live demos: a photo of 50–300 KB takes about 10 seconds to 2 minutes. A 2 MB video takes several minutes, which is good for showing the speed comparison.
- Two senders close together don't break anything. Each transfer has its own ID, and the receiver sticks to the first one it sees.

## How it works (for the poster)

1. **Packing:** the file's name and type go in front of the data. Text is zipped (deflate) first. Photos and videos already are.
2. **Blocks:** the data is cut into equal blocks (120–900 bytes).
3. **Fountain code (LT code):** every frame is the XOR of a random handful of blocks, picked by a seeded random number generator that sender and receiver share. The receiver can rebuild the file from *any* frames, slightly more than the number of blocks, so missed frames don't matter.
4. **Decoding:** a "peeling" decoder solves frames that have only one unknown block. When it gets stuck, it solves the remaining XOR equations with Gaussian elimination. In tests this brings the extra frames needed down to about 1–5%.
5. **Base45:** the binary packet becomes text in the QR "alphanumeric" alphabet, which packs 5.5 bits per character with only about 3% overhead.
6. **QR code:** error correction level L. The QR's own Reed–Solomon code fixes small camera errors inside each frame.
7. **CRC-32:** a fingerprint of the whole file proves that every bit arrived correctly.

Frame format: `'L' | version | fileId u32 | totalLen u32 | blockSize u16 | seed u32 | crc32 u32 | block data`.

## Files

```
index.html            the app (all screens)
css/app.css           styles
js/core.js            Base45, CRC-32, fountain encoder/decoder, file packing (no DOM)
js/sender.js          draws the QR stream (B&W or 8-colour)
js/receiver.js        camera, QR scanning, progress grid
js/app.js             screens, file picking, estimates, offline install
js/flash-core.js      flashlight protocol: framing, CRC-8, brightness → message decoder (no DOM)
js/flash.js           flashlight sender (torch / screen) and receiver (camera, live graph)
sw.js, manifest.webmanifest, icons/   offline / installable app
vendor/qrcode.js      QR generator (Kazuhiko Arase, MIT)
vendor/jsQR.js        QR decoder (cozmo/jsQR, Apache-2.0)
tests/                unit tests and the end-to-end browser test
```

## Tests

```bash
node --test lightbeam/tests/*.test.mjs   # QR: encoding, fountain code, loss, CRC, packing
                                         # flashlight: simulated torch lag, camera jitter, noise
node lightbeam/tests/e2e.cjs             # real browser: QR and flashlight, sender → simulated camera → receiver
```
