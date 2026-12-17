import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function answerFixture(platform, { responses = [], addAt = 0 } = {}) {
  let clock = 1;
  class HTMLElement {
    constructor(text, visible = true) { this.innerText = text; this.visible = visible; }
    getBoundingClientRect() { return { width: this.visible ? 300 : 0, height: 30 }; }
    querySelectorAll() { return []; }
    cloneNode() { return this; }
    closest() { return null; }
  }
  const current = responses.map(x => new HTMLElement(...(Array.isArray(x) ? x : [x])));
  const nodes = () => clock >= addAt ? current : [];
  const root = new HTMLElement("This ordinary page text is not an AI answer and must never be reported.");
  root.querySelectorAll = (s) => s === ".prose" ? nodes() : [];
  const document = {
    body: root,
    querySelectorAll: (s) => s === "model-response" ? nodes() : [],
    querySelector: (s) => s === "main" ? root : null,
  };
  const content = fs.readFileSync(new URL("../content/" + platform + ".js", import.meta.url), "utf8");
  const ctx = {
    HTMLElement, HTMLButtonElement: HTMLElement,
    document, location: { href: "https://fixture.invalid/" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    Date: { now: () => clock },
    setTimeout: (fn, ms) => { clock += ms; queueMicrotask(fn); },
    chrome: { runtime: { sendMessage: async () => {}, onMessage: { addListener() {} } } },
    console: { log() {}, error() {}, warn() {} },
  };
  // Expose the existing test seam at runtime only. Production content script remains an IIFE.
  vm.runInNewContext(content.replace(/\}\)\(\);\s*$/, "globalThis.collectAnswer = waitForAnswerStable;\n})();"), ctx);
  return { collectAnswer: ctx.collectAnswer, clock: () => clock };
}

test("Gemini does not report ordinary page text or an old answer as a new answer", async () => {
  for (const args of [
    { responses: [] },
    { responses: ["An old answer left in the previous rendered conversation"] },
  ]) {
    const f = answerFixture("gemini", args);
    await assert.rejects(() => f.collectAnswer("fixture no-reply", args.responses.length), /等待.*回复|等待.*回答/);
  }
});

for (const platform of ["gemini", "perplexity"]) {
  test(platform + " accepts a new short reply without waiting for the entire timeout", async () => {
    const f = answerFixture(platform, { responses: ["OK"], addAt: 1200 });
    const r = await f.collectAnswer("fixture short-answer", 0);
    assert.equal(r.text, "OK");
    assert.ok(f.clock() < 10000, "Short answer took " + f.clock() + "ms");
  });
}
