import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chatFixture, geminiFixture, perplexityFixture, googleFixture } from "./browser-fixtures.mjs";
import { BRAND_REPORT_CSV_HEADERS, parseBrandReportCsvToResults } from "../lib/brand-report-csv.js";
import * as XLSX from "../vendor/xlsx.mjs";

// Uses only a NEW profile. Do not point the harness at a normal signed-in browser.
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = fileURLToPath(new URL("..", import.meta.url));
const variant = process.env.EXTENSION_VARIANT || ".";
assert.ok([".", "extension"].includes(variant));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ai-autochat-offline-smoke-"));
const installed = path.join(tmp, "extension");
const profile = path.join(tmp, "profile");
const downloadDir = path.join(tmp, "downloads");
const requests = [];
let failWorkflow = false;
const currentDifyById = new Map();
const quote = (x) => '"' + String(x).replaceAll('"', '""') + '"';

function sendJson(res, code, data) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}
const server = http.createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, "Bearer offline-fixture-key");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (req.url === "/v1/files/upload") {
      const uploaded = await new Response(bytes, { headers: { "Content-Type": req.headers["content-type"] } }).formData();
      assert.equal(uploaded.get("user"), "offline-test-user");
      const data = JSON.parse(await uploaded.get("file").text());
      assert.ok(data.results.length);
      assert.ok(data.results.every(x => x.answer && (x.question.includes("fixture") || x.question === "no-reply")));
      const uploadId = "offline-" + requests.length;
      requests.push({ upload: data, uploadId });
      currentDifyById.set(uploadId, data);
      sendJson(res, 200, { id: uploadId });
    } else if (req.url === "/v1/workflows/run") {
      const input = JSON.parse(bytes.toString("utf8"));
      assert.equal(input.user, "offline-test-user");
      assert.equal(input.inputs.target_brands, "Fixture Brand");
      assert.equal(input.inputs.export_file.transfer_method, "local_file");
      assert.equal(input.inputs.export_file.type, "custom");
      const uploaded = currentDifyById.get(input.inputs.export_file.upload_file_id);
      assert.ok(uploaded);
      requests.push({ workflow: uploaded.site });
      if (failWorkflow) {
        sendJson(res, 422, { message: "Offline test asks to produce placeholder", code: "offline_expected_error" });
        return;
      }
      const csv = BRAND_REPORT_CSV_HEADERS.join(",") + "\n" + uploaded.results.map(x =>
        [x.question, "", x.site, "Yes", "1", "Fixture Brand", "100%", "Neutral", "fake result", x.answer,
          x.citations.join("\n"), x.pageUrl, x.capturedAt].map(quote).join(",")
      ).join("\n") + "\n";
      sendJson(res, 200, { data: { status: "succeeded", outputs: { csv_report: csv } } });
    } else {
      sendJson(res, 404, { message: "Unexpected local path" });
    }
  } catch (error) {
    sendJson(res, 500, { message: "Offline test verifier: " + error.message });
  }
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const fakeBase = "http://127.0.0.1:" + server.address().port;

