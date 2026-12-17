import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const content = fs.readFileSync(new URL("../content/chatgpt.js", import.meta.url), "utf8");
const serviceWorker = fs.readFileSync(new URL("../background/service-worker.js", import.meta.url), "utf8");

function fixture({
  path = "/", editorAt = 0, shortText = "OK", newChatLabel = "New chat",
  draft = "", ignoreSubmit = false, keepGenerating = false, newChatDelay = 0,
  cancelAt = Infinity, noSubmitControl = false, noEnterShortcut = false, clearOnly = false, readyAt = 0,
} = {}) {
  let messageListener;
  let time = 0;
  let sent = 0;
  let entered = 0;
  let navigated = 0;
  let fakeSearchClicks = 0;
  let cancelled = false;
  let userCount = path === "/" ? 0 : 1;
  let answerCount = 0;
  let generating = false;
  let navAt = Infinity;
  const location = { hostname: "chatgpt.com", pathname: path, href: "https://chatgpt.com" + path };
  const logs = [];
  class HTMLElement {
    constructor(attrs = {}, cb = () => {}, visible = true) {
      this.attrs = attrs;
      this.cb = cb;
      this.visible = visible;
      this.isConnected = true;
      this.tagName = "BUTTON";
    }
    getBoundingClientRect() { return { width: this.visible ? 300 : 0, height: 35 }; }
    getAttribute(k) { return this.attrs[k] ?? null; }
    hasAttribute(k) { return k in this.attrs; }
    closest() { return null; }
    click() { this.cb(); }
    focus() {}
    dispatchEvent(e) { if (e.type === "keydown") this.cb(); }
    querySelectorAll() { return []; }
    scrollIntoView() {}
    matches() { return false; }
    cloneNode() { return this; }
  }
  class HTMLTextAreaElement extends HTMLElement {
    constructor() {
      super(noSubmitControl && !noEnterShortcut ? { "aria-keyshortcuts": "Enter" } : {}, () => { entered += 1; commit(); });
      this.tagName = "TEXTAREA";
      this.value = draft;
    }
    closest() { return form; }
  }
  class Event { constructor(type) { this.type = type; } }
  const editor = new HTMLTextAreaElement();
  const submit = new HTMLElement({ "data-testid": "send-button" }, () => { sent++; commit(); });
  const other = new HTMLElement({ "aria-label": "Search chats" }, () => fakeSearchClicks++);
  const mode = new HTMLElement({ "aria-label": "Instant" });
  const newChat = new HTMLElement({ "title": newChatLabel }, () => {
    navigated++;
    navAt = time + newChatDelay;
  });
  const out = new HTMLElement();
  out.innerText = shortText;
  const stop = new HTMLElement({ "data-testid": "stop-button", "aria-label": "Stop" });
  const form = new HTMLElement();
  form.querySelectorAll = (s) => {
    if (s === "button" && generating) return [stop];
    return (s === 'button[type="submit"]' || s === '[data-testid="send-button"]')
      && editor.value && !noSubmitControl ? [submit] : [];
  };
  function commit() {
    if (ignoreSubmit) return;
    editor.value = "";
    if (clearOnly) return;
    userCount = 1;
    location.pathname = "/c/fixture";
    location.href = "https://chatgpt.com/c/fixture";
    if (keepGenerating) generating = true;
    else answerCount = 1;
  }
  const document = {
    body: new HTMLElement(),
    get readyState() { return time >= readyAt ? "complete" : "loading"; },
    querySelectorAll(s) {
      if (s === "form[data-chatgpt-composer]") return [form];
      if (s === "#prompt-textarea" && time >= editorAt) return [editor];
      if (s === 'button, a, [role="button"]') return [mode, other, ...(newChatLabel ? [newChat] : [])];
      if (s === '[data-markdown-text-style="assistant-message"]' && answerCount) return [out];
      if (s === '[data-markdown-text-style="user-message"]' && userCount) return [out];
      return [];
    },
  };
  function tick(f, ms) {
    time += ms;
    if (time >= navAt) {
      navAt = Infinity;
      userCount = answerCount = 0;
      location.pathname = "/";
      location.href = "https://chatgpt.com/";
    }
    if (!cancelled && time >= cancelAt) {
      cancelled = true;
      messageListener({ type: "AI_AUTOCHAT_CANCEL_QUESTION" }, {}, () => {});
    }
    queueMicrotask(f);
  }
  vm.runInNewContext(content, {
    location, document, HTMLElement, HTMLTextAreaElement, Event, KeyboardEvent: Event,
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    Date: { now: () => time || 1 }, setTimeout: tick,
    chrome: { runtime: { sendMessage: async (log) => logs.push(log),
      onMessage: { addListener(fn) { messageListener = fn; } } } },
    console: { log() {}, error() {}, warn() {} },
  });
  function ask(question = "synthetic test only") {
    return new Promise((resolve, reject) => {
      if (!messageListener({ type: "CHATGPT_RUN_QUESTION", payload: { question, newChat: true } }, {}, resolve)) {
        reject(new Error("Content listener did not handle request"));
      }
    });
  }
  assert.equal(mode.getAttribute("aria-label"), "Instant");
  return { ask, logs, stats: () => ({ time, sent, entered, navigated, fakeSearchClicks, draft: editor.value }) };
}

