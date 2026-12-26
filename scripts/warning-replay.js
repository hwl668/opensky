// Supplemental check for reviewers. Run from the Opensky project root.
// All frames come from a synthetic canvas. Only timings and counts are emitted.
const { app, BrowserWindow, ipcMain, nativeImage } = require("electron");
const { join } = require("node:path");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { CustomGateway } = require(join(process.cwd(), "app/vercel"));

app.setPath("userData", mkdtempSync(join(tmpdir(), "wait-replay-")));
app.commandLine.appendSwitch("disable-background-networking");
ipcMain.handle("settings", () => ({ platform: "win32" }));
setTimeout(() => app.exit(2), 210000).unref();

// Runs in the isolated test page, before opening the synthetic stream.
function install(width, sparse, x, y) {
  const source = document.createElement("canvas");
  source.width = width;
  source.height = (width * 9) / 16;
  const ctx = source.getContext("2d");
  const stream = source.captureStream(0);
  const [track] = stream.getVideoTracks();
  track.getSettings = () => ({ displaySurface: "monitor" });
  let color = "red",
    scans = 0,
    cost = 0;
  function assertThumbnail(canvas) {
    if (canvas.width !== 384 || canvas.height !== 216)
      throw Error("Unexpected probe dimensions");
  }
  const read = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (...args) {
    if (this.canvas === pixel.canvas) return read.apply(this, args);
    assertThumbnail(this.canvas);

    scans++;
    const t = performance.now();
    try {
      return read.apply(this, args);
    } finally {
      cost += performance.now() - t;
    }
  };
  const pixel = document
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true });
  function draw(badge, noise) {
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, source.width, source.height);
    if (noise === "refresh") {
      ctx.fillStyle = "#aaa";
      ctx.fillRect(0, 0, width, source.height / 2);
    }
    ctx.fillStyle = "#222";
    if (noise === "icon" || noise === "warm-icon") {
      ctx.fillStyle = noise === "icon" ? "#008aff" : "#e64020";
      ctx.fillRect(300, 100, 16, 16);
    }
    if (noise === "middle-icon") {
      ctx.fillStyle = "#008aff";
      ctx.fillRect(300, Math.floor(source.height / 2), 16, 16);
    }
    if (noise === "clock") {
      ctx.font = "16px sans-serif";
      ctx.fillText("09:42", width - 64, source.height - 12);
    }
    if (noise === "progress") {
      ctx.fillStyle = "navy";
      ctx.fillRect(500, 200, 5, 12);
    }
    ctx.fillStyle = "navy";
    ctx.fillText("Exporting a sample", 120, 80);
    ctx.fillRect(120, 200, 380, 12);
    if (badge) {
      ctx.fillStyle = color;
      if (noise === "banner") ctx.fillRect(600, 330, 160, 60);
      else ctx.fillRect(x - 6, y - 6, 12, 12);
    }
    track.requestFrame();
  }
  navigator.mediaDevices.getDisplayMedia = async () => {
    setTimeout(() => draw(false), 50);
    return stream;
  };
  // Drive a regular synthetic source. A hidden canvas with isolated
  // requestFrame calls can stall and skip the badge before it reaches video.
  let badge = false,
    repaint,
    handle,
    zero,
    red,
    cleared;
  const clock = sparse ? null : setInterval(() => draw(badge, repaint), 33);
  // Verify that video presented a badge at the marker. This observer has no
  // access to the client or to the images submitted to the transport.
  function inspect() {
    pixel.drawImage(video, x, y, 1, 1, 0, 0, 1, 1);
    const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data;
    const ms = Math.round(performance.now() - zero);
    if (Math.min(r, g, b) < 140) red ??= ms;
    else if (red !== null) cleared ??= ms;
    handle = video.requestVideoFrameCallback(inspect);
  }
  window.beginReplay = (start, noise, duration, distractor) => {
    scans = cost = 0;
    zero = performance.now();
    red = cleared = null;
    handle = video.requestVideoFrameCallback(inspect);
    setTimeout(() => {
      repaint = noise;
      draw(badge, repaint);
    }, distractor);
    setTimeout(() => {
      badge = start > 0;
      draw(badge, repaint);
    }, start || 430);
    setTimeout(
      () => {
        badge = false;
        draw(badge, repaint);
      },
      (start || 430) + duration,
    );
  };
  window.result = () => {
    video.cancelVideoFrameCallback(handle);
    return { red, cleared, scans, cost: +cost.toFixed(2) };
  };
  window.cleanup = () => {
    clearInterval(clock);
    CanvasRenderingContext2D.prototype.getImageData = read;
    releaseDisplay();
    return !display && track.readyState === "ended";
  };
  window.resetReplay = (value) => {
    color = value;
    badge = false;
    repaint = undefined;
    draw(false);
  };
  draw(false);
}

