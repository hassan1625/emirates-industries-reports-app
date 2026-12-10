import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { generateReport, buildReportColumns, GENERATED_REPORT_TYPES } from "../app/pipeline/report-generation.js";
import { advanceAndGenerate } from "../app/pipeline/job-runner.js";
import { fromLocalUrl, toLocalUrl, jobReportPath } from "../app/pipeline/storage.js";
import { STAGES } from "../app/pipeline/job-stages.js";
import { defaultFieldKeys } from "../app/config/index.js";
import { withStaffUnavailable } from "./helpers/staff-unavailable.js";

const money = (a) => ({ shopMoney: { amount: String(a), currencyCode: "AED" } });
const jsonl = (lines) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
const HEAD = "gid://shopify/Location/HEAD";
const ALAIN = "gid://shopify/Location/ALAIN";

const line = (id, title, sku, qty, price, tax, productId, parent) => ({ id, title, sku, quantity: qty, currentQuantity: qty, originalUnitPriceSet: money(price), taxLines: [{ rate: 0.05, priceSet: money(tax) }], product: { id: productId }, variant: { id: `V-${sku}`, barcode: `BC-${sku}` }, discountAllocations: [], __parentId: parent });
const order = (id, name, createdAt, sourceName, retail, gateway, shipping) => ({ id, name, createdAt, sourceName, retailLocation: retail, paymentGatewayNames: [gateway], taxesIncluded: true, currentShippingPriceSet: money(shipping) });

// #1 POS order placed in range; #2 online order with shipping; #3 POS order
// placed in AUGUST, one item returned in SEPTEMBER (the return is in range, the
// original sale is not).
const ORDERS = [
  order("O1", "#1", "2026-09-02T08:00:00Z", "pos", { id: ALAIN, name: "Al Ain" }, "cash", 0),
  line("gid://shopify/LineItem/1", "Trouser", "T1", 1, 52.5, 2.5, "P1", "O1"),
  order("O2", "#2", "2026-09-03T08:00:00Z", "web", null, "card", 22),
  line("gid://shopify/LineItem/2", "Skirt", "S1", 1, 105, 5, "P2", "O2"),
  order("O3", "#3", "2026-08-28T08:00:00Z", "pos", { id: ALAIN, name: "Al Ain" }, "cash", 0),
  line("gid://shopify/LineItem/3", "Jacket", "J1", 2, 105, 10, "P1", "O3"),
  { id: "gid://shopify/Return/3", status: "CLOSED", __parentId: "O3" },
  { id: "gid://shopify/ReturnLineItem/3", quantity: 1, returnReasonDefinition: { name: "Too big" }, fulfillmentLineItem: { lineItem: { id: "gid://shopify/LineItem/3" } }, __parentId: "gid://shopify/Return/3" },
];
const sale = (actionType, lineType, ref, qty, total, tax, parent) => ({ actionType, lineType, quantity: qty, totalAmount: money(total), totalTaxAmount: money(tax), totalDiscountAmountBeforeTaxes: money(0), ...(lineType === "PRODUCT" ? { lineItem: { id: ref } } : { shippingLine: { id: ref } }), __parentId: parent });
const EVENTS = [
  { id: "O1", name: "#1", createdAt: "2026-09-02T08:00:00Z" },
  { __typename: "OrderAgreement", id: "A1", happenedAt: "2026-09-02T08:00:00Z", reason: "ORDER", __parentId: "O1" },
  sale("ORDER", "PRODUCT", "gid://shopify/LineItem/1", 1, 52.5, 2.5, "A1"),
  { id: "O2", name: "#2", createdAt: "2026-09-03T08:00:00Z" },
  { __typename: "OrderAgreement", id: "A2", happenedAt: "2026-09-03T08:00:00Z", reason: "ORDER", __parentId: "O2" },
  sale("ORDER", "PRODUCT", "gid://shopify/LineItem/2", 1, 105, 5, "A2"),
  sale("ORDER", "SHIPPING", "S2", null, 22, 1.05, "A2"),
  { id: "O3", name: "#3", createdAt: "2026-08-28T08:00:00Z" },
  { __typename: "OrderAgreement", id: "A3a", happenedAt: "2026-08-28T08:00:00Z", reason: "ORDER", __parentId: "O3" },
  sale("ORDER", "PRODUCT", "gid://shopify/LineItem/3", 2, 210, 10, "A3a"),
  { __typename: "ReturnAgreement", id: "A3b", happenedAt: "2026-09-10T08:00:00Z", reason: "RETURN", return: { id: "gid://shopify/Return/3" }, __parentId: "O3" },
  sale("RETURN", "PRODUCT", "gid://shopify/LineItem/3", -1, -105, -5, "A3b"),
  // exchange credit Shopify keeps on that return: no item, no tax
  { actionType: "RETURN", lineType: "ADJUSTMENT", quantity: null, totalAmount: money(50), totalTaxAmount: money(0), totalDiscountAmountBeforeTaxes: money(0), __parentId: "A3b" },
];
const PRODUCTS = [
  { id: "P1", title: "Trouser", status: "ACTIVE", tags: [] },
  { id: "gid://shopify/Collection/1", title: "Boys", __parentId: "P1" },
  { id: "P2", title: "Skirt", status: "ACTIVE", tags: [] },
  { id: "gid://shopify/Collection/2", title: "Girls", __parentId: "P2" },
];
const STAFF = new Map([["#1", "Sara"], ["#3", "Omar"]]);
const RANGE = { start: "2026-08-31T20:00:00.000Z", end: "2026-09-30T19:59:59.000Z" }; // September in Muscat
const LOCAL = { from: "2026-09-01", to: "2026-09-30", timeZone: "Asia/Muscat" };
const request = (extra = {}) => JSON.stringify({ reportKey: "generalSales", range: RANGE, localRange: LOCAL, filters: {}, ...extra });
const withStaff = { fetchStaff: async () => STAFF };

