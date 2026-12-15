/* Background thread that reads QR codes from camera pictures. The receiver
   runs several of these at once, so more pictures per second get read and
   the camera view never freezes. */
importScripts('../vendor/jsQR.js', 'scan-core.js');

self.onmessage = (e) => {
  const { id, buf, w, h, mode, max, prefer } = e.data;
  let res;
  try { res = LBScan.scan(new Uint8ClampedArray(buf), w, h, mode, max, prefer); } catch (_) { res = { texts: [], mode }; }
  self.postMessage({ id, texts: res.texts, mode: res.mode, tiling: res.tiling });
};