function markerPixel(url, width, x, y) {
  const jpeg = nativeImage.createFromDataURL(url);
  const scale = Math.min(1, 1440 / width);
  assert.deepEqual(jpeg.getSize(), {
    width: width * scale,
    height: (width * scale * 9) / 16,
  });
  const bytes = jpeg.toBitmap();
  const i = 4 * (Math.round(y * scale) * width * scale + Math.round(x * scale));
  return Math.min(bytes[i], bytes[i + 1], bytes[i + 2]) < 140;
}

async function trial(
  js,
  width,
  enabled,
  color,
  [
    start,
    noise = "still",
    duration = 120,
    reply = 280,
    distractor = 340,
    secondReply = reply,
  ],
  x,
  y,
) {
  const { warningWatch } = require("../app/warning-wait");
  await js("window.resetReplay(" + JSON.stringify(color) + ")");
  await delay(75);
  let watch,
    bytes = 0;
  const arrivals = [];
  const sent = [],
    reads = [];
  let zero, finished;
  const steps = [{ action: "wait", effect: "none" }];
  const client = new CustomGateway(
    "",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "test",
      preferences: "",
      arm() {},
      status() {},
      cancel() {},
      warningWatch: enabled
        ? (text, signal) =>
            (watch = warningWatch(text, { signal, current: () => true }))
        : undefined,
      async frame() {
        reads.push(
          zero === undefined ? null : Math.round(performance.now() - zero),
        );
        if (!watch) return js("media('frame')");
        const phase = reads.length === 1 ? "warning-start" : watch.followUp;
        return js("media('frame'," + JSON.stringify(phase) + ")");
      },
      async act(batch) {
        assert.deepEqual(batch, steps);
        if (watch)
          await watch.wait(
            () => js("media('warning')"),
            delay,
            () => js("media('warning','recover')"),
          );
        else await delay(400);
      },
      done(text) {
        finished = text;
      },
      error: assert.fail,
    },
    async (_, { body }) => {
      const images = JSON.parse(body)
        .messages.at(-1)
        .content.filter((x) => x.type === "image_url");
      assert.equal(images.length, 1);
      arrivals.push(
        zero === undefined ? 0 : Math.round(performance.now() - zero),
      );
      bytes += Buffer.byteLength(body);
      sent.push(markerPixel(images[0].image_url.url, width, x, y));
      if (sent.length === 1) {
        assert.ok(Number.isInteger(start));
        zero = performance.now();
        await js(
          "beginReplay(" +
            [start, JSON.stringify(noise), duration, distractor].join(",") +
            ")",
        );
      }
      if (sent.length < 3) await delay(sent.length === 1 ? reply : secondReply);
      const message =
        sent.length === 3
          ? { role: "assistant", content: "Done" }
          : {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "wait" + sent.length,
                  type: "function",
                  function: {
                    name: "desktop",
                    arguments: JSON.stringify({ steps }),
                  },
                },
              ],
            };
      return Response.json({ choices: [{ message }] });
    },
  );
  try {
    await client.ask("Monitor this export and report errors");
    assert.equal(finished, "Done");
    assert.equal(sent.length, 3);
    const { red, cleared, scans, cost } = await js("result()");
    assert.equal(sent[0], false);
    if (!start) assert.equal(sent.some(Boolean), false);
    console.log(
      JSON.stringify({
        start,
        width,
        reply,
        ...(secondReply === reply ? {} : { secondReply }),
        distractor,
        x,
        y,
        sparse: process.argv.includes("--sparse"),
        color,
        enabled,
        noise,
        arrivals,
        bytes,
        scans,
        pixels: scans * 384 * 216,
        cost,
        duration: start ? duration : 0,
        red,
        cleared,
        nextReads: reads.slice(1),
        sent,
      }),
    );
  } finally {
    client.close();
  }
}

