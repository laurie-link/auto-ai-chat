import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as rootCsv from "../lib/brand-report-csv.js";
import * as portableCsv from "../extension/lib/brand-report-csv.js";
import { mergeCsvReports, runDifyWorkflowBatched, normalizeWorkflowImportJson } from "../lib/dify-workflow.js";

const record = { question: "fixture question", answer: 'One paragraph.\n\nAnother says "Hi".',
  site: "chatgpt", capturedAt: "2026-01-03T04:00:00.000Z", citations: ["https://fixture.invalid/a", "https://fixture.invalid/b"],
  pageUrl: "https://chatgpt.com/c/synthetic" };

test("Root and portable bundles agree with the packaged Dify workflow's 13-column CSV", () => {
  assert.deepEqual(portableCsv.BRAND_REPORT_CSV_HEADERS, rootCsv.BRAND_REPORT_CSV_HEADERS);
  assert.equal(rootCsv.BRAND_REPORT_CSV_HEADERS.length, 13);
  const root = rootCsv.buildStubBrandReportCsv([record]);
  assert.equal(portableCsv.buildStubBrandReportCsv([record]), root);
  const older = root.replace(/^\ufeffQuery(?=,)/, "\ufeffUser Question");
  assert.deepEqual(rootCsv.parseBrandReportCsvToResults(older).results, [record]);
  assert.deepEqual(portableCsv.parseBrandReportCsvToResults(root).results, [record]);
  const [heading, ...lines] = root.slice(1).split("\n");
  const sequenced = heading.replace("Query,", "#,User Question,") + "\n1," + lines.join("\n");
  assert.deepEqual(rootCsv.parseBrandReportCsvToResults(sequenced).results, [record]);
});

test("Dify multi-batch CSV preserves blank lines, quotes, fields and one header", () => {
  const p1 = rootCsv.buildStubBrandReportCsv([record]);
  const r2 = { ...record, question: "another, fixture" };
  const p2 = rootCsv.buildStubBrandReportCsv([r2]).replaceAll(/\r?\n/g, "\r\n");
  const merged = mergeCsvReports([p1, p2]);
  const parsed = rootCsv.parseBrandReportCsvToResults(merged);
  assert.deepEqual(parsed.results.map(x => ({ ...x, answer: x.answer.replaceAll("\r\n", "\n") })), [record, r2]);
  assert.equal(merged.split("Query,Date Checked").length, 2);
  assert.throws(() => mergeCsvReports([p1, p2.replace("Query,", "Different column,")]), /列名不一致/);
});

test("Dify batches 30 rows as 29 + 1 and downloads one ordered report without net access", async () => {
  const original = globalThis.fetch;
  const uploads = new Map();
  let workflowCalls = 0;
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...record, question: "fixture row " + i }));
  const prepared = normalizeWorkflowImportJson({ site: "chatgpt", results: rows });
  globalThis.fetch = async (url, request) => {
    assert.equal(request.headers.Authorization, "Bearer offline-fixture-key");
    if (url === "http://127.0.0.1:1/v1/files/upload") {
      const batch = JSON.parse(await request.body.get("file").text());
      const next = "batch-" + uploads.size;
      uploads.set(next, batch.results);
      return Response.json({ id: next });
    }
    assert.equal(url, "http://127.0.0.1:1/v1/workflows/run");
    workflowCalls++;
    const parsed = JSON.parse(request.body);
    assert.equal(parsed.inputs.target_brands, "Fixture Brand");
    assert.equal(parsed.inputs.export_file.type, "custom");
    assert.equal(parsed.response_mode, "blocking");
    const batch = uploads.get(parsed.inputs.export_file.upload_file_id);
    return Response.json({ data: {
      status: "succeeded",
      outputs: { csv_report: rootCsv.buildStubBrandReportCsv(batch) },
    } });
  };
  try {
    const csv = await runDifyWorkflowBatched("http://127.0.0.1:1", "offline-fixture-key", "test-user",
      prepared, "Fixture Brand", "fixture-test");
    assert.deepEqual([...uploads.values()].map(x => x.length), [29, 1]);
    assert.equal(workflowCalls, 2);
    assert.deepEqual(rootCsv.parseBrandReportCsvToResults(csv).results, rows);
  } finally {
    globalThis.fetch = original;
  }
});

test("Dify stop during upload does not start the workflow", async () => {
  const original = globalThis.fetch;
  let aborted = false;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    aborted = true;
    return Response.json({ id: "offline-file" });
  };
  try {
    await assert.rejects(() => runDifyWorkflowBatched(
      "http://127.0.0.1:1", "offline-test-key", "test-user", { results: [record] },
      "Fixture Brand", "test", { shouldAbort: () => aborted },
    ), { code: "DIFY_ABORTED" });
    assert.deepEqual(calls, ["http://127.0.0.1:1/v1/files/upload"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("Concurrent diagnostic lines survive storage updates and Clear is ordered with writes", async () => {
  let saved = [];
  const source = fs.readFileSync(new URL("../lib/logger.js", import.meta.url), "utf8");
  const ctx = vm.createContext({
    chrome: { storage: { local: {
      async get() { return { debugLog: JSON.parse(JSON.stringify(saved)) }; },
      async set(value) { saved = JSON.parse(JSON.stringify(value.debugLog)); },
    } } },
  });
  vm.runInContext(source.replaceAll("export async ", "async ") +
    "\nglobalThis.api={ appendLog, getLogs, clearLogs };", ctx);
  const a = ctx.api;
  await Promise.all(Array.from({ length: 40 }, (_, i) => a.appendLog({ seq: i })));
  assert.deepEqual(saved.map(x => x.seq), Array.from({ length: 40 }, (_, i) => i));
  await Promise.all([a.appendLog({ seq: 40 }), a.clearLogs(), a.appendLog({ seq: 41 })]);
  assert.deepEqual(saved.map(x => x.seq), [41]);
});

test("Stop is re-enabled for the next run after a terminal status", () => {
  const popup = fs.readFileSync(new URL("../popup/popup.js", import.meta.url), "utf8");
  const fn = popup.match(/function updateJobUi\([\s\S]*?\n\}/)[0];
  class HTMLButtonElement {}
  const stop = Object.assign(new HTMLButtonElement(), { hidden: false, disabled: true });
  const c = vm.createContext({ HTMLButtonElement, $: id => id === "stopJob" ? stop : null, setRunButtonsDisabled() {} });
  vm.runInContext(fn, c);
  c.updateJobUi(true);
  assert.equal(stop.disabled, true, "Retain disabled state while the same stop is pending");
  c.updateJobUi(false);
  assert.equal(stop.hidden, true);
  c.updateJobUi(true);
  assert.equal(stop.hidden, false);
  assert.equal(stop.disabled, false, "A later run must have an enabled Stop");
});

test("An idle but failed Dify job isn't counted as success", async () => {
  const worker = fs.readFileSync(new URL("../background/service-worker.js", import.meta.url), "utf8");
  const fn = worker.match(/async function waitForDifyJobIdle\([\s\S]*?\n\}/)[0];
  const c = vm.createContext({
    collectionAbortRequested: false, difyAbortRequested: false, difyJsonJobBusy: false,
    chrome: { storage: { local: { get: async () => ({
      difyWorkflowRunInProgress: false,
      lastDifyRun: { ok: false, error: "workflow rejected input" },
    }) } } },
  });
  vm.runInContext(fn, c);
  const result = await c.waitForDifyJobIdle();
  assert.equal(result.ok, false);
  assert.equal(result.error, "workflow rejected input");
});