// In-memory Prisma stand-in.
function fakeDb(job) {
  const row = { id: "job1", shop: "s", reportType: "generalSales", stage: STAGES.DATA_READY, error: null, resultFileUrl: null, ...job };
  return {
    row,
    reportJob: {
      findUnique: async ({ where }) => (where.id === row.id ? { ...row } : null),
      updateMany: async ({ where, data }) => {
        if (where.id !== row.id || (where.stage !== undefined && row.stage !== where.stage)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      update: async ({ data }) => Object.assign(row, data),
    },
    locationMapping: { findMany: async () => [{ sourceName: "web", locationId: HEAD, locationName: "Head office" }] },
  };
}

describe("generateReport", () => {
  let dir;
  let files;
  const originalRoot = process.env.REPORT_STORAGE_DIR;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "generate-"));
    process.env.REPORT_STORAGE_DIR = dir;
    files = { ordersFile: join(dir, "orders.jsonl"), eventsFile: join(dir, "events.jsonl"), productsFile: join(dir, "products.jsonl") };
    await writeFile(files.ordersFile, jsonl(ORDERS));
    await writeFile(files.eventsFile, jsonl(EVENTS));
    await writeFile(files.productsFile, jsonl(PRODUCTS));
  });
  after(async () => {
    if (originalRoot === undefined) delete process.env.REPORT_STORAGE_DIR;
    else process.env.REPORT_STORAGE_DIR = originalRoot;
    await rm(dir, { recursive: true, force: true });
  });

  const read = async (db) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(fromLocalUrl(db.row.resultFileUrl));
    return workbook;
  };
  const headers = (sheet) => sheet.getRow(1).values.slice(1);
  const sheetOf = async (db) => (await read(db)).getWorksheet("General Sales Report");
  const col = (sheet, label) => headers(sheet).indexOf(label) + 1;

  test("builds the file, marks the job READY and records where the file is", async () => {
    const db = fakeDb({ ...files, params: request() });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });

    assert.equal(outcome.action, "ready", db.row.error);
    assert.equal(outcome.rows, 4); // #1 line, #2 line + shipping, #3's September return
    assert.equal(db.row.stage, STAGES.READY);
    assert.match(db.row.resultFileUrl, /^local:jobs\/job1\/report\.xlsx$/);
    assert.ok(existsSync(fromLocalUrl(db.row.resultFileUrl)));
    assert.equal(fromLocalUrl(db.row.resultFileUrl), jobReportPath("job1"));
    assert.equal(db.row.resultRows, 4);
    assert.equal(db.row.resultBytes, outcome.bytes);
  });

  test("with no field selection the sheet has every column, in config order", async () => {
    const db = fakeDb({ ...files, params: request() });
    await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    const sheet = await sheetOf(db);
    assert.equal(headers(sheet).length, 23);
    assert.equal(headers(sheet)[0], "Order Name");
    assert.deepEqual(headers(sheet).slice(1, 3), ["Order Date", "Order Type"]);
    for (const label of ["POS Staff", "Is Shipping Charges"]) assert.ok(headers(sheet).includes(label), label);
    assert.equal(headers(sheet).at(-1), "Total Sales");
  });

  test("rows are dated on the day the event happened: a September return of an August order is a September Reversal row", async () => {
    const db = fakeDb({ ...files, params: request() });
    await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    const sheet = await sheetOf(db);
    const names = [];
    sheet.eachRow((row, n) => n > 1 && names.push(row.getCell(1).value));
    assert.deepEqual(names, ["#1", "#2", "#2", "#3"]); // #3's August sale is outside the range
    const reversal = sheet.getRow(5);
    assert.equal(reversal.getCell(col(sheet, "Order Type")).value, "Reversal");
    assert.equal(reversal.getCell(col(sheet, "Order Date")).value.toISOString(), "2026-09-10T12:00:00.000Z");
    assert.equal(reversal.getCell(col(sheet, "Net Items Sold")).value, -1);
    assert.equal(reversal.getCell(col(sheet, "Net Sales")).value, -100);
    assert.equal(reversal.getCell(col(sheet, "Total Sales")).value, -105);
    assert.equal(reversal.getCell(col(sheet, "Return Reason")).value, "Too big");
  });

  test("the rows carry real values, typed", async () => {
    const db = fakeDb({ ...files, params: request() });
    await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    const sheet = await sheetOf(db);
    const first = sheet.getRow(2);
    assert.equal(first.getCell(col(sheet, "Order Name")).value, "#1");
    assert.equal(first.getCell(col(sheet, "Order Date")).value.toISOString(), "2026-09-02T12:00:00.000Z"); // 08:00 UTC is 12:00 in Muscat
    assert.equal(first.getCell(col(sheet, "Order Type")).value, "Order");
    assert.equal(first.getCell(col(sheet, "Sales Channel")).value, "Point of Sale");
    assert.equal(first.getCell(col(sheet, "POS Location")).value, "Al Ain");
    assert.equal(first.getCell(col(sheet, "POS Staff")).value, "Sara");
    assert.equal(first.getCell(col(sheet, "Collection Name")).value, "Boys");
    assert.equal(first.getCell(col(sheet, "Product Variant Barcode")).value, "BC-T1");
    assert.equal(first.getCell(col(sheet, "Net Sales")).value, 50);
    assert.equal(first.getCell(col(sheet, "Total Sales")).value, 52.5);
    const shipping = sheet.getRow(4);
    assert.equal(shipping.getCell(col(sheet, "Shipping Charges (excl. VAT)")).value, 20.95);
    assert.equal(shipping.getCell(col(sheet, "Is Shipping Charges")).value, "Yes");
    assert.equal(shipping.getCell(col(sheet, "Total Sales")).value, 22);
    assert.equal(shipping.getCell(col(sheet, "POS Staff")).value, null); // online order
  });

  test("only the chosen fields become columns", async () => {
    const db = fakeDb({ ...files, params: request({ fields: ["totalSales", "orderName"] }) });
    await generateReport({ db, admin: {}, jobId: "job1" });
    assert.deepEqual(headers(await sheetOf(db)), ["Order Name", "Total Sales"]); // config order, not request order
  });

  test("staff names are only looked up when the report shows or filters on them", async () => {
    let lookups = 0;
    const deps = { fetchStaff: async () => { lookups += 1; return STAFF; } };
    await generateReport({ db: fakeDb({ ...files, params: request({ fields: ["orderName"] }) }), admin: {}, jobId: "job1", deps });
    assert.equal(lookups, 0);
    await generateReport({ db: fakeDb({ ...files, params: request({ fields: ["orderName", "posStaff"] }) }), admin: {}, jobId: "job1", deps });
    assert.equal(lookups, 1);
    await generateReport({ db: fakeDb({ ...files, params: request({ fields: ["orderName"], filters: { posStaff: ["Sara"] } }) }), admin: {}, jobId: "job1", deps });
    assert.equal(lookups, 2);
  });

  test("the staff lookup uses the request's store days", async () => {
    let seen;
    const deps = { fetchStaff: async (_admin, from, to) => { seen = [from, to]; return STAFF; } };
    await generateReport({ db: fakeDb({ ...files, params: request() }), admin: {}, jobId: "job1", deps });
    assert.deepEqual(seen, ["2026-09-01", "2026-09-30"]);
  });

  test("filters narrow the rows", async () => {
    const db = fakeDb({ ...files, params: request({ filters: { salesChannel: ["web"] } }) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    assert.equal(outcome.rows, 2); // the web order's line and its shipping row
    assert.equal((await sheetOf(db)).getRow(2).getCell(1).value, "#2");
  });

  test("the POS Staff filter keeps that person's rows, including their returns", async () => {
    const db = fakeDb({ ...files, params: request({ filters: { posStaff: ["Omar"] } }) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    assert.equal(outcome.rows, 1); // #3's return only
    assert.equal((await sheetOf(db)).getRow(2).getCell(1).value, "#3");
  });

  test("Payment Method sits on the first row left after filtering", async () => {
    const db = fakeDb({ ...files, params: request({ filters: { collection: ["Girls"] } }) });
    await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    const sheet = await sheetOf(db);
    assert.equal(sheet.getRow(2).getCell(col(sheet, "Payment Method")).value, "card"); // the line row survives, the shipping row does not
  });

  test("the Request sheet shows the period, readable filter names and the notes", async () => {
    const db = fakeDb({ ...files, params: request({ filters: { posLocation: [ALAIN] }, filterSummary: [{ key: "posLocation", label: "POS Location", values: ["Al Ain"] }] }) });
    await generateReport({ db, admin: {}, jobId: "job1", deps: { ...withStaff, now: () => new Date("2026-10-04T12:00:00Z") } });
    const info = (await read(db)).getWorksheet("Request");
    const lines = new Map();
    const notes = [];
    info.eachRow((row) => {
      lines.set(row.getCell(1).value, row.getCell(2).value);
      if (row.getCell(1).value === "Note") notes.push(row.getCell(2).value);
    });
    assert.equal(lines.get("Period"), "2026-09-01 to 2026-09-30 (Asia/Muscat)");
    assert.equal(lines.get("Generated (store time)").toISOString(), "2026-10-04T16:00:00.000Z"); // 12:00 UTC is 16:00 in Muscat, shown as written
    assert.equal(lines.get("POS Location"), "Al Ain");
    assert.equal(lines.get("Rows"), 2); // #1 and #3 are the Al Ain orders in range
    assert.ok(notes.some((note) => /day it happened/.test(note)));
    assert.ok(notes.some((note) => /Refund Credit Report/.test(note)));
  });

  test("the finished file is handed to the report store, which decides where it lives", async () => {
    const db = fakeDb({ ...files, params: request({ fields: ["orderName"] }) });
    const saved = [];
    const deps = { save: async (args) => { saved.push(args); return "s3://bucket/reports/job1/General-Sales-Report_2026-09-01_to_2026-09-30.xlsx"; } };
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps });
    assert.equal(outcome.action, "ready", db.row.error);
    assert.equal(db.row.resultFileUrl, "s3://bucket/reports/job1/General-Sales-Report_2026-09-01_to_2026-09-30.xlsx");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].jobId, "job1");
    assert.equal(saved[0].fileName, "General-Sales-Report_2026-09-01_to_2026-09-30.xlsx");
    assert.equal(saved[0].localPath, jobReportPath("job1"));
  });

  test("a failed upload fails the job and says why; no file is offered", async () => {
    const db = fakeDb({ ...files, params: request({ fields: ["orderName"] }) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: { save: async () => { throw new Error("AccessDenied"); } } });
    assert.equal(outcome.action, "failed");
    assert.equal(db.row.stage, STAGES.FAILED);
    assert.match(db.row.error, /AccessDenied/);
    assert.equal(db.row.resultFileUrl, null);
  });

  test("where working files are not kept (production), the three exports are deleted once the report exists", async () => {
    const mine = { ordersFile: join(dir, "w-orders.jsonl"), eventsFile: join(dir, "w-events.jsonl"), productsFile: join(dir, "w-products.jsonl") };
    await writeFile(mine.ordersFile, jsonl(ORDERS));
    await writeFile(mine.eventsFile, jsonl(EVENTS));
    await writeFile(mine.productsFile, jsonl(PRODUCTS));
    const db = fakeDb({ ...mine, params: request({ fields: ["orderName"] }) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: { keepWorkFiles: false } });
    assert.equal(outcome.action, "ready", db.row.error);
    for (const path of Object.values(mine)) assert.equal(existsSync(path), false, path);
    assert.deepEqual([db.row.ordersFile, db.row.eventsFile, db.row.productsFile], [null, null, null]);
    assert.equal(db.row.stage, STAGES.READY);
  });

  test("by default (development) the exports are kept for inspection", async () => {
    const db = fakeDb({ ...files, params: request({ fields: ["orderName"] }) });
    await generateReport({ db, admin: {}, jobId: "job1" });
    assert.ok(existsSync(files.ordersFile));
    assert.equal(db.row.ordersFile, files.ordersFile);
  });

  test("a second trigger does not build the file again", async () => {
    const db = fakeDb({ ...files, params: request({ fields: ["orderName"] }) });
    let writes = 0;
    const deps = { write: async (args) => { writes += 1; return (await import("../app/pipeline/report-xlsx.js")).writeReportXlsx(args); } };
    const outcomes = await Promise.all([generateReport({ db, admin: {}, jobId: "job1", deps }), generateReport({ db, admin: {}, jobId: "job1", deps })]);
    assert.deepEqual(outcomes.map((o) => o.action).sort(), ["ready", "skipped"]);
    assert.equal(writes, 1);
  });

  test("a job that is not DATA_READY is left alone", async () => {
    for (const stage of [STAGES.ORDERS_RUNNING, STAGES.READY, STAGES.FAILED, STAGES.GENERATING]) {
      const db = fakeDb({ ...files, stage });
      assert.equal((await generateReport({ db, jobId: "job1" })).action, "skipped", stage);
      assert.equal(db.row.stage, stage);
    }
  });

  test("missing data files fail the job with a reason", async () => {
    for (const missing of ["ordersFile", "eventsFile", "productsFile"]) {
      const db = fakeDb({ ...files, [missing]: null, params: request() });
      const outcome = await generateReport({ db, jobId: "job1" });
      assert.equal(outcome.action, "failed", missing);
      assert.match(db.row.error, /Could not build the report file: the downloaded data files are missing/);
    }
  });

  test("a staff lookup that cannot finish fails the job instead of writing a file without names", async () => {
    const db = fakeDb({ ...files, params: request() });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: { fetchStaff: async () => { throw new Error("Could not read POS staff from Shopify after 5 tries"); } } });
    assert.equal(outcome.action, "failed");
    assert.equal(db.row.stage, STAGES.FAILED);
    assert.match(db.row.error, /Could not read POS staff/);
    assert.equal(db.row.resultFileUrl, null);
  });

  test("staff are needed but there is no Shopify connection: fails clearly", async () => {
    const db = fakeDb({ ...files, params: request() });
    assert.equal((await generateReport({ db, jobId: "job1" })).action, "failed");
    assert.match(db.row.error, /no Shopify connection/);
  });

  test("a request without a date range fails clearly", async () => {
    const db = fakeDb({ ...files, params: JSON.stringify({ reportKey: "generalSales", fields: ["orderName"] }) });
    assert.equal((await generateReport({ db, jobId: "job1" })).action, "failed");
    assert.match(db.row.error, /no date range/);
  });

  test("a writer error fails the job and keeps the message", async () => {
    const db = fakeDb({ ...files, params: request({ fields: ["orderName"] }) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: { write: async () => { throw new Error("disk full"); } } });
    assert.equal(outcome.action, "failed");
    assert.match(db.row.error, /disk full/);
  });

  test("an empty column selection fails clearly", async () => {
    const db = fakeDb({ ...files, params: request({ fields: ["madeUp"] }) });
    assert.equal((await generateReport({ db, admin: {}, jobId: "job1" })).action, "failed");
    assert.match(db.row.error, /no columns were selected/);
  });

  test("jobs of other kinds (debug jobs) are not given a file", async () => {
    const db = fakeDb({ ...files, reportType: "debugPipeline" });
    assert.equal((await generateReport({ db, jobId: "job1" })).action, "not-supported");
    assert.equal(db.row.stage, STAGES.DATA_READY);
    assert.deepEqual(GENERATED_REPORT_TYPES, ["generalSales", "refundCredit", "stockByLocation", "salesComparison", "skuQuantity", "totalSalesMatrix", "totalSalesSchools", "totalSalesWithoutSchools"]);
  });

  test("an unknown job id is an error", async () => {
    await assert.rejects(generateReport({ db: fakeDb({}), jobId: "nope" }), /No job nope/);
  });
});