async function run() {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: join(process.cwd(), "app/preload.js"),
    },
  });
  const { session } = win.webContents;
  session.setPermissionRequestHandler((_, __, reply) => reply(false));
  session.setDisplayMediaRequestHandler((_, reply) => reply({}));
  session.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_, reply) => reply({ cancel: true }),
  );
  const js = (source) => win.webContents.executeJavaScript(source);
  try {
    await win.loadFile(join(process.cwd(), "app/bar.html"));
    // [appearance, background activity, lifetime, reply, activity onset,
    //  second reply]. All times are milliseconds. The default reply is
    // 280 ms, the second follows the first unless overridden.
    const quick = process.argv.includes("--quick"),
      sparse = process.argv.includes("--sparse");
    let cases = [
      [430],
      [620],
      [0],
      [430, "progress"],
      [620, "clock"],
      [430, "refresh"],
      [430, "still", 60],
      [300],
      [620, "icon"],
    ];
    let colors = ["red", "orange"],
      widths = quick ? [800] : [800, 1920];
    if (process.argv.includes("--stress")) {
      widths = [1280];
      colors = ["#b32a18", "#2453ad"];
      cases = [
        [395, "still", 110],
        [465, "banner", 95],
        [590, "warm-icon", 165],
        [615, "icon", 160],
        [0, "warm-icon"],
      ];
    }
    // The original holdout exposed missed warnings on slow connections.
    // Treat it and the variable-delay set as regression cases now.
    const holdout = process.argv.includes("--holdout");
    const variable = process.argv.includes("--variable");
    const validation = process.argv.includes("--validation");
    if (holdout) {
      widths = [1600, 2560];
      colors = ["#db481a", "#ab48ca"];
      cases = [
        [275, "still", 95, 170, 230],
        [495, "warm-icon", 165, 170, 215],
        [525, "clock", 95, 385, 425],
        [715, "icon", 170, 385, 505],
        [730, "warm-icon", 180, 385, 490],
        [0, "progress", 0, 210, 325],
      ];
    }
    if (variable) {
      widths = [1440];
      colors = ["#e83966", "#26875b"];
      cases = [
        [375, "progress", 110, 220, 260, 480],
        [565, "icon", 180, 220, 295, 480],
        [640, "clock", 140, 310, 435, 195],
        [915, "warm-icon", 175, 620, 745, 220],
        [1340, "still", 165, 980, 1120, 260],
        [1210, "still", 105, 620, 715, 220],
        [1460, "still", 145, 620, 715, 220],
        [0, "icon", 0, 245, 305, 510],
      ];
    }
    // Include gray notices alongside colored warnings in the regression set.
    if (validation) {
      widths = [1536];
      colors = ["#008c86", "#575f63"];
      cases = [
        [365, "progress", 135, 195, 238, 520],
        [655, "icon", 185, 285, 380, 510],
        [1180, "still", 145, 575, 658, 190],
        [800, "warm-icon", 175, 445, 535, 445],
        [560, "warm-icon", 180, 245, 320, 215],
        [0, "clock", 0, 270, 330, 180],
      ];
    }
    // Keep the timings identical across three vertical positions. Vary
    // the distractor as well so its location cannot stand in for intent.
    const positions = process.argv.includes("--positions");
    if (positions) {
      widths = [1152];
      colors = ["#d93c69", "#435056"];
      cases = [
        [350, "still", 140, 250, 265, 475],
        [570, "still", 195, 250, 305, 475],
        [570, "icon", 195, 250, 305, 475],
        [570, "middle-icon", 195, 250, 305, 475],
        [0, "clock", 0, 250, 305, 475],
      ];
    }
    // Lock one final suite after the position study. Vary the onset
    // around the first reply and the length of the next reply. Include
    // clean early warnings as well as early and late distractors.
    const timing = process.argv.includes("--timing");
    if (timing) {
      widths = [1360];
      colors = ["#9344be", "#474749"];
      cases = [
        [200, "still", 185, 310, 390, 460],
        [300, "still", 115, 235, 365, 440],
        [475, "clock", 120, 235, 360, 440],
        [605, "middle-icon", 180, 280, 320, 490],
        [615, "icon", 205, 280, 500, 560],
        [520, "warm-icon", 205, 185, 260, 155],
        [835, "progress", 190, 470, 575, 240],
        [1320, "still", 160, 680, 812, 175],
        [0, "middle-icon", 0, 260, 320, 520],
      ];
    }
    if (quick) cases.splice(3);
    for (const width of widths) {
      const [x, y] = timing
        ? [980, 406]
        : validation
          ? [230, 560]
          : variable
            ? [864, 456]
            : holdout
              ? [width * 0.7, width * 0.3]
              : [720, 360];
      const locations = positions
        ? [
            [900, 55],
            [900, 324],
            [900, 590],
          ]
        : [[x, y]];
      for (const [markerX, markerY] of locations) {
        await js(
          "(" +
            install.toString() +
            ")(" +
            [width, sparse, markerX, markerY].join(",") +
            ")",
        );
        await js("media('frame').then(()=>true)");
        await delay(200);
        for (let round = 0; round < (quick ? 1 : 2); round++)
          for (const [i, scenario] of cases.entries()) {
            for (const on of [true, false])
              await trial(
                js,
                width,
                (i + round) % 2 ? on : !on,
                colors[round],
                scenario,
                markerX,
                markerY,
              );
          }
        assert.equal(await js("cleanup()"), true);
      }
    }
  } finally {
    const released = await js("cleanup()");
    win.destroy();
    assert.equal(released, true);
    console.log(JSON.stringify({ released }));
  }
}
app
  .whenReady()
  .then(run)
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e.name, e.stack?.match(/warning-replay\.js:\d+/)?.[0]);
      app.exit(1);
    },
  );