test("ChatGPT: homepage can hydrate after 2s without a New chat button", async () => {
  const f = fixture({ editorAt: 2000, newChatLabel: "" });
  const r = await f.ask();
  assert.equal(r.ok, true);
  assert.equal(r.answer, "OK"); // A very short Instant answer must not take the full timeout.
  assert.equal(f.stats().sent, 1);
  assert.equal(f.stats().navigated, 0);
  assert.ok(f.stats().time < 10000);
});

test("ChatGPT: localized compact new-chat title and delayed route mount are handled", async () => {
  for (const newChatLabel of ["New Chat", "新建聊天", "新增對話"]) {
    const f = fixture({ path: "/c/old", newChatLabel, newChatDelay: 2500 });
    assert.equal((await f.ask()).ok, true);
    assert.equal(f.stats().navigated, 1);
    assert.equal(f.stats().fakeSearchClicks, 0);
  }
});

test("ChatGPT: second question gets a new conversation, not the first answer", async () => {
  const f = fixture();
  assert.equal((await f.ask("first")).ok, true);
  assert.equal((await f.ask("second")).ok, true);
  assert.equal(f.stats().navigated, 1);
  assert.equal(f.stats().sent, 2);
});

test("ChatGPT: branch errors have different stage codes", async () => {
  for (const [args, errorCode] of [
    [{ path: "/c/old", newChatLabel: "" }, "CHATGPT_NEW_CHAT_TIMEOUT"],
    [{ editorAt: Infinity }, "CHATGPT_COMPOSER_TIMEOUT"],
    [{ readyAt: Infinity }, "CHATGPT_PAGE_TIMEOUT"],
  ]) {
    const f = fixture(args);
    const r = await f.ask();
    assert.equal(r.errorCode, errorCode);
    assert.equal(f.stats().sent, 0);
    assert.equal(f.stats().fakeSearchClicks, 0);
    assert.match(r.error, /等待元素超时/);
  }
});

test("ChatGPT: protects a user's existing draft", async () => {
  const f = fixture({ draft: "unsent text" });
  assert.equal((await f.ask()).errorCode, "CHATGPT_DRAFT_PRESENT");
  assert.equal(f.stats().sent, 0);
  assert.equal(f.stats().draft, "unsent text");
});

test("ChatGPT: a send that is not confirmed isn't repeated or reported as a reply timeout", async () => {
  const f = fixture({ ignoreSubmit: true });
  assert.equal((await f.ask()).errorCode, "CHATGPT_SUBMIT_UNCONFIRMED");
  assert.equal(f.stats().sent, 1);
  assert.equal(f.stats().entered, 0);
  assert.ok(!f.logs.some(x => x.message === "消息已提交"));
});

test("ChatGPT: a declared, enabled composer Enter shortcut is used once when there is no send control", async () => {
  const f = fixture({ noSubmitControl: true });
  assert.equal((await f.ask()).ok, true);
  assert.equal(f.stats().sent, 0);
  assert.equal(f.stats().entered, 1);
});