describe("Refund Credit Report", () => {
  let dir;
  let files;
  const originalRoot = process.env.REPORT_STORAGE_DIR;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "credit-"));
    process.env.REPORT_STORAGE_DIR = dir;
    files = { ordersFile: join(dir, "orders.jsonl"), eventsFile: join(dir, "events.jsonl"), productsFile: join(dir, "products.jsonl") };
    await writeFile(files.ordersFile, jsonl(ORDERS));
    await writeFile(files.eventsFile, jsonl(EVENTS));
    await writeFile(files.productsFile, jsonl(PRODUCTS));
  });
  after(async () => {
    if (originalRoot === undefined) delete process.env.REPORT_STORAGE_DIR;
    else process.env.REPORT_STORAGE_DIR = originalRoot;
    await rm(dir, { recursive: true, force: true });
  });

  const creditRequest = (extra = {}) => JSON.stringify({ reportKey: "refundCredit", range: RANGE, localRange: LOCAL, filters: {}, ...extra });
  const open = async (db) => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(fromLocalUrl(db.row.resultFileUrl));
    return workbook;
  };

  test("lists the credit with its order, dates, staff, items and reason, plus a total row", async () => {
    const db = fakeDb({ ...files, reportType: "refundCredit", params: creditRequest() });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    assert.equal(outcome.action, "ready", db.row.error);
    assert.equal(outcome.rows, 1); // the total row is not counted

    const sheet = (await open(db)).getWorksheet("Refund Credit Report");
    const headers = sheet.getRow(1).values.slice(1);
    assert.deepEqual(headers, ["Order Name", "Event Date", "Original Order Date", "Sales Channel", "POS Location", "POS Staff", "Credit Amount", "Items Returned", "Product Variant SKU", "Return Reason"]);
    const row = sheet.getRow(2);
    const at = (label) => row.getCell(headers.indexOf(label) + 1).value;
    assert.equal(at("Order Name"), "#3");
    assert.equal(at("Event Date").toISOString(), "2026-09-10T12:00:00.000Z");
    assert.equal(at("Original Order Date").toISOString(), "2026-08-28T12:00:00.000Z");
    assert.equal(at("Sales Channel"), "Point of Sale");
    assert.equal(at("POS Staff"), "Omar");
    assert.equal(at("Credit Amount"), 50);
    assert.equal(at("Items Returned"), "Jacket × 1");
    assert.equal(at("Product Variant SKU"), "J1");
    assert.equal(at("Return Reason"), "Too big");
    const total = sheet.getRow(3);
    assert.equal(total.getCell(1).value, "Total");
    assert.equal(total.getCell(headers.indexOf("Credit Amount") + 1).value, 50);
  });

  test("a Summary sheet gives the counts, the total and a split by channel", async () => {
    const db = fakeDb({ ...files, reportType: "refundCredit", params: creditRequest() });
    await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    const summary = (await open(db)).getWorksheet("Summary");
    const lines = new Map();
    summary.eachRow((r) => lines.set(r.getCell(1).value, r.getCell(2).value));
    assert.equal(lines.get("Credits in this period"), 1);
    assert.equal(lines.get("Orders affected"), 1);
    assert.equal(lines.get("Total credit (AED, no VAT)"), 50);
    assert.equal(lines.get("Point of Sale: credits"), 1);
    assert.equal(lines.get("Point of Sale: amount"), 50);
  });

  test("the Request sheet explains the credit and how it reconciles", async () => {
    const db = fakeDb({ ...files, reportType: "refundCredit", params: creditRequest() });
    await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    const info = (await open(db)).getWorksheet("Request");
    const notes = [];
    info.eachRow((r) => r.getCell(1).value === "Note" && notes.push(r.getCell(2).value));
    assert.ok(notes.some((note) => /exchange credit/.test(note)));
    assert.ok(notes.some((note) => /General Sales Report's Net sales/.test(note)));
  });

  test("filters narrow the credits; a filter that matches none leaves an empty sheet with a zero total", async () => {
    const none = fakeDb({ ...files, reportType: "refundCredit", params: creditRequest({ filters: { salesChannel: ["web"] } }) });
    const outcome = await generateReport({ db: none, admin: {}, jobId: "job1", deps: withStaff });
    assert.equal(outcome.rows, 0);
    const total = (await open(none)).getWorksheet("Refund Credit Report").getRow(2);
    assert.equal(total.getCell(1).value, "Total");
    assert.equal(total.getCell(7).value, 0);

    const staff = fakeDb({ ...files, reportType: "refundCredit", params: creditRequest({ filters: { posStaff: ["Sara"] } }) });
    assert.equal((await generateReport({ db: staff, admin: {}, jobId: "job1", deps: withStaff })).rows, 0); // Sara has no credit
  });

  test("credits outside the period are left out", async () => {
    const db = fakeDb({ ...files, reportType: "refundCredit", params: creditRequest({ range: { start: "2026-08-31T20:00:00.000Z", end: "2026-09-05T19:59:59.000Z" } }) });
    assert.equal((await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff })).rows, 0);
  });

  test("the General Sales Report ignores the credit", async () => {
    const db = fakeDb({ ...files, params: request() });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1", deps: withStaff });
    assert.equal(outcome.rows, 4);
  });
});

