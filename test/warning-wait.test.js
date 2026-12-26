const test = require("node:test");
const assert = require("node:assert/strict");
const { CustomGateway } = require("../app/vercel");

const prompt = "Monitor this export and report errors.";
const wait = { action: "wait", effect: "none" };
const tool = (steps) => ({
  id: "watch",
  function: { name: "desktop", arguments: JSON.stringify({ steps }) },
});

// Count only the picture in the serialized POST, not the renderer wake-up.
async function replay({
  enabled = true,
  steps = [wait],
  change = 430,
  afterRead,
  current = () => true,
  extra = false,
} = {}) {
  let now = 0,
    watch,
    result,
    acts = 0;
  const sent = [];
  const client = new CustomGateway(
    "",
    {
      baseUrl: "https://gateway.example.com/v1",
      model: "sample",
      preferences: "",
      arm() {},
      status() {},
      cancel() {},
      warningWatch: enabled
        ? (text, signal) => {
            const { warningWatch } = require("../app/warning-wait");
            return (watch = warningWatch(text, {
              signal,
              current,
            }));
          }
        : undefined,
      frame() {
        const picture =
          now >= change && now < change + 120 ? "warning" : "page";
        if (now) afterRead?.(client);
        return picture;
      },
      async act() {
        acts++;
        if (!watch) now += 400;
        else
          await watch.wait(
            async () => {
              now = change;
              return "changed";
            },
            (ms) => {
              now += ms;
            },
          );
      },
      done(text) {
        result = text;
      },
      error(text) {
        result = text;
      },
    },
    async (_, { body }) => {
      const images = JSON.parse(body).messages.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content
              .filter((c) => c.type === "image_url")
              .map((c) => c.image_url.url)
          : [],
      );
      sent.push([now, ...images]);
      now += 280;
      const calls = [tool(steps)];
      if (extra) calls.push({ ...tool([wait]), id: "second" });
      const message =
        sent.length === 1 ? { tool_calls: calls } : { content: "Done" };
      return Response.json({ choices: [{ message }] });
    },
  );
  try {
    await client.ask(prompt);
  } finally {
    client.close();
  }
  return { sent, result, acts };
}
test("a 120 ms warning between reads reaches the gateway without an extra POST", async () => {
  const baseline = await replay({ enabled: false });
  assert.deepEqual(baseline.sent, [
    [0, "page"],
    [680, "page"],
  ]);
  const early = await replay();
  assert.deepEqual(early.sent, [
    [0, "page"],
    [430, "warning"],
  ]);
  assert.equal(early.result, "Done");
});

const { warningTask, warningWatch } = require("../app/warning-wait");
const { warningChange } = require("../app/screen-sample");