test("ChatGPT: missing a usable send action preserves the draft and does not simulate unadvertised Enter", async () => {
  const f = fixture({ noSubmitControl: true, noEnterShortcut: true });
  assert.equal((await f.ask()).errorCode, "CHATGPT_SEND_NOT_READY");
  assert.equal(f.stats().entered, 0);
  assert.equal(f.stats().sent, 0);
  assert.equal(f.stats().draft, "synthetic test only");
});

test("ChatGPT: a disappearing draft without a new turn is not a confirmed send", async () => {
  const f = fixture({ clearOnly: true });
  assert.equal((await f.ask()).errorCode, "CHATGPT_SUBMIT_UNCONFIRMED");
  assert.equal(f.stats().sent, 1);
  assert.equal(f.stats().entered, 0);
});

test("ChatGPT: generation can be cancelled before or after send", async () => {
  const a = fixture({ editorAt: Infinity, cancelAt: 2000 });
  assert.equal((await a.ask()).errorCode, "CHATGPT_CANCELLED");
  assert.equal(a.stats().sent, 0);
  const b = fixture({ keepGenerating: true, cancelAt: 2000 });
  assert.equal((await b.ask()).errorCode, "CHATGPT_CANCELLED");
  assert.equal(b.stats().sent, 1);
  assert.ok(b.stats().time < 2500);
});

function bgFixture({ current, outcome, abortAfter, neverLoads = false, windowId } ) {
  const events = { requests: [], reloads: 0, created: 0, createWindow: null, injections: [], csv: [] };
  const logs = [];
  let persisted = { difyWorkflowEnabled: false };
  let now = 1000;
  const cb = { addListener() {}, removeListener() {} };
  const tabs = {
    onUpdated: cb, onRemoved: cb,
    query: async (options) => {
      assert.deepEqual(JSON.parse(JSON.stringify(options)), { active: true, ...(windowId === undefined
        ? { lastFocusedWindow: true } : { windowId }) });
      return current ? [current] : [];
    },
    get: async (id) => {
      if (neverLoads) throw new Error("No tab with id: " + id);
      return { id, status: "complete", url: "https://chatgpt.com/" };
    },
    update: async id => ({ id }),
    create: async ({ url, windowId }) => {
      assert.equal(url, "https://chatgpt.com/");
      events.created++;
      events.createWindow = windowId;
      return { id: 2 };
    },
    reload: async () => { events.reloads++; },
    sendMessage(id, message, options, cb) {
      if (message.type === "AI_AUTOCHAT_CANCEL_QUESTION") return Promise.resolve({ ok: true });
      events.requests.push({ id, message, options });
      const r = outcome(events.requests.length);
      if (abortAfter === events.requests.length) void ctx.worker.stopCurrentJob();
      if (r.lastError) {
        ctx.chrome.runtime.lastError = { message: r.lastError };
        cb();
        ctx.chrome.runtime.lastError = undefined;
      } else cb(r);
    },
  };
  class FakeDate extends Date { static now() { return now; } }
  const ctx = {
    appendLog: async row => { logs.push(row); }, getLogs: async () => logs,
    migrateBundledDifyApiKey: async () => {},
    Date: FakeDate, setTimeout: (f, d) => { now += d; queueMicrotask(f); },
    clearTimeout() {}, setInterval: () => 1, clearInterval() {}, URL,
    buildWorkflowExportJson: (results, site) => ({ results, site }),
    buildStubBrandReportCsv: () => "fake,csv", normalizeDifyApiBase: () => "",
    crypto: { randomUUID: () => "fixture-id" }, btoa, TextEncoder, Uint8Array, Blob,
    console: { error() {}, warn() {}, log() {} },
    chrome: {
      tabs,
      scripting: { executeScript: async x => { events.injections.push(x.target); } },
      downloads: { download: async v => { events.csv.push(v); return 1; } },
      storage: { local: {
        async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, persisted[k]])); },
        async set(value) { persisted = { ...persisted, ...value }; },
        async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete persisted[k]; },
      } },
      runtime: { onMessage: cb, onInstalled: cb }, alarms: { onAlarm: cb },
    },
  };
  const code = serviceWorker.replace(/^import [\s\S]*?;\r?\n/gm, "");
  vm.runInContext(code + "\nglobalThis.worker = { runChatGPTQueue, stopCurrentJob, getJobState, waitTabComplete };", vm.createContext(ctx));
  return { run: q => ctx.worker.runChatGPTQueue(q, windowId), stop: () => ctx.worker.stopCurrentJob(),
    waitTab: () => ctx.worker.waitTabComplete(1),
    getState: () => ctx.worker.getJobState(), events, logs, getPersisted: () => persisted };
}