describe("buildReportColumns", () => {
  test("a report without field selection always has all its columns", () => {
    assert.equal(buildReportColumns("refundCredit", undefined).length, 10);
    assert.equal(buildReportColumns("refundCredit", ["orderName"]).length, 10);
  });
  test("keeps config order and drops unavailable fields", () => {
    assert.deepEqual(buildReportColumns("generalSales", ["totalSales", "posStaff", "sku"]).map((c) => c.key), ["posStaff", "sku", "totalSales"]);
    withStaffUnavailable(() => assert.deepEqual(buildReportColumns("generalSales", ["totalSales", "posStaff", "sku"]).map((c) => c.key), ["sku", "totalSales"]));
  });
  test("no selection means the defaults", () => {
    assert.deepEqual(buildReportColumns("generalSales", null).map((c) => c.key), defaultFieldKeys("generalSales"));
  });
  test("columns carry label, type and optional width from the config", () => {
    const [orderName] = buildReportColumns("generalSales", ["orderName"]);
    assert.deepEqual(orderName, { key: "orderName", label: "Order Name", type: "string", width: 12 });
  });
});

describe("storage helpers", () => {
  test("local urls round-trip, and S3-style urls are not treated as local", () => {
    const path = jobReportPath("abc");
    assert.equal(fromLocalUrl(toLocalUrl(path)), path);
    assert.equal(fromLocalUrl("s3://bucket/key"), null);
    assert.equal(fromLocalUrl(null), null);
  });
  test("job ids are checked", () => assert.throws(() => jobReportPath("../etc"), /Unsafe job id/));
});

