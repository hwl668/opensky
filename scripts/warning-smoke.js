// Use a temporary Windows profile with a synthetic track, focus and
// controls. Only the HTTP transport is replaced in the gateway.
const assert = require("node:assert/strict");
const { nativeImage, screen } = require("electron");
const { setTimeout: delay } = require("node:timers/promises");

async function exercise({
  driver,
  Guard,
  bar,
  run,
  send,
  check,
  until,
  thinking,
}) {
  const { active, typing, clicks, strokes, passing } = driver;
  const { map, focusedIn } = Guard.prototype;
  const displays = screen.getAllDisplays;
  const original = await run(
    "window.oldDisplay=navigator.mediaDevices.getDisplayMedia;true",
  );
  assert.equal(original, true);
  let target = bar.getNativeWindowHandle().readBigUInt64LE();
  try {
    screen.getAllDisplays = () => [screen.getPrimaryDisplay()];
    Object.assign(driver, {
      active: () => target,
      typing: () => false,
      clicks: () => 0,
      strokes: () => 0,
      passing: () => false,
    });
    Guard.prototype.map = async () => [];
    Guard.prototype.focusedIn = async () => null;
    await run(`navigator.mediaDevices.getDisplayMedia=async()=>{
     const c=document.createElement("canvas");
     c.width=800;c.height=450;
     const ctx=c.getContext("2d");
     let warning=false, icon=false;
     const draw=()=>{
       ctx.fillStyle="white";ctx.fillRect(0,0,800,450);
       if(icon){ctx.fillStyle="orange";ctx.fillRect(60,60,16,16)}
       if(warning){ctx.fillStyle="red";ctx.fillRect(300,200,24,24)}
     };
     draw();
     const stream=c.captureStream(30);
     const track=stream.getVideoTracks()[0];
     track.getSettings=()=>({displaySurface:"monitor"});
     const tick=setInterval(()=>track.readyState==="ended"?clearInterval(tick):draw(),30);
     window.icon=()=>{icon=true;draw()};
     window.flash=(duration=150)=>{warning=true;draw();setTimeout(()=>warning=false,duration)};
     return stream;
   };true`);
    for (const scenario of ["early", "recover", "stop", "focus"]) {
      const recovering = scenario === "recover";
      const sent = [];
      thinking.warning = async (_url, { body }) => {
        const pic = JSON.parse(body)
          .messages.at(-1)
          .content.find((c) => c.type === "image_url").image_url.url;
        const image = nativeImage.createFromDataURL(pic);
        const pixel = image
          .crop({ x: 312, y: 212, width: 1, height: 1 })
          .toBitmap();
        sent.push(pixel[2] > 170 && pixel[1] < 80 && pixel[0] < 80);
        if (recovering && sent.length === 2) {
          // The next wait must see a new, distinct badge. It disappears
          // before another full wait and may never authorize input.
          await delay(165);
          await run("flash(260)");
          await delay(100);
        }
        const message =
          sent.length > (recovering ? 2 : 1)
            ? { content: "Observed" }
            : {
                tool_calls: [
                  {
                    id: "w" + sent.length,
                    function: {
                      name: "desktop",
                      arguments: JSON.stringify({
                        steps: [{ action: "wait", effect: "none" }],
                      }),
                    },
                  },
                ],
              };
        return Response.json({ choices: [{ message }] });
      };
      bar.hide();
      await delay(180);
      await send("Monitor this export and report errors.");
      await until(() => run("!!pendingFrame"), "a local warning watch", 3);
      if (scenario === "focus") target = null;
      if (scenario === "stop") await run('sky.send("stop")');
      else await run(recovering ? "icon()" : "flash()");
      if (scenario === "early" || recovering) {
        await check('$("sheet").dataset.kind==="reply" && !busy');
        assert.deepEqual(
          sent,
          recovering ? [false, false, true] : [false, true],
        );
      } else {
        await delay(520);
        assert.deepEqual(sent, [false]);
      }
      await run('sky.send("stop")');
      await check("!display && !pendingFrame");
      console.log("Warning wait passed", scenario);
    }
  } finally {
    thinking.warning = null;
    screen.getAllDisplays = displays;
    Object.assign(driver, { active, typing, clicks, strokes, passing });
    Object.assign(Guard.prototype, { map, focusedIn });
    await run(
      "navigator.mediaDevices.getDisplayMedia=window.oldDisplay;delete window.oldDisplay;true",
    );
  }
}

async function main() {
  assert.equal(process.platform, "win32");
  const { app, BrowserWindow, desktopCapturer, session } = require("electron");
  const { join } = require("node:path");
  const { mkdtempSync, writeFileSync } = require("node:fs");
  const dir = mkdtempSync(
    join(require("node:os").tmpdir(), "opensky-synthetic-"),
  );
  app.setPath("userData", dir);
  app.commandLine.appendSwitch("disable-background-networking");
  app.getPreferredSystemLanguages = () => ["en-US"];
  require("../app/login").Login.prototype.repair = () => {};
  const root = "https://gateway.example.com/v1";
  writeFileSync(
    join(dir, "preferences.json"),
    JSON.stringify({
      provider: "custom",
      customBaseUrl: root,
      customModel: "sample",
      onboarded: true,
      shareControls: false,
      automaticUpdates: false,
      autoListen: false,
    }),
  );
  Object.assign(process.env, {
    OPENSKY_WARNING_WAIT: "1",
    OPENSKY_CUSTOM_API_KEY: "fixture",
    OPENSKY_CUSTOM_BASE_URL: root,
    OPENSKY_WHISPER_PORT: "8178",
  });
  desktopCapturer.getSources = async () => [];
  const driver = require("../app/native");
  const { Guard } = require("../app/controls/guard");
  const vercel = require("../app/vercel");
  const thinking = {};
  global.fetch = async () => {
    throw Error("Offline test");
  };
  vercel.CustomGateway = class extends vercel.CustomGateway {
    constructor(key, options) {
      super(key, options, (...args) => thinking.warning(...args));
    }
  };
  require("../app/codex").Server = class {
    async account() {
      return false;
    }
    close() {}
  };
  require("../app/main");
  await app.whenReady();
  session.defaultSession.setDisplayMediaRequestHandler((_, reply) => reply({}));
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (_, reply) => reply({ cancel: true }),
  );
  const until = async (test, name, seconds = 5) => {
    const end = performance.now() + seconds * 1000;
    do {
      if (await test()) return;
      await delay(15);
    } while (performance.now() < end);
    throw Error("Timeout: " + name);
  };
  let bar;
  await until(
    () =>
      (bar = BrowserWindow.getAllWindows().find(
        (w) =>
          w.webContents.getURL().endsWith("bar.html") &&
          !w.webContents.isLoading(),
      )),
    "bar",
  );
  const run = (code) => bar.webContents.executeJavaScript(code, true);
  const check = (code) => until(() => run(code), code);
  await check("prefs?.configured && prefs.provider==='custom'");
  const send = (value) =>
    run(
      "closeSettings();closeSheet();show('idle');input.value=" +
        JSON.stringify(value) +
        ';$("command").requestSubmit()',
    );
  await exercise({ driver, Guard, bar, run, send, check, until, thinking });
}
const { app } = require("electron");
setTimeout(() => app.exit(2), 30000).unref();
main().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