test("only explicit warning requests, never instructions to take action", () => {
  for (const s of [
    prompt,
    "Watch my export and report any warnings",
    "帮我盯着导出进度，如果有报错就告诉我",
  ])
    assert.equal(warningTask(s), true);
  for (const s of [
    undefined,
    "monitor this export",
    "Don't " + prompt,
    prompt + " Retry it.",
    "帮我盯着导出进度，如果有报错就告诉我然后点继续",
    "Monitor this export and report errors\nopen browser",
    "warn".repeat(500),
  ])
    assert.equal(warningTask(s), false);
});
test("a watch rejects mixed, parallel, decorated and active calls before dispatch", async () => {
  for (const options of [
    { steps: [{ action: "click", effect: "none", x: 10, y: 10 }] },
    { steps: [wait, wait] },
    { steps: [{ ...wait, text: "again" }] },
    { extra: true },
  ]) {
    const { acts, result, sent } = await replay(options);
    assert.equal(acts, 0);
    assert.equal(result, "Unsupported action");
    assert.equal(sent.length, 1);
  }
});
test("stop or a new target while reading the new image prevents another POST", async () => {
  let same = true;
  const changed = await replay({
    current: () => same,
    afterRead: () => (same = false),
  });
  assert.equal(changed.sent.length, 1);
  assert.match(changed.result, /target changed/);
  const stopped = await replay({ afterRead: (client) => client.interrupt() });
  assert.equal(stopped.sent.length, 1);
  assert.equal(stopped.result, undefined);
});
test("one normal advance per turn without a recovery hook", async () => {
  const controller = new AbortController();
  const watch = warningWatch(prompt, {
    signal: controller.signal,
    current: () => true,
    now: () => 0,
  });
  const delays = [];
  const delay = (ms) => delays.push(ms);
  await watch.wait(null, delay);
  await watch.wait(async () => "changed", delay);
  await watch.wait(assert.fail, delay);
  assert.deepEqual(delays, [400, 400]);
});
test("no early wake on quiet, cancellation or stale IPC", async () => {
  const controller = new AbortController();
  let same = true;
  const watch = warningWatch(prompt, {
    signal: controller.signal,
    current: () => same,
  });
  const delays = [];
  await watch.wait(
    async () => "quiet",
    (ms) => delays.push(ms),
  );
  assert.equal(delays.length, 1);
  assert.ok(delays[0] > 0 && delays[0] <= 400);
  await assert.rejects(
    watch.wait(async () => true, assert.fail),
    /target changed/,
  );
  await assert.rejects(
    watch.wait(async () => {
      same = false;
      return "changed";
    }, assert.fail),
    /target changed/,
  );
  same = true;
  await assert.rejects(
    watch.wait(async () => {
      controller.abort();
      return "changed";
    }, assert.fail),
    { name: "AbortError" },
  );
  await assert.rejects(watch.wait(assert.fail, assert.fail), {
    name: "AbortError",
  });
});
test("local timing hint ignores a thin line, clock, repaint, progress and broad redraw", () => {
  const width = 480;
  const white = new Uint8ClampedArray(width * 270 * 4).fill(255);
  const patch = (frame, x, y, w, h, rgb) => {
    const out = frame.slice();
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) out.set(rgb, 4 * ((j + y) * width + x + i));
    return out;
  };
  const blue = [25, 60, 210],
    ink = [30, 30, 30];
  for (const [w, h, color, expected] of [
    [1, 40, blue, false],
    [24, 4, ink, false],
    [3, 3, blue, true],
    [3, 3, [140, 145, 160], false],
    [32, 8, blue, true],
    [3, 3, [180, 28, 10], true],
    [80, 12, ink, true],
    [460, 200, blue, false],
    [3, 3, [255, 190, 0], true],
  ]) {
    assert.equal(
      warningChange(white, patch(white, 0, 0, w, h, color), width),
      expected,
    );
  }
  const amber = [240, 150, 0];
  const bar = patch(white, 20, 50, 30, 8, amber);
  assert.equal(warningChange(bar, bar, width), false);
  assert.equal(
    warningChange(bar, patch(bar, 50, 50, 3, 8, amber), width),
    false,
  );
  assert.equal(
    warningChange(bar, patch(bar, 478, 268, 2, 2, amber), width),
    true,
  );
});

// Replay the two lost warm-icon cases against the same arrival times.
// A second request to wait is required. A finished answer never gets polled.
for (const [arrival, first, last] of [
  [442, 612, 786],
  [418, 652, 816],
]) {
  test(
    "a new warning after an icon reaches the next wait at " + arrival,
    async () => {
      let now = 280,
        checks = 0;
      const watch = warningWatch(prompt, {
        signal: new AbortController().signal,
        current: () => true,
        now: () => now,
      });
      const delay = (ms) => {
        now += ms;
      };
      await watch.wait(async () => {
        now = arrival - 25;
        return "changed";
      }, delay);
      now = arrival + 280;
      const once = async () => {
        checks++;
        return now >= first && now < last ? "changed" : "quiet";
      };
      await watch.wait(assert.fail, delay, once);
      assert.equal(checks, 1);
      assert.ok(now >= first && now < last);
      const end = now;
      await watch.wait(assert.fail, delay, assert.fail);
      assert.equal(now, end + 400);
    },
  );
}
test("a quiet recovery, slow reply, or stop cannot grant an extra wake", async () => {
  for (const outcome of ["quiet", "slow", "cancel", "target"]) {
    let now = 0,
      same = true;
    const abort = new AbortController();
    const watch = warningWatch(prompt, {
      signal: abort.signal,
      current: () => same,
      now: () => now,
    });
    const delay = (ms) => {
      now += ms;
      if (outcome === "cancel") abort.abort();
      if (outcome === "target") same = false;
    };
    await watch.wait(async () => {
      now = 120;
      return "changed";
    }, delay);
    now = outcome === "slow" ? 820 : 260;
    const started = now;
    const pending = watch.wait(
      assert.fail,
      delay,
      outcome === "quiet"
        ? async () => {
            assert.equal(now, 400);
            return "quiet";
          }
        : assert.fail,
    );
    if (outcome === "target" || outcome === "cancel")
      await assert.rejects(pending, /target changed|aborted/);
    else {
      await pending;
      assert.equal(now, started + 400);
    }
  }
});