async function makeTestCopy() {
  const src = path.join(root, variant);
  for (const name of ["manifest.json", "content", "popup", "background", "lib", "vendor"]) {
    await fs.cp(path.join(src, name), path.join(installed, name), { recursive: true });
  }
  const manifest = JSON.parse(await fs.readFile(path.join(installed, "manifest.json"), "utf8"));
  // The test-only replacement cannot send to the bundled endpoint or use its credentials.
  manifest.host_permissions = manifest.host_permissions.filter(url => !url.includes("dify."));
  manifest.host_permissions.push("http://127.0.0.1/*");
  await fs.writeFile(path.join(installed, "manifest.json"), JSON.stringify(manifest));
  for (const name of ["popup/popup.js", "lib/dify-settings.js"]) {
    const file = path.join(installed, name);
    const text = (await fs.readFile(file, "utf8"))
      .replace(/https:\/\/dify\.[^"'\/\s]+/g, fakeBase)
      .replace(/(["'])app-[A-Za-z0-9_-]+\1/g, '"offline-fixture-key"');
    await fs.writeFile(file, text);
  }
  await fs.mkdir(downloadDir);
  await fs.mkdir(path.join(profile, "Default"), { recursive: true });
  await fs.writeFile(path.join(profile, "Default", "Preferences"), JSON.stringify({
    download: { default_directory: downloadDir, prompt_for_download: false },
  }));
}

let context;
const checked = [];
let popup;
let staleCount = 0;
let forceChatFirstFailure = false;
let chatRequestCount = 0;

async function expectEventually(get, predicate, label, timeout = 45000) {
  const end = Date.now() + timeout;
  let value;
  while (Date.now() < end) {
    value = await get();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  const details = Array.isArray(value) && value.every(x => x.filename)
    ? value.map(x => ({ id: x.id, name: path.basename(x.filename), mime: x.mime }))
    : value;
  throw new Error(label + ": " + JSON.stringify(details));
}
const readStorage = (...keys) => popup.evaluate((k) => chrome.storage.local.get(k), keys);
const runtime = (msg) => popup.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const completedDownloads = () => popup.evaluate(() => chrome.downloads.search({ state: "complete" }));
const stage = (s) => {
  checked.push(s);
  console.log("PASS", s);
};
async function changeInput(id, value) {
  await popup.locator("#" + id).fill(value);
  await popup.locator("#" + id).evaluate(e => e.dispatchEvent(new Event("change", { bubbles: true })));
}
async function setDify(enabled) {
  await popup.locator("#tabRun").click();
  await popup.locator("#difyWorkflowEnabled").setChecked(enabled);
  await changeInput("difyTargetBrands", "Fixture Brand");
  await expectEventually(() => readStorage("difyWorkflowEnabled"), r => r.difyWorkflowEnabled === enabled, "Dify preference persisted");
}
async function select(platforms) {
  for (const [id, label] of [["pickGemini", "gemini"], ["pickChatgpt", "chatgpt"], ["pickPerplexity", "perplexity"]]) {
    await popup.locator("#" + id).setChecked(platforms.includes(label));
  }
}
async function runUi(platforms, questions, keepFront = null) {
  await popup.locator("#tabRun").click();
  await select(platforms);
  await popup.locator("#questions").fill(questions.join("\n"));
  if (keepFront) await keepFront.bringToFront();
  else await popup.bringToFront();
  const previous = await readStorage("runProgress");
  const previousTime = previous.runProgress?.updatedAt;
  await popup.locator("#runSelected").evaluate(el => el.click());
  await expectEventually(() => runtime({ type: "GET_JOB_STATE" }), r =>
    r.isActive || (r.runProgress?.updatedAt && r.runProgress.updatedAt !== previousTime), "Run starts");
}
async function waitDone(timeout) {
  return expectEventually(() => runtime({ type: "GET_JOB_STATE" }), r =>
    !r.isActive && ["done", "error"].includes(r.runProgress?.status), "Run reaches terminal state", timeout);
}
async function getDownload(previous, pattern) {
  const item = await expectEventually(completedDownloads,
    a => a.some(x => x.id > previous && pattern.test(x.filename)), "Browser downloaded " + pattern);
  const x = item.filter(x => x.id > previous && pattern.test(x.filename)).sort((a, b) => b.id - a.id)[0];
  assert.ok(x.filename.startsWith(downloadDir + path.sep));
  return x;
}
async function lastDownloadId() {
  return Math.max(0, ...(await completedDownloads()).map(x => x.id));
}

async function verifyColdStart() {
  await setDify(false);
  const start = await context.newPage();
  await start.goto("https://fixture.invalid/extension-start");
  const countChatTabs = () => context.pages().filter(p => p.url().startsWith("https://chatgpt.com/")).length;
  assert.equal(countChatTabs(), 0, "a true cold launch has no ChatGPT tabs");
  await runUi(["chatgpt"], ["fixture cold question one", "fixture cold question two"], start);
  const terminal = await waitDone(55000);
  const opened = context.pages().filter(p => p.url().startsWith("https://chatgpt.com/"));
  const observed = await Promise.all(opened.map(p => p.evaluate(() => ({
    mode: window.fixture?.mode,
    draft: document.querySelector('[role="textbox"]')?.textContent?.trim(),
    canSend: document.querySelector("#visible-blue-arrow")
      ? !document.querySelector("#visible-blue-arrow").disabled : null,
    enterEvents: window.fixture?.enterEvents,
    sendClicks: window.fixture?.sendClicks,
    preHydrationClicks: window.fixture?.preHydrationClicks,
    submits: window.fixture?.submits,
  }))));
  console.log("Cold start synthetic observed", JSON.stringify(observed));
  assert.equal(terminal.runProgress.status, "done", terminal.runProgress.message);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].mode, "Instant");
  assert.deepEqual(observed[0].submits, ["fixture cold question one", "fixture cold question two"]);
  assert.equal(observed[0].sendClicks, 2);
  assert.equal(observed[0].enterEvents, 0);
  assert.equal(observed[0].preHydrationClicks, 0);
  stage("Cold Instant launch from an unrelated website: zero existing ChatGPT tabs, two queries, one confirmed click each");

  const home = await context.newPage();
  await home.goto("https://chatgpt.com/?draft=fixture-keep-home");
  const old = await context.newPage();
  await old.goto("https://chatgpt.com/c/keep-old-fixture?draft=fixture-keep-old");
  await expectEventually(() => home.locator('[role="textbox"]').textContent(),
    text => text === "fixture-keep-home", "Existing homepage draft loaded");
  await expectEventually(() => old.locator('[role="textbox"]').textContent(),
    text => text === "fixture-keep-old", "Existing conversation draft loaded");

  const otherWindowUrl = "https://chatgpt.com/?draft=fixture-keep-second-window";
  const originWindow = await popup.evaluate(async () => (await chrome.windows.getCurrent()).id);
  const beforeNewWindow = new Set(context.pages());
  const secondWindow = await popup.evaluate(() => chrome.windows.create({ url: "about:blank", focused: false }));
  assert.notEqual(secondWindow.id, originWindow);
  const secondPage = await expectEventually(() => context.pages(),
    pages => pages.some(p => !beforeNewWindow.has(p)), "Other browser window created")
    .then(pages => pages.find(p => !beforeNewWindow.has(p)));
  // Attach Playwright before navigation so the first request is fulfilled by
  // our offline route even when Chrome has just created another window.
  await secondPage.goto(otherWindowUrl);
  await expectEventually(() => secondPage.locator('[role="textbox"]').textContent(),
    text => text === "fixture-keep-second-window", "Second window draft loaded");

  // Preserve an actual starting non-ChatGPT tab in the sidebar window, then
  // deliberately shift global focus to the other window before the click.
  await start.bringToFront();
  const countBefore = countChatTabs();
  const allBefore = new Set(context.pages());
  await runUi(["chatgpt"], ["fixture other window does not steal job"], secondPage);
  const doneInOrigin = await waitDone(45000);
  assert.equal(doneInOrigin.runProgress.status, "done", doneInOrigin.runProgress.message);
  const newPages = context.pages().filter(p => !allBefore.has(p) && p.url().startsWith("https://chatgpt.com/"));
  assert.equal(countChatTabs(), countBefore + 1, "a separate ChatGPT tab was opened");
  assert.equal(newPages.length, 1);
  const newTabInfo = await popup.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({ url: "https://chatgpt.com/*" });
    return tabs.filter(t => t.url === url).map(t => ({ windowId: t.windowId, active: t.active }));
  }, newPages[0].url());
  assert.ok(newTabInfo.some(x => x.windowId === originWindow && x.active), JSON.stringify(newTabInfo));
  for (const [kept, draft] of [[home, "fixture-keep-home"], [old, "fixture-keep-old"], [secondPage, "fixture-keep-second-window"]]) {
    assert.equal(await kept.locator('[role="textbox"]').textContent(), draft);
    assert.equal(await kept.evaluate(() => window.fixture.sendClicks), 0);
  }
  assert.ok(old.url().includes("/c/keep-old-fixture"));
  assert.equal((await readStorage("lastRun")).lastRun.results[0].question, "fixture other window does not steal job");
  stage("Starting window is respected across a focus change; two windows and three existing ChatGPT drafts untouched");
}

async function verifyReleaseCredentialSettings() {
  await popup.locator("#tabSettings").click();
  assert.equal(await popup.locator("#difyApiKey").inputValue(), "");
  const first = await readStorage("difyApiKey", "difyApiKeyRevision");
  assert.equal(first.difyApiKey, undefined, "install must not seed a key");
  assert.equal(first.difyApiKeyRevision, undefined);

  await popup.locator("#tabRun").click();
  assert.equal(await popup.locator("#difyWorkflowEnabled").isChecked(), false);
  await setDify(true);
  await select(["chatgpt"]);
  await popup.locator("#questions").fill("fixture must not submit without a Dify key when enabled");
  await popup.locator("#runSelected").click();
  await expectEventually(() => popup.locator("#status").textContent(),
    s => /自己的 Dify API Key/.test(s), "UI explains a missing credential");
  assert.equal((await runtime({ type: "GET_JOB_STATE" })).isActive, false);
  assert.equal(requests.length, 0);
  assert.ok(!context.pages().some(p => p.url().startsWith("https://chatgpt.com/")));
  stage("Fresh install has no bundled Dify key; local-only by default; an explicit Dify run without a key is stopped");

  // A pre-existing, user-entered key and even an old migration marker
  // must survive opening the UI for the first time after the upgrade.
  await popup.evaluate(() => chrome.storage.local.set({
    difyApiKey: "offline-user-owned-key", difyApiKeyRevision: 0, difyWorkflowEnabled: false,
  }));
  await popup.reload();
  await popup.locator("#tabSettings").click();
  await expectEventually(() => popup.locator("#difyApiKey").inputValue(),
    key => key === "offline-user-owned-key", "Saved user key survived the upgrade");
  const after = await readStorage("difyApiKey", "difyApiKeyRevision", "difyWorkflowEnabled");
  assert.equal(after.difyApiKey, "offline-user-owned-key");
  assert.equal(after.difyApiKeyRevision, 0);
  assert.equal(after.difyWorkflowEnabled, false);
  stage("Opening the updated popup preserves an already configured API key and preference");
}

async function verifyGoogle() {
  await setDify(false);
  for (const type of ["RUN_GOOGLE_AIO", "RUN_GOOGLE_AIMODE"]) {
    const result = await runtime({ type, questions: ["fixture google"] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.results[0].answer, /sufficiently long offline answer/);
  }
  stage("Google Overview and AI Mode worker entry points capture real fixture DOM");
}

async function verifyOtherStops() {
  await setDify(false);
  for (const platform of ["gemini", "perplexity", "gemini"]) {
    const question = "fixture no-reply " + platform + " " + Date.now();
    await runUi([platform], [question, "fixture not sent after stop"]);
    const submitted = () => Promise.all(context.pages().map(page =>
      page.evaluate(q => window.fixture?.submits?.includes(q) || false, question).catch(() => false)
    ));
    await expectEventually(submitted, hits => hits.includes(true), platform + " submitted local fixture prompt");
    const stop = popup.locator("#stopJob");
    assert.equal(await stop.isEnabled(), true, platform + ": Stop must be active after a previous cancellation");
    await stop.evaluate(e => e.click());
    const terminal = await waitDone(10000);
    assert.match(terminal.runProgress.message, /已停止/);
  }
  stage("Repeated Gemini → Perplexity → Gemini cancellation: Stop stays enabled and no next question is sent");
}

try {
  await makeTestCopy();
  context = await chromium.launchPersistentContext(profile, {
    ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : { channel: "chromium" }),
    headless: true, acceptDownloads: true, downloadsPath: downloadDir,
    args: [
      "--disable-extensions-except=" + installed, "--load-extension=" + installed,
      "--disable-background-networking", "--no-first-run",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
  });
  context.setDefaultTimeout(10000);
  await context.route("https://**/*", async (route) => {
    const url = new URL(route.request().url());
    let body;
    if (url.hostname === "chatgpt.com") {
      if (url.pathname === "/dots") {
        staleCount++;
        body = "<title>Unrelated ChatGPT route fixture</title><p>This is not a chat.</p>";
      } else {
        chatRequestCount++;
        const cold = forceChatFirstFailure;
        if (cold) forceChatFirstFailure = false;
        body = chatFixture({
          cold, delay: url.searchParams.get("fixture") === "delay" ? 2300 : 0,
          ariaSend: process.env.SMOKE_SCOPE === "cold",
          bindDelay: process.env.SMOKE_SCOPE === "cold" ? 700 : 0,
          draft: url.searchParams.get("draft") || "",
        });
      }
    } else if (url.hostname === "fixture.invalid") body = "<title>Offline unrelated starting website</title><p>Not an AI chat.</p>";
    else if (url.hostname === "gemini.google.com") body = geminiFixture();
    else if (url.hostname === "www.perplexity.ai") body = perplexityFixture();
    else if (url.hostname === "www.google.com" && url.pathname === "/search") {
      body = googleFixture(url.searchParams.get("udm") === "50" ? "aimode" : "aio");
    } else { await route.abort(); return; }
    await route.fulfill({ status: 200, contentType: "text/html", body });
  });
  let sw = context.serviceWorkers()[0];
  if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 14000 });
  const ext = new URL(sw.url()).host;
  popup = await context.newPage();
  // Playwright's default allowAndName replaces native filenames with opaque IDs.
  // In this disposable browser only, retain names for extension download tests.
  const devtools = await context.newCDPSession(popup);
  await devtools.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir });
  await devtools.detach();
  await popup.goto("chrome-extension://" + ext + "/popup/popup.html");
  await popup.waitForFunction(() => typeof chrome.storage?.local?.get === "function");
  if (process.env.VERIFY_RELEASE_CREDENTIALS === "1" || process.env.SMOKE_SCOPE === "release-config") {
    await verifyReleaseCredentialSettings();
  }
  await popup.locator("#tabSettings").click();
  await changeInput("difyBaseUrl", fakeBase);
  await changeInput("difyApiKey", "offline-fixture-key");
  await changeInput("difyApiUser", "offline-test-user");
  const settings = await expectEventually(() => readStorage("difyBaseUrl", "difyApiUser"),
    x => x.difyBaseUrl === fakeBase && x.difyApiUser === "offline-test-user", "Settings saved");
  assert.equal(settings.difyBaseUrl, fakeBase);
  await popup.reload();
  await popup.locator("#tabSettings").click();
  await expectEventually(() => popup.locator("#difyApiUser").inputValue(), x => x === "offline-test-user", "Settings restore");
  stage("MV3 extension loaded in fresh profile; settings write/read and reload");

  if (process.env.SMOKE_SCOPE === "release-config") {
    assert.equal(requests.length, 0);
  } else if (process.env.SMOKE_SCOPE === "cold") {
    await verifyColdStart();
  } else if (process.env.SMOKE_SCOPE === "cancel") {
    await verifyOtherStops();
  } else if (process.env.SMOKE_SCOPE === "google") {
    await verifyGoogle();
  } else {
  await setDify(false);
  const stale = await context.newPage();
  await stale.goto("https://chatgpt.com/dots");
  const active = await context.newPage();
  await active.goto("https://chatgpt.com/?model=instant&fixture=delay");
  assert.equal(await active.evaluate(() => window.fixture.mode), "Instant");
  const startId = await lastDownloadId();
  await runUi(["chatgpt"], ["fixture short-answer", "fixture second question"], active);
  let terminal = await waitDone();
  assert.equal(terminal.runProgress.status, "done", terminal.runProgress.message);
  const run1 = (await readStorage("lastRun")).lastRun;
  assert.deepEqual(run1.results.map(x => x.question), ["fixture short-answer", "fixture second question"]);
  assert.equal(run1.results[0].answer, "OK");
  assert.deepEqual(run1.results[1].citations, ["https://fixture.invalid/chatgpt-source"]);
  assert.equal(requests.length, 0);
  assert.equal(staleCount, 1);
  assert.ok(stale.url().endsWith("/dots"));
  const stub = await getDownload(startId, /Brand_Visibility_Report.*\.csv$/);
  const csvStub = await fs.readFile(stub.filename, "utf8");
  assert.ok(csvStub.startsWith("\ufeff"));
  assert.equal(parseBrandReportCsvToResults(csvStub).results.length, 2);
  stage("ChatGPT Instant fixture: delayed editor, two chats, unrelated tab untouched, citations, Dify off, CSV local");

  if (process.env.SMOKE_SCOPE === "quick") {
    // Both package variants may run this slice quickly.
  } else {
    const stopId = await lastDownloadId();
    await runUi(["chatgpt"], ["fixture leave one answer", "fixture hold-open", "fixture do not ask"]);
    await expectEventually(() => readStorage("lastRun", "runProgress"), r =>
      r.lastRun?.results?.length === 1 && r.runProgress?.current === 2, "second question in progress");
    await popup.locator("#stopJob").evaluate(e => e.click());
    terminal = await waitDone(15000);
    assert.match(terminal.runProgress.message, /已停止/);
    const stopped = (await readStorage("lastRun")).lastRun;
    assert.equal(stopped.results.length, 1);
    assert.equal(stopped.cancelled, true);
    await getDownload(stopId, /\.csv$/);
    stage("Stop button cancels ChatGPT and preserves partial CSV without asking third question");

    // Deliberately make the first clean fixture load omit its composer.
    if (process.env.SMOKE_SCOPE === "full" && process.env.SMOKE_SKIP_LONG_RETRY !== "1") {
      const before = chatRequestCount;
      forceChatFirstFailure = true;
      await runUi(["chatgpt"], ["fixture recover after missing editor"]);
      terminal = await waitDone(55000);
      assert.equal(terminal.runProgress.status, "done", terminal.runProgress.message);
      assert.equal(chatRequestCount - before, 2);
      stage("Missing ChatGPT composer times out once and recovers after reload");
    }

    await setDify(true);
    const difyStart = requests.length;
    const difyDownloadStart = await lastDownloadId();
    await runUi(["perplexity", "chatgpt", "gemini"], ["fixture cross-platform"]);
    terminal = await waitDone(100000);
    assert.equal(terminal.runProgress.status, "done", terminal.runProgress.message);
    assert.match(terminal.runProgress.message, /全部完成/);
    const { history } = await readStorage("history");
    assert.deepEqual(history.slice(0, 3).map(x => x.site), ["perplexity", "chatgpt", "gemini"]);
    for (const x of history.slice(0, 3)) {
      assert.match(x.items[0].answer, /fixture answer/i);
      assert.deepEqual(x.items[0].citations, ["https://fixture.invalid/" + x.site + "-source"]);
    }
    assert.deepEqual(requests.slice(difyStart).map(x => x.upload?.site || x.workflow),
      ["gemini", "gemini", "chatgpt", "chatgpt", "perplexity", "perplexity"]);
    const approved = await getDownload(difyDownloadStart, /Brand_Visibility_Report.*\.csv$/);
    assert.match(await fs.readFile(approved.filename, "utf8"), /Fixture Brand/);
    stage("Gemini → ChatGPT → Perplexity in order: DOM answers, citations and three real loopback Dify workflows");

    failWorkflow = true;
    const expectedFailStart = await lastDownloadId();
    await runUi(["chatgpt"], ["fixture error from Dify"]);
    terminal = await waitDone();
    assert.equal(terminal.runProgress.status, "error", terminal.runProgress.message);
    assert.match(terminal.runProgress.message, /Dify 未完成/);
    const failed = (await readStorage("lastDifyRun")).lastDifyRun;
    assert.equal(failed.ok, false);
    const failedFile = await getDownload(expectedFailStart, /\.csv$/);
    assert.ok(!(await fs.readFile(failedFile.filename, "utf8")).includes("fake result"));
    failWorkflow = false;
    await popup.locator("#stubCsvFile").setInputFiles(failedFile.filename);
    await expectEventually(() => readStorage("lastDifyRun", "runProgress"), x =>
      x.lastDifyRun?.ok && x.runProgress?.status === "done", "CSV reanalysis through UI");
    const retryDifyCsv = await getDownload(failedFile.id, /\.csv$/);
    assert.match(await fs.readFile(retryDifyCsv.filename, "utf8"), /fake result/);
    stage("Dify failure downloads placeholder; re-uploading it through the UI yields analyzed CSV");

    const exportStart = await lastDownloadId();
    assert.equal((await runtime({ type: "EXPORT_LAST_RUN", format: "json" })).ok, true);
    assert.equal((await runtime({ type: "EXPORT_LAST_RUN", format: "xlsx" })).ok, true);
    const jsonFile = await getDownload(exportStart, /\.json$/);
    const xlsxFile = await getDownload(exportStart, /\.xlsx$/);
    const json = JSON.parse(await fs.readFile(jsonFile.filename, "utf8"));
    assert.ok(json.results[0].question.includes("fixture"));
    const xlsx = XLSX.read(await fs.readFile(xlsxFile.filename), { type: "buffer" });
    const rows = XLSX.utils.sheet_to_json(xlsx.Sheets.results, { header: 1 });
    assert.deepEqual(rows[0], BRAND_REPORT_CSV_HEADERS);
    assert.equal(rows[1][0], json.results[0].question);
    stage("Worker JSON and XLSX exports decoded; 13-column headings and questions match CSV");

    await popup.locator("#tabSettings").click();
    await popup.locator("#logRefresh").click();
    await expectEventually(() => popup.locator("#logView").inputValue(), text => /ChatGPT|Perplexity|Gemini/.test(text), "Debug logs load");
    const logStart = await lastDownloadId();
    await popup.locator("#logExport").click();
    const logFile = await getDownload(logStart, /\.(?:json|log)$/);
    assert.ok(JSON.parse(await fs.readFile(logFile.filename, "utf8")));
    await popup.locator("#logClear").click();
    await expectEventually(() => popup.locator("#logView").inputValue(), text => /暂无日志/.test(text), "Debug log clears");
    stage("Settings logs refresh, download and clear");

    if (process.env.SMOKE_SCOPE === "full") {
      await verifyOtherStops();
      await verifyGoogle();
    }
  }
  }
  console.log("PASSED", checked.length, "browser checkpoints, variant", variant);
} finally {
  await context?.close().catch(() => {});
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await fs.rm(tmp, { recursive: true, force: true });
}
