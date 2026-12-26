// Opt in only for a complete typed task. Never infer a watch from screen
// text, model instructions, or a request to take an action on completion.
function warningTask(text) {
  if (typeof text !== "string" || text.length > 160) return false;
  const task = text.trim();
  return (
    /^(?:please )?(?:watch|monitor) (?:(?:the|this|my) )?export and report (?:any )?(?:warnings?|errors?)[.!]?$/i.test(
      task,
    ) ||
    /^(?:请)?(?:帮我)?(?:盯着|监控|观察)(?:这个)?导出(?:进度)?[，, ]?(?:如果)?(?:有|出现)(?:错误|报错|警告)(?:就|时)?(?:告诉我|通知我|提醒我)[。！!]?$/u.test(
      task,
    )
  );
}

function warningWatch(
  text,
  { signal, current, now = () => performance.now() },
) {
  if (!warningTask(text)) return;
  let used = false,
    recoverAt,
    sentAt,
    slowReplies = 0;
  function check() {
    signal.throwIfAborted();
    if (!current()) throw Error("Paused · The target changed. Ask again.");
  }
  return {
    check,
    sent() {
      check();
      sentAt = now();
    },
    get needsReference() {
      // A single slow response says little about the next one. Retain
      // one reference across it, then skip the draw on persistent lag.
      return (!used && slowReplies < 2) || recoverAt !== undefined;
    },
    get followUp() {
      if (!this.needsReference) return "warning-last";
      return slowReplies ? "warning-reference" : "warning-next";
    },
    validate(steps, extra) {
      check();
      // Leave roughly one frame and IPC overhead inside the 400 ms
      // window. A late gateway reply can make recovery impossible.
      // Validation runs again at dispatch, but time only the first call.
      if (sentAt !== undefined) {
        slowReplies = now() - sentAt >= 350 ? slowReplies + 1 : 0;
        sentAt = undefined;
      }
      const step = steps?.[0];
      if (
        extra ||
        steps?.length !== 1 ||
        step?.action !== "wait" ||
        step.effect !== "none" ||
        Object.keys(step).length !== 2
      )
        throw Error("Unsupported action");
    },
    // A status icon can take the early read. If the model asks to wait
    // again near the original deadline, allow one comparison against the
    // picture it just saw. Never start a request from a timer.
    async wait(probe, delay, recover) {
      check();
      const start = now(),
        deadline = start + 400;
      const due = recoverAt;
      recoverAt = undefined;
      let status = "quiet";
      if (probe && !used && !slowReplies) {
        status = await probe();
        check();
        if (status === "changed") {
          used = true;
          if (deadline - now() >= 120) recoverAt = deadline;
        }
      } else if (probe && recover && due !== undefined && start <= due + 160) {
        if (start < due) await delay(Math.ceil(due - start));
        check();
        if (now() <= due + 160) status = await recover();
        check();
      }
      if (status === "changed") return;
      if (status !== "quiet")
        throw Error("Paused · The target changed. Ask again.");
      const remaining = deadline - now();
      if (remaining > 0) await delay(Math.ceil(remaining));
      check();
    },
  };
}

module.exports = { warningTask, warningWatch };