test("a late advance does not reserve a recovery, and an expired comparison fails closed", async () => {
  for (const elapsed of [88, 325]) {
    let now = 0;
    const event = new AbortController();
    const watch = warningWatch(prompt, {
      signal: event.signal,
      current: () => true,
      now: () => now,
    });
    await watch.wait(async () => {
      now += elapsed;
      return "changed";
    }, assert.fail);
    assert.equal(watch.needsReference, elapsed === 88);
    now = 415;
    if (elapsed === 88)
      await assert.rejects(
        watch.wait(assert.fail, assert.fail, async () => {
          event.abort();
          return "changed";
        }),
        { name: "AbortError" },
      );
    else
      await watch.wait(assert.fail, (ms) => assert.equal(ms, 400), assert.fail);
    assert.equal(watch.needsReference, false);
  }
});

test("a slow gateway keeps the original wait when an early icon would displace a late warning", async () => {
  let now = 0;
  const watch = warningWatch(prompt, {
    signal: new AbortController().signal,
    current: () => true,
    now: () => now,
  });
  watch.sent();
  now = 385;
  watch.validate([wait], 0);
  await watch.wait(assert.fail, (ms) => (now += ms), assert.fail);
  assert.equal(now, 785);
  assert.ok(now >= 715 && now < 885);
  watch.sent();
  now += 170;
  watch.validate([wait], 0);
  await watch.wait(async () => {
    now += 100;
    return "changed";
  }, assert.fail);
  assert.equal(now, 1055);
});

test("a downscaled progress edge may blend the foreground with the old background", () => {
  const width = 384;
  const before = new Uint8ClampedArray(width * 216 * 4).fill(255);
  const fill = (image, x, cols, rgb) => {
    for (let y = 40; y < 44; y++)
      for (let i = x; i < x + cols; i++) image.set(rgb, 4 * (y * width + i));
  };
  const navy = [0, 0, 128];
  fill(before, 30, 60, navy);
  const after = before.slice();
  fill(after, 90, 1, navy);
  fill(after, 91, 1, [92, 92, 174]);
  assert.equal(warningChange(before, after, width), false);
  fill(after, 91, 2, [110, 55, 200]);
  assert.equal(warningChange(before, after, width), true);
});

test("keep a comparison across a single slow reply, but cap the cost on a slow connection", async () => {
  let now = 0;
  const watch = warningWatch(prompt, {
    current: () => true,
    signal: new AbortController().signal,
    now: () => now,
  });
  for (const keep of [true, false]) {
    watch.sent();
    now += 620;
    watch.validate([wait], 0);
    watch.validate([wait]);
    const start = now;
    await watch.wait(assert.fail, (ms) => (now += ms));
    assert.equal(now - start, 400);
    assert.equal(watch.needsReference, keep);
    assert.equal(watch.followUp, keep ? "warning-reference" : "warning-last");
  }
});

function swatch(width, height, background, patches) {
  const pixels = new Uint8ClampedArray(4 * width * height).fill(background);
  for (const [x, y, w, h, rgb] of patches)
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) pixels.set(rgb, 4 * (j * width + i));
  return pixels;
}