describe("advanceAndGenerate", () => {
  const result = { job: { id: "job1" }, which: "products", operation: {} };

  test("builds the report only when the chain says all data is in", async () => {
    let generated = 0;
    const deps = { advanceJob: async () => ({ action: "data-ready" }), generateReport: async () => { generated += 1; return { action: "ready", rows: 5 }; } };
    const outcome = await advanceAndGenerate({ db: {}, admin: {}, result, deps });
    assert.equal(outcome.action, "ready");
    assert.equal(generated, 1);
  });

  test("any other chain outcome is returned untouched and nothing is built", async () => {
    for (const action of ["products-started", "skipped", "failed"]) {
      let generated = 0;
      const outcome = await advanceAndGenerate({ db: {}, admin: {}, result, deps: { advanceJob: async () => ({ action }), generateReport: async () => { generated += 1; } } });
      assert.equal(outcome.action, action);
      assert.equal(generated, 0);
    }
  });

  test("a build problem is visible in the action", async () => {
    const outcome = await advanceAndGenerate({ db: {}, admin: {}, result, deps: { advanceJob: async () => ({ action: "data-ready" }), generateReport: async () => ({ action: "failed" }) } });
    assert.equal(outcome.action, "data-ready:failed");
  });
});

describe("Sales Comparison Report", () => {
  let dir;
  let files;
  const originalRoot = process.env.REPORT_STORAGE_DIR;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "comparison-"));
    process.env.REPORT_STORAGE_DIR = dir;
    files = { ordersFile: join(dir, "orders.jsonl"), eventsFile: join(dir, "events.jsonl"), productsFile: join(dir, "products.jsonl") };
    await writeFile(files.ordersFile, jsonl(ORDERS));
    await writeFile(files.eventsFile, jsonl(EVENTS));
    await writeFile(files.productsFile, jsonl(PRODUCTS));
  });
  after(async () => {
    if (originalRoot === undefined) delete process.env.REPORT_STORAGE_DIR;
    else process.env.REPORT_STORAGE_DIR = originalRoot;
    await rm(dir, { recursive: true, force: true });
  });

  // September (current) against August (the earlier period) of the same fixtures.
  const AUGUST = { from: "2026-08-01", to: "2026-08-31", start: "2026-07-31T20:00:00.000Z", end: "2026-08-31T19:59:59.000Z" };
  const SEPTEMBER = { ...LOCAL, ...RANGE };
  const comparisonRequest = (extra = {}) => JSON.stringify({ reportKey: "salesComparison", range: { start: AUGUST.start, end: RANGE.end }, localRange: LOCAL, periods: { current: SEPTEMBER, previous: AUGUST }, filters: {}, ...extra });
  const build = async (extra) => {
    const db = fakeDb({ ...files, reportType: "salesComparison", params: comparisonRequest(extra) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1" });
    assert.equal(outcome.action, "ready", db.row.error);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(fromLocalUrl(db.row.resultFileUrl));
    return { db, workbook, outcome };
  };
  const table = (sheet) => {
    const rows = [];
    sheet.eachRow((row) => rows.push(row.values.slice(1)));
    const headerAt = rows.findIndex((r) => r[0] === "Collection Name" || r[0] === "Location Name");
    return { header: rows[headerAt], body: rows.slice(headerAt + 1), title: rows.slice(0, headerAt) };
  };

  test("one sheet per sub-report, headed with the two years' dates when both are in the same year", async () => {
    const { workbook } = await build();
    assert.deepEqual(workbook.worksheets.map((w) => w.name), ["By Collection", "By Location", "Summary", "Request"]);
    const { header, title } = table(workbook.getWorksheet("By Collection"));
    // both periods are in 2026, so the headings carry the dates instead of two identical years
    assert.deepEqual(header, ["Collection Name", "Total Sales 2026-08-01 to 2026-08-31", "Total Sales 2026-09-01 to 2026-09-30", "Difference", "Difference %"]);
    assert.deepEqual(title, [["Period", "2026-09-01 to 2026-09-30"], ["Compared with", "2026-08-01 to 2026-08-31"]]);
  });

  test("By Collection: each collection, shipping on its own row, and a total", async () => {
    const { workbook } = await build();
    const { body } = table(workbook.getWorksheet("By Collection"));
    assert.deepEqual(body, [
      ["Boys", 210, -52.5, -262.5, -1.25],
      ["Girls", 0, 105, 105], // nothing the month before: the percentage cell stays empty
      ["Shipping (no collection)", 0, 22, 22],
      ["Total", 210, 74.5, -135.5, -135.5 / 210],
    ]);
  });

  test("By Location adds up to the same total; an order with no location is listed as such", async () => {
    const { workbook } = await build();
    const { body } = table(workbook.getWorksheet("By Location"));
    assert.deepEqual(body.map((r) => r.slice(0, 3)), [["Al Ain", 210, -52.5], ["Head office", 0, 127], ["Total", 210, 74.5]]);
  });

  test("the Summary sheet has both totals and the difference", async () => {
    const { workbook } = await build();
    const lines = new Map();
    workbook.getWorksheet("Summary").eachRow((r) => lines.set(r.getCell(1).value, r.getCell(2).value));
    assert.equal(lines.get("Total sales 2026-09-01 to 2026-09-30 (2026-09-01 to 2026-09-30)"), 74.5);
    assert.equal(lines.get("Difference"), -135.5);
    assert.ok(Math.abs(lines.get("Difference %") - -135.5 / 210) < 1e-9);
  });

  test("the file's row count is the rows of both sheets, so an empty report is recognised", async () => {
    const { outcome } = await build();
    assert.equal(outcome.rows, 5); // Boys, Girls and Shipping on one sheet; Al Ain and Head office on the other
  });

  test("a collection filter narrows both sheets and leaves shipping out", async () => {
    const { workbook } = await build({ filters: { collection: ["Girls"] } });
    assert.deepEqual(table(workbook.getWorksheet("By Collection")).body, [["Girls", 0, 105, 105], ["Total", 0, 105, 105]]);
    assert.deepEqual(table(workbook.getWorksheet("By Location")).body.map((r) => r.slice(0, 3)), [["Head office", 0, 105], ["Total", 0, 105]]);
  });

  test("events outside both periods are ignored", async () => {
    const SEPT_ONLY = { ...AUGUST, from: "2026-07-01", to: "2026-07-31", start: "2026-06-30T20:00:00.000Z", end: "2026-07-31T19:59:59.000Z" };
    const { workbook } = await build({ periods: { current: SEPTEMBER, previous: SEPT_ONLY } });
    const { body } = table(workbook.getWorksheet("By Collection"));
    assert.deepEqual(body.map((r) => r.slice(0, 3)), [["Boys", 0, -52.5], ["Girls", 0, 105], ["Shipping (no collection)", 0, 22], ["Total", 0, 74.5]]);
  });

  test("the headings carry the years when the periods are a year apart", async () => {
    const LAST_YEAR = { from: "2025-09-01", to: "2025-09-30", start: "2025-08-31T20:00:00.000Z", end: "2025-09-30T19:59:59.000Z" };
    const { workbook } = await build({ range: { start: LAST_YEAR.start, end: RANGE.end }, periods: { current: SEPTEMBER, previous: LAST_YEAR } });
    assert.deepEqual(table(workbook.getWorksheet("By Location")).header.slice(1, 3), ["Total Sales 2025", "Total Sales 2026"]);
  });

  test("a job without comparison periods fails with a clear message", async () => {
    const db = fakeDb({ ...files, reportType: "salesComparison", params: JSON.stringify({ reportKey: "salesComparison", range: RANGE, localRange: LOCAL, filters: {} }) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1" });
    assert.equal(outcome.action, "failed");
    assert.match(db.row.error, /no comparison periods/);
  });
});

describe("Quantity Report for SKU", () => {
  let dir;
  let files;
  const originalRoot = process.env.REPORT_STORAGE_DIR;
  const PV = (sku) => `gid://shopify/ProductVariant/${sku}`;
  // The same orders, with their variants pointing at catalogue variants.
  const orders = ORDERS.map((r) => (r.variant ? { ...r, variant: { ...r.variant, id: PV(r.sku) } } : r));
  // Each product is followed by its own collection and variants, as in Shopify's export.
  const products = [
    PRODUCTS[0], PRODUCTS[1],
    { id: PV("T1"), sku: "T1", barcode: "BC-T1", title: "S", price: "50", __parentId: "P1" },
    { id: PV("J1"), sku: "J1", barcode: "BC-J1", title: "M", price: "100", __parentId: "P1" },
    PRODUCTS[2], PRODUCTS[3],
    { id: PV("S1"), sku: "S1", barcode: "BC-S1", title: "S", price: "100", __parentId: "P2" },
    { id: PV("X1"), sku: "X1", barcode: "BC-X1", title: "L", price: "100", __parentId: "P2" }, // never sold
  ];
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "skuqty-"));
    process.env.REPORT_STORAGE_DIR = dir;
    files = { ordersFile: join(dir, "orders.jsonl"), eventsFile: join(dir, "events.jsonl"), productsFile: join(dir, "products.jsonl") };
    await writeFile(files.ordersFile, jsonl(orders));
    await writeFile(files.eventsFile, jsonl(EVENTS));
    await writeFile(files.productsFile, jsonl(products));
  });
  after(async () => {
    if (originalRoot === undefined) delete process.env.REPORT_STORAGE_DIR;
    else process.env.REPORT_STORAGE_DIR = originalRoot;
    await rm(dir, { recursive: true, force: true });
  });

  const AUGUST = { from: "2026-08-01", to: "2026-08-31", start: "2026-07-31T20:00:00.000Z", end: "2026-08-31T19:59:59.000Z" };
  const SEPTEMBER = { ...LOCAL, ...RANGE };
  const skuRequest = (extra = {}) => JSON.stringify({ reportKey: "skuQuantity", range: { start: AUGUST.start, end: RANGE.end }, localRange: LOCAL, periods: { current: SEPTEMBER, previous: AUGUST }, filters: {}, ...extra });
  const build = async (extra) => {
    const db = fakeDb({ ...files, reportType: "skuQuantity", params: skuRequest(extra) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1" });
    assert.equal(outcome.action, "ready", db.row.error);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(fromLocalUrl(db.row.resultFileUrl));
    const sheet = workbook.worksheets[0]; // its name is cut to the 31 characters Excel allows
    const rows = [];
    sheet.eachRow((row) => rows.push(row.values.slice(1)));
    const at = rows.findIndex((r) => r[0] === "SKU");
    return { workbook, outcome, header: rows[at], body: rows.slice(at + 1), title: rows.slice(0, at) };
  };

  test("every SKU is listed, sold or not, with both periods' net quantities, the difference and a total", async () => {
    const { header, body, title, outcome } = await build();
    assert.deepEqual(header, ["SKU", "Barcode", "Quantity Sold 2026-08-01 to 2026-08-31", "Quantity Sold 2026-09-01 to 2026-09-30", "Difference", "Difference %"]);
    assert.deepEqual(title, [["Period", "2026-09-01 to 2026-09-30"], ["Compared with", "2026-08-01 to 2026-08-31"]]);
    assert.deepEqual(body.map((r) => Array.from(r)), [
      ["J1", "BC-J1", 2, -1, -3, -1.5], // sold 2 in August, one returned in September
      ["S1", "BC-S1", 0, 1, 1], // no percentage: nothing sold the month before
      ["T1", "BC-T1", 0, 1, 1],
      ["X1", "BC-X1", 0, 0, 0], // never sold: still listed
      ["Total", undefined, 2, 1, -1, -0.5],
    ]);
    assert.equal(outcome.rows, 4);
  });

  test("the headings carry the years when the periods are a year apart", async () => {
    const LAST_YEAR = { from: "2025-09-01", to: "2025-09-30", start: "2025-08-31T20:00:00.000Z", end: "2025-09-30T19:59:59.000Z" };
    const { header } = await build({ range: { start: LAST_YEAR.start, end: RANGE.end }, periods: { current: SEPTEMBER, previous: LAST_YEAR } });
    assert.deepEqual(header.slice(2, 4), ["Quantity Sold 2025", "Quantity Sold 2026"]);
  });

  test("a collection filter lists only the SKUs of that collection", async () => {
    const { body } = await build({ filters: { collection: ["Girls"] } });
    assert.deepEqual(body.map((r) => r[0]), ["S1", "X1", "Total"]);
  });

  test("a location filter counts only the sales at that location, and still lists every SKU", async () => {
    const { body } = await build({ filters: { posLocation: [ALAIN] } });
    assert.deepEqual(body.map((r) => [r[0], r[2], r[3]]), [["J1", 2, -1], ["S1", 0, 0], ["T1", 0, 1], ["X1", 0, 0], ["Total", 2, 0]]); // Al Ain: J1 sold 2 then 1 returned, T1 sold 1
  });

  test("the Summary counts the SKUs listed and those without sales", async () => {
    const { workbook } = await build();
    const lines = new Map();
    workbook.getWorksheet("Summary").eachRow((r) => lines.set(r.getCell(1).value, r.getCell(2).value));
    assert.equal(lines.get("SKUs listed (one per item)"), 4);
    assert.equal(lines.get("Listed with sales in either period"), 3);
    assert.equal(lines.get("Listed with no sales in either period"), 1);
  });
});

