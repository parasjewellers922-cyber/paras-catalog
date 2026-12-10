// Barcode scanning for the web version of Paras Catalog (iPhones use this;
// the Android app has its own scanner).
//
// parasLiveScan(): opens a full-screen live camera view over the app and
// resolves with the first barcode read while the camera is pointed at the
// tag (or null when closed). Every camera frame is read with the ZXing C++
// engine (WebAssembly, bundled in zxing/ so nothing is downloaded at scan
// time), which is far faster and reads small, slightly soft jewellery-tag
// barcodes that the old JavaScript reader missed. The browser's own
// BarcodeDetector is tried first where there is one (Chrome on Android).
//
// Build 89: zoom (1× / 2× / 3×: hold the tag a little farther away so a
// phone that cannot focus close still gets it sharp), switching between
// the back cameras (remembered), torch where the browser allows it, a beep
// and a green flash on success, and a clear message, inside the scan view,
// when the live camera cannot be used (instead of jumping to the photo
// camera).
//
// parasDecodeBarcode(url): reads a barcode from a still photo.
// parasScanEngine(): which reader the live view uses ('wasm', 'native',
// 'zxing-js' or 'none'), for the tests.
(function () {
  'use strict';

  const MAROON = '#7A1F2B';
  const GOLD = '#E2B95A';
  const GREEN = '#3DBE6B';
  // ZXing C++ (WebAssembly), next to this file: zxing/zxing_reader.js + .wasm.
  const HERE = (document.currentScript && document.currentScript.src) || document.baseURI;
  const WASM_DIR = new URL('zxing/', HERE).href;
  // The old JavaScript reader, only if the WebAssembly one cannot start.
  const ZXING_JS_URL = 'https://unpkg.com/@zxing/library@0.21.3';
  // Formats on tags (Code 128; QR when a layout prints one) and the usual
  // retail / older-software ones.
  const FORMATS = ['Code128', 'Code39', 'Code93', 'EAN13', 'EAN8', 'UPCA', 'ITF', 'QRCode', 'DataMatrix'];

  function store(key, value) {
    try {
      if (value === undefined) return window.localStorage.getItem(key);
      window.localStorage.setItem(key, value);
    } catch (e) {
      // Private browsing: nothing is remembered.
    }
    return null;
  }

  // ---- Readers -----------------------------------------------------------

  let wasmLoading = null;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('could not load ' + src)); };
      document.head.appendChild(s);
    });
  }

  // The WebAssembly reader, ready to use (or rejects).
  function loadWasm() {
    if (!wasmLoading) {
      wasmLoading = (async function () {
        if (typeof WebAssembly !== 'object') throw new Error('no WebAssembly');
        if (!window.ZXingWASM) await loadScript(WASM_DIR + 'zxing_reader.js');
        const Z = window.ZXingWASM;
        await Z.prepareZXingModule({
          overrides: {
            locateFile: function (path, prefix) {
              return path.endsWith('.wasm') ? WASM_DIR + 'zxing_reader.wasm' : prefix + path;
            },
          },
          fireImmediately: true,
        });
        return Z;
      })();
      wasmLoading.catch(function () { wasmLoading = null; });
    }
    return wasmLoading;
  }

  async function wasmRead(Z, imageData, careful) {
    const results = await Z.readBarcodes(imageData, {
      formats: FORMATS,
      tryHarder: careful,
      tryRotate: true,
      tryInvert: false,
      tryDownscale: true,
      maxNumberOfSymbols: 1,
    });
    for (const r of results || []) {
      if (r && r.isValid !== false && r.text) return r.text;
    }
    return null;
  }

  let jsLoading = null;

  function loadZXingJs() {
    if (window.ZXing) return Promise.resolve(window.ZXing);
    if (!jsLoading) {
      jsLoading = loadScript(ZXING_JS_URL).then(function () { return window.ZXing; });
      jsLoading.catch(function () { jsLoading = null; });
    }
    return jsLoading;
  }

  function jsReader(Z, tryHarder) {
    const hints = new Map();
    if (tryHarder) hints.set(Z.DecodeHintType.TRY_HARDER, true);
    const reader = new Z.MultiFormatReader();
    reader.setHints(hints);
    return reader;
  }

  function jsDecode(Z, reader, canvas, binarizers) {
    const source = new Z.HTMLCanvasElementLuminanceSource(canvas);
    for (const Binarizer of binarizers) {
      try {
        const result = reader.decodeWithState(new Z.BinaryBitmap(new Binarizer(source)));
        if (result && result.getText()) return result.getText();
      } catch (e) {
        // Nothing found.
      }
    }
    return null;
  }

  async function nativeDetector() {
    if (!('BarcodeDetector' in window)) return null;
    try {
      const have = await window.BarcodeDetector.getSupportedFormats();
      const want = ['code_128', 'code_39', 'code_93', 'ean_13', 'ean_8', 'upc_a', 'itf', 'qr_code', 'data_matrix']
        .filter(function (f) { return have.indexOf(f) >= 0; });
      if (!want.length) return null;
      return new window.BarcodeDetector({ formats: want });
    } catch (e) {
      return null;
    }
  }

  function context2d(canvas) {
    return canvas.getContext('2d', { willReadFrequently: true });
  }

  // Get the WebAssembly reader ready soon after the app opens, so the first
  // scan reads at once.
  function warmUp() {
    setTimeout(function () { loadWasm().catch(function () {}); }, 2500);
  }
  if (document.readyState === 'complete') warmUp();
  else window.addEventListener('load', warmUp);

  // ---- Still photo -------------------------------------------------------

  function loadImage(url) {
    return new Promise(function (resolve, reject) {
      const img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('Photo could not be opened')); };
      img.src = url;
    });
  }

  window.parasDecodeBarcode = async function (url) {
    const img = await loadImage(url);
    const longest = Math.max(img.naturalWidth, img.naturalHeight);
    let W = null;
    try { W = await loadWasm(); } catch (e) { W = null; }
    let J = null;
    for (const target of [1600, 2400, 1000, 3200]) {
      const scale = Math.min(1, target / longest);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = context2d(canvas);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      if (W) {
        try {
          const text = await wasmRead(W, ctx.getImageData(0, 0, canvas.width, canvas.height), true);
          if (text) return text;
        } catch (e) {
          // Try the other reader.
        }
      } else {
        if (!J) J = await loadZXingJs();
        const text = jsDecode(J, jsReader(J, true), canvas, [J.HybridBinarizer, J.GlobalHistogramBinarizer]);
        if (text) return text;
      }
      if (scale === 1) break;
    }
    return null;
  };

  // ---- Live camera -------------------------------------------------------

  let engine = 'none';
  window.parasScanEngine = function () { return engine; };

  function el(tag, style, text) {
    const e = document.createElement(tag);
    if (style) e.setAttribute('style', style);
    if (text) e.textContent = text;
    return e;
  }

  function button(label, style) {
    const b = el('button', 'font: 600 15px sans-serif; border-radius: 22px; padding: 11px 18px; ' +
      'cursor: pointer; -webkit-tap-highlight-color: transparent; ' + style, label);
    b.type = 'button';
    return b;
  }

  // Why the live camera cannot be used in this window, or '' when it can.
  function cameraProblem() {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) return '';
    const ua = navigator.userAgent || '';
    if (!window.isSecureContext) return 'The live camera needs the app\'s https:// address.';
    if (/FBAN|FBAV|Instagram|Line\/|GSA\/|WhatsApp/i.test(ua)) {
      return 'This window (inside another app) cannot use the live camera. Open the app in Safari or Chrome.';
    }
    if (navigator.standalone) {
      return 'The Home Screen app on this iPhone cannot use the live camera: update iOS, or open the app in Safari.';
    }
    return 'This browser cannot use the live camera. Open the app in Safari or Chrome.';
  }

  function beep() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = beep.ctx || (beep.ctx = new AC());
      if (ctx.state === 'suspended') ctx.resume();
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 1760;
      g.gain.setValueAtTime(0.0001, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.12);
      o.connect(g).connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + 0.13);
    } catch (e) {
      // No sound.
    }
  }

  async function openCamera(deviceId) {
    const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    const tries = [];
    if (deviceId) tries.push(Object.assign({ deviceId: { exact: deviceId } }, size));
    tries.push(Object.assign({ facingMode: { ideal: 'environment' } }, size));
    tries.push({ facingMode: { ideal: 'environment' } });
    tries.push(true);
    let last = null;
    for (const video of tries) {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: video, audio: false });
      } catch (e) {
        last = e;
        if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw e;
      }
    }
    throw last || new Error('no camera');
  }

  async function backCameras() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const cams = all.filter(function (d) { return d.kind === 'videoinput'; });
      const back = cams.filter(function (d) { return !/front|user|facetime/i.test(d.label || ''); });
      return back.length ? back : cams;
    } catch (e) {
      return [];
    }
  }

  function shortName(label, i) {
    const l = (label || '').replace(/^Back\s*/i, '').replace(/\s*Camera$/i, '').trim();
    return l ? l : 'Camera ' + (i + 1);
  }

  window.parasLiveScan = function () {
    return new Promise(function (resolve) {
      // Full-screen layer above the app.
      const layer = el('div', 'position: fixed; inset: 0; z-index: 2147483647; background: #000; ' +
        'overflow: hidden; touch-action: none; user-select: none; -webkit-user-select: none;');
      const video = el('video', 'position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; ' +
        'transform-origin: 50% 45%; transition: transform 0.15s;');
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      video.setAttribute('autoplay', '');
      video.muted = true;
      const box = el('div', 'position: absolute; left: 50%; top: 45%; transform: translate(-50%, -50%); ' +
        'width: min(84vw, 440px); aspect-ratio: 2.2 / 1; border: 3px solid ' + GOLD + '; ' +
        'border-radius: 16px; box-shadow: 0 0 0 100vmax rgba(0,0,0,0.45); transition: border-color 0.1s;');
      const line = el('div', 'position: absolute; left: 8%; right: 8%; top: 50%; height: 2px; ' +
        'background: rgba(226,185,90,0.85);');
      box.appendChild(line);
      const top = el('div', 'position: absolute; left: 0; right: 0; top: 0; ' +
        'padding: calc(env(safe-area-inset-top) + 14px) 16px 14px; display: flex; align-items: center; ' +
        'justify-content: space-between; gap: 8px; background: linear-gradient(rgba(0,0,0,0.6), rgba(0,0,0,0));');
      const title = el('div', 'color: #fff; font: 600 17px sans-serif;', 'Scan barcode');
      const tools = el('div', 'display: flex; gap: 8px; align-items: center;');
      const torchBtn = button('Torch', 'background: rgba(255,255,255,0.15); color: #fff; border: 0; display: none;');
      const camBtn = button('Camera', 'background: rgba(255,255,255,0.15); color: #fff; border: 0; display: none;');
      const close = button('✕  Close', 'background: rgba(255,255,255,0.15); color: #fff; border: 0;');
      tools.appendChild(torchBtn);
      tools.appendChild(camBtn);
      tools.appendChild(close);
      top.appendChild(title);
      top.appendChild(tools);
      const bottom = el('div', 'position: absolute; left: 0; right: 0; bottom: 0; ' +
        'padding: 16px 16px calc(env(safe-area-inset-bottom) + 22px); display: flex; flex-direction: column; ' +
        'align-items: center; gap: 12px; background: linear-gradient(rgba(0,0,0,0), rgba(0,0,0,0.75));');
      const hint = el('div', 'color: #fff; font: 600 15px sans-serif; text-align: center; line-height: 1.4; max-width: 520px;',
        'Point the camera at the tag: it reads by itself');
      const sub = el('div', 'color: #E2C784; font: 13px sans-serif; text-align: center; margin-top: -6px; max-width: 520px;',
        'Barcode inside the box, about 20 cm away. Blurry? Use 2× and hold it a little farther.');
      const zoomRow = el('div', 'display: flex; gap: 8px;');
      const zooms = [1, 2, 3].map(function (z) {
        const b = button(z + '×', 'min-width: 58px; padding: 9px 14px; border: 1px solid ' + GOLD + ';');
        b.dataset.zoom = String(z);
        zoomRow.appendChild(b);
        return b;
      });
      const photoBtn = button('Take a photo instead', 'background: transparent; color: #E2C784; border: 0; ' +
        'font-weight: 500; font-size: 14px; padding: 4px 10px; text-decoration: underline;');
      bottom.appendChild(hint);
      bottom.appendChild(sub);
      bottom.appendChild(zoomRow);
      bottom.appendChild(photoBtn);
      const fileInput = el('input', 'display: none;');
      fileInput.type = 'file';
      fileInput.accept = 'image/*';
      fileInput.setAttribute('capture', 'environment');
      layer.appendChild(video);
      layer.appendChild(box);
      layer.appendChild(top);
      layer.appendChild(bottom);
      layer.appendChild(fileInput);
      document.body.appendChild(layer);
      // Unlock sound on iPhone while still in the tap that opened the scanner.
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC && !beep.ctx) beep.ctx = new AC();
        if (beep.ctx && beep.ctx.state === 'suspended') beep.ctx.resume();
      } catch (e) {
        // No sound.
      }

      let stream = null;
      let track = null;
      let finished = false;
      let timer = null;
      let busy = false;
      let zoom = Number(store('parasScanZoom')) || 1;
      let cams = [];

      function stopStream() {
        if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
        stream = null;
        track = null;
      }

      function finish(value) {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        stopStream();
        layer.remove();
        resolve(value);
      }

      function found(text) {
        if (finished) return;
        box.style.borderColor = GREEN;
        line.style.background = GREEN;
        beep();
        if (navigator.vibrate) navigator.vibrate(60);
        setTimeout(function () { finish(String(text).trim()); }, 120);
      }

      close.onclick = function () { finish(null); };
      photoBtn.onclick = function () { fileInput.click(); };
      fileInput.onchange = async function () {
        const file = fileInput.files && fileInput.files[0];
        if (!file) return;
        hint.textContent = 'Reading the photo…';
        const url = URL.createObjectURL(file);
        try {
          const text = await window.parasDecodeBarcode(url);
          if (text) { found(text); return; }
          hint.textContent = 'Could not read that photo. Try again, closer and sharper.';
        } catch (e) {
          hint.textContent = 'Could not read that photo. Try again.';
        } finally {
          URL.revokeObjectURL(url);
          fileInput.value = '';
        }
      };

      // Zoom: the camera's own zoom where the browser offers it, otherwise
      // the picture is enlarged on screen (the box then covers a smaller
      // part of the camera frame, read at full camera resolution).
      function showZoom() {
        zooms.forEach(function (b) {
          const on = Number(b.dataset.zoom) === zoom;
          b.style.background = on ? GOLD : 'rgba(0,0,0,0.35)';
          b.style.color = on ? '#3A0F16' : '#fff';
        });
      }

      async function applyZoom() {
        showZoom();
        let optical = false;
        try {
          const caps = track && track.getCapabilities ? track.getCapabilities() : {};
          if (caps.zoom && caps.zoom.max > caps.zoom.min) {
            const z = Math.min(caps.zoom.max, Math.max(caps.zoom.min, zoom));
            await track.applyConstraints({ advanced: [{ zoom: z }] });
            optical = true;
          }
        } catch (e) {
          optical = false;
        }
        video.style.transform = optical || zoom === 1 ? 'none' : 'scale(' + zoom + ')';
      }

      zooms.forEach(function (b) {
        b.onclick = function () {
          zoom = Number(b.dataset.zoom);
          store('parasScanZoom', String(zoom));
          applyZoom();
        };
      });
      showZoom();

      let torchOn = false;
      torchBtn.onclick = async function () {
        try {
          torchOn = !torchOn;
          await track.applyConstraints({ advanced: [{ torch: torchOn }] });
          torchBtn.style.background = torchOn ? GOLD : 'rgba(255,255,255,0.15)';
          torchBtn.style.color = torchOn ? '#3A0F16' : '#fff';
        } catch (e) {
          torchBtn.style.display = 'none';
        }
      };

      async function start(deviceId) {
        stopStream();
        stream = await openCamera(deviceId);
        if (finished) { stopStream(); return; }
        track = stream.getVideoTracks()[0];
        try {
          const caps = track.getCapabilities ? track.getCapabilities() : {};
          if (caps.focusMode && caps.focusMode.indexOf('continuous') >= 0) {
            await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
          }
          torchBtn.style.display = caps.torch ? '' : 'none';
        } catch (e) {
          // The camera's own focus is used.
        }
        video.srcObject = stream;
        await video.play().catch(function () {});
        await applyZoom();
      }

      camBtn.onclick = async function () {
        if (cams.length < 2) return;
        const now = track && track.getSettings ? track.getSettings().deviceId : '';
        const i = cams.findIndex(function (c) { return c.deviceId === now; });
        const next = cams[(i + 1) % cams.length];
        store('parasScanCamera', next.deviceId);
        camBtn.textContent = shortName(next.label, (i + 1) % cams.length);
        try {
          await start(next.deviceId);
        } catch (e) {
          hint.textContent = 'That camera could not start. Tap Camera again.';
        }
      };

      // The part of the camera frame inside the guide box (with a margin),
      // from where the video is drawn on screen (zoom included).
      function boxInVideo() {
        const vw = video.videoWidth, vh = video.videoHeight;
        const vr = video.getBoundingClientRect();
        const br = box.getBoundingClientRect();
        const scale = Math.max(vr.width / vw, vr.height / vh);
        const offX = vr.left + (vr.width - vw * scale) / 2;
        const offY = vr.top + (vr.height - vh * scale) / 2;
        const marginX = br.width * 0.15, marginY = br.height * 0.35;
        let x = (br.left - marginX - offX) / scale;
        let y = (br.top - marginY - offY) / scale;
        let w = (br.width + 2 * marginX) / scale;
        let h = (br.height + 2 * marginY) / scale;
        x = Math.max(0, x); y = Math.max(0, y);
        w = Math.min(vw - x, w); h = Math.min(vh - y, h);
        return { x: x, y: y, w: w, h: h };
      }

      const crop = document.createElement('canvas');
      const whole = document.createElement('canvas');
      let detector = null, W = null, J = null, fast = null, careful = null;
      let round = 0;

      function draw(canvas, sx, sy, sw, sh, max) {
        const s = Math.min(1, max / Math.max(sw, sh));
        canvas.width = Math.max(1, Math.round(sw * s));
        canvas.height = Math.max(1, Math.round(sh * s));
        const ctx = context2d(canvas);
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        return ctx;
      }

      async function readFrame() {
        if (video.readyState < 2 || !video.videoWidth) return null;
        const r = boxInVideo();
        if (r.w < 8 || r.h < 8) return null;
        round++;
        const ctx = draw(crop, r.x, r.y, r.w, r.h, 1600);
        if (detector) {
          try {
            const got = await detector.detect(crop);
            if (got && got.length && got[0].rawValue) return got[0].rawValue;
          } catch (e) {
            // Fall through.
          }
        }
        if (W) {
          // The box every frame; the whole picture every third (a tag held
          // upright or outside the box).
          let text = await wasmRead(W, ctx.getImageData(0, 0, crop.width, crop.height), round % 2 === 0);
          if (text) return text;
          if (round % 3 === 0) {
            const wc = draw(whole, 0, 0, video.videoWidth, video.videoHeight, 1600);
            text = await wasmRead(W, wc.getImageData(0, 0, whole.width, whole.height), false);
            if (text) return text;
          }
          return null;
        }
        if (J) {
          let text = jsDecode(J, fast, crop, [J.HybridBinarizer]);
          if (text) return text;
          if (round % 3 === 0) {
            text = jsDecode(J, careful, crop, [J.GlobalHistogramBinarizer, J.HybridBinarizer]);
            if (text) return text;
          }
        }
        return null;
      }

      function next() {
        if (finished) return;
        if (video.requestVideoFrameCallback && !video.paused) {
          video.requestVideoFrameCallback(function () { tick(); });
        } else {
          timer = setTimeout(tick, 40);
        }
      }

      async function tick() {
        if (finished) return;
        if (!busy) {
          busy = true;
          try {
            const text = await readFrame();
            if (text) { found(text); return; }
          } catch (e) {
            // Next frame.
          } finally {
            busy = false;
          }
        }
        next();
      }

      (async function begin() {
        const problem = cameraProblem();
        if (problem) {
          hint.textContent = problem;
          sub.textContent = 'Until then: Take a photo of the tag, or Close and type the tag number.';
          zoomRow.style.display = 'none';
          photoBtn.style.cssText += 'font-size: 16px; color: #fff; background: ' + MAROON + '; border: 1px solid ' + GOLD +
            '; text-decoration: none; padding: 11px 20px; border-radius: 22px;';
          return;
        }
        try {
          const readers = Promise.all([
            nativeDetector(),
            loadWasm().catch(function () { return null; }),
          ]);
          await start(store('parasScanCamera'));
          const both = await readers;
          detector = both[0];
          W = both[1];
          if (!W) {
            J = await loadZXingJs().catch(function () { return null; });
            if (J) {
              fast = jsReader(J, false);
              careful = jsReader(J, true);
            }
          }
          engine = W ? 'wasm' : (detector ? 'native' : (J ? 'zxing-js' : 'none'));
          if (engine === 'none') {
            hint.textContent = 'The barcode reader did not load. Check the internet, or take a photo.';
          }
          cams = await backCameras();
          if (cams.length > 1) {
            const now = track && track.getSettings ? track.getSettings().deviceId : '';
            const i = Math.max(0, cams.findIndex(function (c) { return c.deviceId === now; }));
            camBtn.textContent = shortName(cams[i].label, i);
            camBtn.style.display = '';
          }
          next();
        } catch (e) {
          const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
          const busyCam = e && e.name === 'NotReadableError';
          hint.textContent = denied
            ? 'Camera access is off for this app. iPhone: Settings → Safari → Camera → Allow (or tap aA → Website Settings → Camera).'
            : busyCam
              ? 'The camera is in use by another app. Close it and try again.'
              : 'The camera could not start. Close and try again, or take a photo.';
          sub.textContent = '';
          zoomRow.style.display = 'none';
        }
      })();
    });
  };
})();