const OK = { ok: true, answer: "offline test answer", citations: [], pageUrl: "https://chatgpt.com/c/test" };
test("Worker uses active normal homepage, main frame, and saves each question", async () => {
  const f = bgFixture({ current: { id: 1, url: "https://chatgpt.com/?model=instant" }, outcome: () => OK });
  const r = await f.run(["test one", "test two"]);
  assert.equal(r.ok, true);
  assert.equal(f.events.created, 0);
  assert.deepEqual(f.events.requests.map(x => x.options.frameId), [0, 0]);
  assert.deepEqual(f.events.requests.map(x => x.message.payload.index), [0, 1]);
  assert.equal(f.getPersisted().history[0].items.length, 2);
  assert.equal((await f.getState()).isActive, false);
});

test("Worker opens own ChatGPT home instead of reusing non-chat routes, old conversation, or pending navigation", async () => {
  for (const current of [
    { id: 1, url: "https://chatgpt.com/dots" },
    { id: 1, url: "https://chatgpt.com/c/user-chat" },
    { id: 1, url: "https://chatgpt.com/", pendingUrl: "https://chatgpt.com/dots" },
    { id: 1, url: "https://example.test/" },
  ]) {
    const f = bgFixture({ current, outcome: () => OK });
    assert.equal((await f.run(["test"])).ok, true);
    assert.equal(f.events.created, 1);
    assert.equal(f.events.requests[0].id, 2);
  }
});

test("Worker opens a new ChatGPT tab in the initiating browser window", async () => {
  const f = bgFixture({ windowId: 8, current: { id: 1, url: "https://example.test/" }, outcome: () => OK });
  assert.equal((await f.run(["test"])).ok, true);
  assert.equal(f.events.createWindow, 8);
});

test("Worker retries pre-send errors but never ambiguous submit/reply/connection failures", async () => {
  const retry = bgFixture({ outcome: (i) => i < 3
    ? { ok: false, error: "等待元素超时", errorCode: "CHATGPT_COMPOSER_TIMEOUT" } : OK });
  assert.equal((await retry.run(["test"])).ok, true);
  assert.equal(retry.events.reloads, 2);
  for (const r of [
    { ok: false, error: "等待条件超时", errorCode: "CHATGPT_ANSWER_TIMEOUT" },
    { ok: false, error: "尚未确认发送", errorCode: "CHATGPT_SUBMIT_UNCONFIRMED" },
    { lastError: "The message channel closed before a response was received." },
  ]) {
    const f = bgFixture({ outcome: () => r });
    assert.equal((await f.run(["test"])).ok, false);
    assert.equal(f.events.requests.length, 1);
    assert.equal(f.events.reloads, 0);
    assert.equal(f.getPersisted().runProgress.status, "error");
  }
});

test("Worker saves completed progress on second failure or cancellation and stops next requests", async () => {
  const failed = bgFixture({ outcome: i => i === 1 ? OK : { ok: false, error: "test failure" } });
  const r = await failed.run(["test 1", "test 2", "test 3"]);
  assert.equal(r.ok, false);
  assert.equal(r.completed, 1);
  assert.equal(failed.events.requests.length, 2);
  assert.equal(failed.getPersisted().lastRun.results.length, 1);
  assert.equal(failed.events.csv.length, 1);

  const aborted = bgFixture({ outcome: i => i === 1 ? OK : { ok: false, error: "采集已停止" }, abortAfter: 2 });
  const stopped = await aborted.run(["test 1", "test 2", "test 3"]);
  assert.equal(stopped.cancelled, true);
  assert.equal(aborted.events.requests.length, 2);
  assert.equal(aborted.getPersisted().lastRun.results.length, 1);
  assert.equal(aborted.events.csv.length, 1);
});

test("Worker reports a vanished tab instead of waiting forever for a navigation event", async () => {
  const f = bgFixture({ current: { id: 1, url: "https://chatgpt.com/" }, outcome: () => OK, neverLoads: true });
  await assert.rejects(() => f.waitTab(), /标签页已关闭/);
});