test("a compact high-contrast gray notice is not a clock, a caret or a faint repaint", () => {
  const width = 384,
    ink = [87, 95, 99],
    paper = [233, 233, 235];
  for (const [background, patches, expected] of [
    [255, [[57, 139, 3, 3, ink]], true],
    [21, [[111, 58, 4, 4, paper]], true],
    [255, [[57, 139, 3, 3, [155, 155, 155]]], false],
    [255, [[88, 34, 2, 12, ink]], false],
    [
      255,
      [
        [327, 187, 2, 4, ink],
        [332, 187, 2, 4, ink],
        [337, 187, 2, 4, ink],
      ],
      false,
    ],
    [
      255,
      [
        [10, 20, 3, 3, ink],
        [15, 20, 3, 3, ink],
      ],
      false,
    ],
  ])
    assert.equal(
      warningChange(
        swatch(width, 216, background, []),
        swatch(width, 216, background, patches),
        width,
      ),
      expected,
    );
});

test("an isolated toolbar patch can yield to a later notice without masking the next change", () => {
  const draw = (patches) => swatch(384, 216, 255, patches);
  const icon = [80, 27, 4, 4, [0, 138, 255]];
  const appeared = draw([icon]),
    blank = draw([]),
    notice = draw([icon, [188, 112, 3, 3, [88, 90, 91]]]);
  let deferred = 0;
  assert.equal(
    warningChange(blank, appeared, 384, () => deferred++),
    false,
  );
  assert.equal(deferred, 1);
  assert.equal(warningChange(appeared, notice, 384), true);
  assert.equal(warningChange(blank, appeared, 384), true);
  assert.equal(
    warningChange(
      blank,
      draw([[20, 9, 56, 10, [150, 60, 20]]]),
      384,
      assert.fail,
    ),
    true,
  );
  assert.equal(
    warningChange(blank, draw([[100, 100, 4, 4, [0, 138, 255]]]), 384),
    true,
  );
});

test("word skipping respects offsets, ignores alpha and checks the full redraw veto", () => {
  const w = 384,
    h = 216;
  for (const offset of [0, 1, 4, 13]) {
    const image = () =>
      new Uint8ClampedArray(
        new ArrayBuffer(w * h * 4 + offset + 8),
        offset,
        w * h * 4,
      );
    const a = image(),
      b = image();
    for (let p = 3; p < b.length; p += 4) b[p] = 255;
    assert.equal(warningChange(a, b, w), false);
    for (const p of [w * h - 1, w * h - 2, w * h - w - 1, w * h - w - 2])
      b[4 * p] = 255;
    assert.equal(warningChange(a, b, w), true);
    const threshold = Math.floor((w * h) / 5);
    b.fill(200, 0, (threshold - 4) * 4);
    assert.equal(warningChange(a, b, w), true);
    b[(threshold - 4) * 4] = 255;
    assert.equal(warningChange(a, b, w), false);
  }
});

test("aligned and unaligned input agree for sparse patches, no change and redraws", () => {
  let seed = 138751;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const unaligned = (a) => {
    const out = new Uint8ClampedArray(a.length + 1).subarray(1);
    out.set(a);
    return out;
  };
  for (let r = 0; r < 1000; r++) {
    const w = 64 + (next() % 32),
      h = 48;
    const before = swatch(w, h, next() % 256, []),
      after = before.slice();
    for (let j = 0; j < r % 6; j++) {
      const x = next() % w,
        y = next() % h;
      const dx = 1 + (next() % (r % 9 === 0 ? w : 8)),
        dy = 1 + (next() % 10);
      const rgb = [next() % 256, next() % 256, next() % 256];
      for (let i = y; i < Math.min(y + dy, h); i++)
        for (let k = x; k < Math.min(x + dx, w); k++)
          after.set(rgb, 4 * (i * w + k));
    }
    function result(a, b) {
      let deferred = false;
      const changed = warningChange(a, b, w, () => (deferred = true));
      return [changed, deferred];
    }
    assert.deepEqual(
      result(before, after),
      result(unaligned(before), unaligned(after)),
    );
  }
});

test("moving a compact icon between screen heights does not change the timing decision", () => {
  const blank = swatch(384, 216, 255, []);
  for (const y of [0, 27, 33, 35, 36, 100, 178, 190, 210]) {
    const icon = swatch(384, 216, 255, [[80, y, 5, 5, [0, 138, 255]]]);
    let deferred = 0;
    assert.equal(
      warningChange(blank, icon, 384, () => deferred++),
      false,
    );
    assert.equal(deferred, 1);
    assert.equal(warningChange(blank, icon, 384), true);
  }
});