describe("Total Sales Report by Date Range", () => {
  let dir;
  let files;
  const originalRoot = process.env.REPORT_STORAGE_DIR;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "matrix-"));
    process.env.REPORT_STORAGE_DIR = dir;
    files = { ordersFile: join(dir, "orders.jsonl"), eventsFile: join(dir, "events.jsonl"), productsFile: join(dir, "products.jsonl") };
    await writeFile(files.ordersFile, jsonl(ORDERS));
    await writeFile(files.eventsFile, jsonl(EVENTS));
    await writeFile(files.productsFile, jsonl(PRODUCTS));
  });
  after(async () => {
    if (originalRoot === undefined) delete process.env.REPORT_STORAGE_DIR;
    else process.env.REPORT_STORAGE_DIR = originalRoot;
    await rm(dir, { recursive: true, force: true });
  });

  const matrixRequest = (extra = {}) => JSON.stringify({ reportKey: "totalSalesMatrix", range: RANGE, localRange: LOCAL, filters: {}, ...extra });
  const build = async (extra) => {
    const db = fakeDb({ ...files, reportType: "totalSalesMatrix", params: matrixRequest(extra) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1" });
    assert.equal(outcome.action, "ready", db.row.error);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(fromLocalUrl(db.row.resultFileUrl));
    const sheet = workbook.worksheets[0];
    const rows = [];
    sheet.eachRow((row) => rows.push(Array.from(row.values.slice(1))));
    return { workbook, sheet, rows, outcome };
  };

  test("collections down the side, locations across the top, with row totals, column totals and a grand total", async () => {
    const { rows } = await build();
    assert.deepEqual(rows, [
      ["Collection Name", "Location Name", "Location Name", "Total"], // merged cells read back with the merged value in each
      ["Collection Name", "Al Ain", "Head office", "Total"],
      ["Boys", -52.5, 0, -52.5], // the #1 sale less the #3 return, both at Al Ain
      ["Girls", 0, 105, 105],
      ["Shipping (no collection)", 0, 22, 22],
      ["Total", -52.5, 127, 74.5],
    ]);
  });

  test("leaving out Poly Bag and Shipping removes those rows and shrinks every total by their amounts", async () => {
    const { rows, workbook } = await build({ options: { leaveOutShippingAndPolyBag: true } });
    assert.deepEqual(rows, [
      ["Collection Name", "Location Name", "Location Name", "Total"],
      ["Collection Name", "Al Ain", "Head office", "Total"],
      ["Boys", -52.5, 0, -52.5],
      ["Girls", 0, 105, 105],
      ["Total", -52.5, 105, 52.5], // 74.5 less the 22 of shipping
    ]);
    const lines = new Map();
    workbook.getWorksheet("Summary").eachRow((r) => lines.set(r.getCell(1).value, r.getCell(2).value));
    assert.equal(lines.get("Total sales (grand total)"), 52.5);
    assert.equal(lines.has("Of which shipping"), false);
  });

  test("with the option off, or not sent at all, the report is unchanged", async () => {
    const off = await build({ options: { leaveOutShippingAndPolyBag: false } });
    const unsent = await build();
    assert.deepEqual(off.rows, unsent.rows);
    assert.equal(unsent.rows.length, 6);
  });

  // The same sales with the Boys collection renamed to a school and Girls to Poly Bag.
  const withCollections = async (names) => {
    const productsFile = join(dir, `products-${Object.values(names).join("-")}.jsonl`);
    await writeFile(productsFile, jsonl(PRODUCTS.map((p) => (names[p.title] ? { ...p, title: names[p.title] } : p))));
    return productsFile;
  };
  const buildReport = async (reportKey, productsFile, extra = {}) => {
    const db = fakeDb({ ...files, productsFile, reportType: reportKey, params: JSON.stringify({ reportKey, range: RANGE, localRange: LOCAL, filters: {}, ...extra }) });
    const outcome = await generateReport({ db, admin: {}, jobId: "job1" });
    assert.equal(outcome.action, "ready", db.row.error);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(fromLocalUrl(db.row.resultFileUrl));
    const rows = [];
    workbook.worksheets[0].eachRow((row) => rows.push(Array.from(row.values.slice(1))));
    const lines = new Map();
    workbook.getWorksheet("Summary").eachRow((r) => lines.set(r.getCell(1).value, r.getCell(2).value));
    return { rows, lines, workbook };
  };

  test("Total Sales Report by Schools Name lists only the collections with school in the name, never Shipping, Poly Bag or No collection", async () => {
    const productsFile = await withCollections({ Boys: "Charter SCHOOLS", Girls: "Poly Bag" });
    const { rows, lines, workbook } = await buildReport("totalSalesSchools", productsFile);
    assert.deepEqual(rows, [
      ["Collection Name", "Location Name", "Total"],
      ["Collection Name", "Al Ain", "Total"],
      ["Charter SCHOOLS", -52.5, -52.5],
      ["Total", -52.5, -52.5],
    ]);
    assert.equal(lines.get("Total sales (grand total)"), -52.5);
    assert.equal(lines.has("Of which shipping"), false);
    assert.equal(workbook.worksheets[0].name, "Total Sales Report by Schools N"); // Excel cuts names at 31 characters
  });

  test("Total Sales Report by Without Schools Name lists every collection without school in the name, but never Shipping or Poly Bag", async () => {
    const productsFile = await withCollections({ Boys: "Charter SCHOOLS", Girls: "Baby Shop" });
    const { rows, lines } = await buildReport("totalSalesWithoutSchools", productsFile);
    assert.deepEqual(rows, [
      ["Collection Name", "Location Name", "Total"],
      ["Collection Name", "Head office", "Total"],
      ["Baby Shop", 105, 105],
      ["Total", 105, 105],
    ]);
    assert.equal(lines.get("Total sales (grand total)"), 105);
    assert.equal(lines.has("Of which shipping"), false);
    const poly = await buildReport("totalSalesWithoutSchools", await withCollections({ Boys: "Charter SCHOOLS", Girls: "Poly Bag" }));
    assert.deepEqual(poly.rows.map((r) => r[0]), ["Collection Name", "Collection Name", "Total"]); // only Poly Bag and Shipping were left
  });

  test("the Schools and Without Schools reports, with Shipping and Poly Bag, add up to Total Sales", async () => {
    const productsFile = await withCollections({ Boys: "Charter SCHOOLS", Girls: "Poly Bag" });
    const schools = await buildReport("totalSalesSchools", productsFile);
    const without = await buildReport("totalSalesWithoutSchools", productsFile);
    const whole = await buildReport("totalSalesMatrix", productsFile);
    const polyBag = 105; // Girls was renamed Poly Bag
    const shipping = 22;
    assert.equal(Math.round((schools.lines.get("Total sales (grand total)") + without.lines.get("Total sales (grand total)") + polyBag + shipping) * 100) / 100, whole.lines.get("Total sales (grand total)"));
  });

  test("items with no collection are in the Without Schools report as (No collection)", async () => {
    const noCollection = join(dir, "products-none.jsonl");
    await writeFile(noCollection, jsonl(PRODUCTS.filter((p) => !p.__parentId)));
    const { rows } = await buildReport("totalSalesWithoutSchools", noCollection);
    assert.deepEqual(rows.slice(2).map((r) => r[0]), ["(No collection)", "Total"]);
    const schools = await buildReport("totalSalesSchools", noCollection);
    assert.deepEqual(schools.rows.slice(2).map((r) => r[0]), ["Total"]);
  });

  test("school matches the singular and the plural, in any capitals, anywhere in the name", async () => {
    for (const title of ["Al Ittihad school", "Applied Technology School", "Pre-schools of Ajman"]) {
      const { rows } = await buildReport("totalSalesSchools", await withCollections({ Boys: title }));
      assert.equal(rows[2][0], title);
    }
    const { rows } = await buildReport("totalSalesSchools", await withCollections({ Boys: "Baby Shop", Girls: "Maid Uniforms" }));
    assert.deepEqual(rows, [["Collection Name", "Total"], ["Collection Name", "Total"], ["Total", 0]]); // no school, nothing to show
  });

  test("the headings are merged: the location heading spans the locations, the others span both header rows", async () => {
    const { sheet } = await build();
    assert.deepEqual(Object.values(sheet._merges).map((merge) => merge.range).sort(), ["A1:A2", "B1:C1", "D1:D2"]);
  });

  test("collections and locations are those that had a sale in the period, nothing else", async () => {
    // October has no sales at all: the matrix has no rows and no locations
    const { rows, outcome } = await build({ range: { start: "2026-09-30T20:00:00.000Z", end: "2026-10-31T19:59:59.000Z" }, localRange: { from: "2026-10-01", to: "2026-10-31", timeZone: "Asia/Muscat" } });
    assert.deepEqual(rows, [["Collection Name", "Total"], ["Collection Name", "Total"], ["Total", 0]]);
    assert.equal(outcome.rows, 0);
  });

  test("the grand total is the General Sales Report's Total Sales for the same dates", async () => {
    const { workbook } = await build();
    const lines = new Map();
    workbook.getWorksheet("Summary").eachRow((r) => lines.set(r.getCell(1).value, r.getCell(2).value));
    assert.equal(lines.get("Total sales (grand total)"), 74.5);
    assert.equal(lines.get("Collections (rows)"), 3);
    assert.equal(lines.get("Locations (columns)"), 2);
    assert.equal(lines.get("Of which shipping"), 22);
    const db = fakeDb({ ...files, params: JSON.stringify({ reportKey: "generalSales", range: RANGE, localRange: LOCAL, filters: {}, fields: ["totalSales"] }) });
    await generateReport({ db, admin: {}, jobId: "job1", deps: { fetchStaff: async () => new Map() } });
    const report = new ExcelJS.Workbook();
    await report.xlsx.readFile(fromLocalUrl(db.row.resultFileUrl));
    const sheet = report.getWorksheet("General Sales Report");
    let sum = 0;
    sheet.eachRow((row, i) => { if (i > 1) sum += row.getCell(1).value ?? 0; });
    assert.equal(Math.round(sum * 100) / 100, 74.5);
  });
});
