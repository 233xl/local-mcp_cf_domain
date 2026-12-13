import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import { createAgentHub } from "../../src/agents/hub.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createAuthService } from "../../src/core/auth.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { root, temporary } from "./backend-test-helpers.mjs";

test("canonical paths contain reads and writes across directory links", async t => {
  const dir = await temporary(t);
  const root = path.join(dir, "allowed");
  const outside = path.join(dir, "other");
  await mkdir(root);
  await mkdir(outside);
  await symlink(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const config = createRuntimeConfig({ cwd: root, env: { SECRET_KEY: randomUUID() } });
  await assert.rejects(config.resolveAllowedPath("link"), /outside/);
  await assert.rejects(config.resolveAllowedPath("link/new", { mustExist: false }), /outside/);
  assert.equal(await config.resolveAllowedPath("new", { mustExist: false }), path.join(await realpath(root), "new"));
});

test("upgraded read_file, write_file, edit_file, apply_patch, transfer_file and search_files work end to end", async t => {
  const dir = await temporary(t);
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: config.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  async function callOk(name, args) {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!res.isError, name + " failed: " + res.content[0].text);
    return res.structuredContent;
  }

  async function callErr(name, args) {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.equal(res.isError, true, name + " should have failed");
    return res.content[0].text;
  }

  // 1. write_file utf8 + read_file line-range & line numbers & byte offset
  const sampleText = ["alpha", "beta", "gamma", "delta", "epsilon"].join("\r\n") + "\r\n";
  await callOk("write_file", { path: "notes.txt", content: sampleText, mode: "create" });

  const lineSlice = await callOk("read_file", { path: "notes.txt", startLine: 2, endLine: 4, withLineNumbers: true });
  assert.equal(lineSlice.totalLines, 5);
  assert.equal(lineSlice.startLine, 2);
  assert.equal(lineSlice.endLine, 4);
  assert.equal(lineSlice.content, "2: beta\n3: gamma\n4: delta");

  const dshSlice = await callOk("read_file", { path: "notes.txt", offset: 2, limit: 3 });
  assert.equal(dshSlice.content, "2: beta\n3: gamma\n4: delta");
  const chunk1 = await callOk("read_file", { path: "notes.txt", byteOffset: 0, maxBytes: 7 });
  const chunk2 = await callOk("read_file", { path: "notes.txt", byteOffset: chunk1.nextOffset, maxBytes: 100 });
  assert.equal(chunk1.content + chunk2.content, sampleText);
  assert.equal(chunk2.eof, true);

  // 2. write_file base64 binary + append
  const binA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const binB = Buffer.from([0x1a, 0x0a, 0x00, 0x01]);
  await callOk("write_file", { path: "bin/img.bin", content: binA.toString("base64"), encoding: "base64", mode: "create" });
  const binAppend = await callOk("write_file", { path: "bin/img.bin", content: binB.toString("base64"), encoding: "base64", mode: "append" });
  assert.equal(binAppend.totalSize, binA.length + binB.length);
  assert.deepEqual(await readFile(path.join(dir, "bin/img.bin")), Buffer.concat([binA, binB]));

  // 3. edit_file: exact replace, CRLF preservation, atomic rollback on failure, line-range partial fill, dryRun
  const editPreview = await callOk("edit_file", { path: "notes.txt", old_string: "beta\ngamma", new_string: "BETA\nGAMMA", dryRun: true });
  assert.equal(editPreview.dryRun, true);
  assert.ok(editPreview.diff.includes("-beta"));
  assert.equal(await readFile(path.join(dir, "notes.txt"), "utf8"), sampleText);

  await callOk("edit_file", { path: "notes.txt", old_string: "beta\ngamma", new_string: "BETA\nGAMMA" });
  const afterEdit = await readFile(path.join(dir, "notes.txt"), "utf8");
  assert.ok(afterEdit.includes("BETA\r\nGAMMA\r\n"), "CRLF should be preserved");

  // Atomic failure: second edit does not exist -> first edit must NOT be written
  await callErr("edit_file", {
    path: "notes.txt",
    edits: [
      { old_string: "alpha", new_string: "SHOULD_NOT_COMMIT" },
      { old_string: "nonexistent-needle", new_string: "x" },
    ],
  });
  assert.ok((await readFile(path.join(dir, "notes.txt"), "utf8")).startsWith("alpha\r\n"));

  // Line-range partial fill
  await callOk("edit_file", { path: "notes.txt", startLine: 4, endLine: 4, content: "DELTA_NEW" });
  assert.ok((await readFile(path.join(dir, "notes.txt"), "utf8")).includes("DELTA_NEW\r\n"));

  // 4. apply_patch: Codex Begin/End Patch (Add + Update + Move + Delete) and unified diff
  const codexPatch = [
    "*** Begin Patch",
    "*** Add File: src/hello.js",
    "+export function greet(name) {",
    "+  return 'hi ' + name;",
    "+}",
    "*** Update File: notes.txt",
    "*** Move to: docs/notes-renamed.txt",
    "@@",
    " alpha",
    "-BETA",
    "+BETA_PATCHED",
    " GAMMA",
    "*** End Patch",
  ].join("\n");
  const patchRes = await callOk("apply_patch", { patch: codexPatch });
  assert.equal(patchRes.format, "codex");
  assert.equal(patchRes.summary.added, 1);
  assert.equal(patchRes.summary.moved, 1);
  assert.ok((await readFile(path.join(dir, "docs/notes-renamed.txt"), "utf8")).includes("BETA_PATCHED\r\n"));

  const unifiedDiff = [
    "--- a/src/hello.js",
    "+++ b/src/hello.js",
    "@@ -1,3 +1,3 @@",
    " export function greet(name) {",
    "-  return 'hi ' + name;",
    "+  return 'hello ' + name;",
    " }",
  ].join("\n");
  const uniRes = await callOk("apply_patch", { patch: unifiedDiff });
  assert.equal(uniRes.format, "unified");
  assert.ok((await readFile(path.join(dir, "src/hello.js"), "utf8")).includes("hello "));

  // Reject path escape in apply_patch
  await callErr("apply_patch", {
    patch: "*** Begin Patch\n*** Add File: ../escape.txt\n+bad\n*** End Patch",
  });

  // 5. transfer_file: write_chunk + read_chunk with SHA-256, stat, copy, move, delete, download_url
  const payloadBuf = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz".repeat(50));
  const fullSha = createHash("sha256").update(payloadBuf).digest("hex");
  const part1 = payloadBuf.subarray(0, 700);
  const part2 = payloadBuf.subarray(700);

  const w1 = await callOk("transfer_file", {
    action: "write_chunk",
    path: "xfer/blob.dat",
    offset: 0,
    truncate: true,
    dataBase64: part1.toString("base64"),
    expectedChunkSha256: createHash("sha256").update(part1).digest("hex"),
  });
  assert.equal(w1.nextOffset, 700);

  const w2 = await callOk("transfer_file", {
    action: "write_chunk",
    path: "xfer/blob.dat",
    offset: w1.nextOffset,
    eof: true,
    dataBase64: part2.toString("base64"),
    expectedFileSha256: fullSha,
  });
  assert.equal(w2.fileSha256, fullSha);

  const r1 = await callOk("transfer_file", { action: "read_chunk", path: "xfer/blob.dat", offset: 0, length: 900 });
  const r2 = await callOk("transfer_file", { action: "read_chunk", path: "xfer/blob.dat", offset: r1.nextOffset, length: 2000 });
  assert.equal(r2.eof, true);
  const reassembled = Buffer.concat([Buffer.from(r1.dataBase64, "base64"), Buffer.from(r2.dataBase64, "base64")]);
  assert.deepEqual(reassembled, payloadBuf);

  const st = await callOk("transfer_file", { action: "stat", path: "xfer/blob.dat" });
  assert.equal(st.exists, true);
  assert.equal(st.sha256, fullSha);

  await callOk("transfer_file", { action: "copy", path: "xfer/blob.dat", destination: "xfer/blob-copy.dat" });
  await callOk("transfer_file", { action: "move", path: "xfer/blob-copy.dat", destination: "xfer/blob-moved.dat" });
  await callOk("transfer_file", { action: "delete", path: "xfer/blob-moved.dat" });
  assert.equal((await callOk("transfer_file", { action: "stat", path: "xfer/blob-moved.dat" })).exists, false);

  // download_url via local ephemeral HTTP server
  const downloadBytes = Buffer.from("downloaded-payload-" + randomUUID());
  const dlServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(downloadBytes);
  });
  await new Promise(resolve => dlServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { dlServer.closeAllConnections?.(); dlServer.close(); });
  const dlPort = dlServer.address().port;
  const dlRes = await callOk("transfer_file", {
    action: "download_url",
    path: "xfer/from-http.bin",
    url: "http://127.0.0.1:" + dlPort + "/file.bin",
    expectedFileSha256: createHash("sha256").update(downloadBytes).digest("hex"),
  });
  assert.equal(dlRes.bytesWritten, downloadBytes.length);
  assert.deepEqual(await readFile(path.join(dir, "xfer/from-http.bin")), downloadBytes);

  // upload_url (raw PUT + multipart POST) via local ephemeral HTTP server
  let putReceived = null;
  let multipartReceived = "";
  const ulServer = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.method === "PUT") putReceived = body;
      else multipartReceived = body.toString("utf8");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, size: body.length }));
    });
  });
  await new Promise(resolve => ulServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { ulServer.closeAllConnections?.(); ulServer.close(); });
  const ulPort = ulServer.address().port;
  const putRes = await callOk("transfer_file", { action: "upload_url", path: "xfer/from-http.bin", url: "http://127.0.0.1:" + ulPort + "/put" });
  assert.equal(putRes.bytesSent, downloadBytes.length);
  assert.deepEqual(putReceived, downloadBytes);
  const postRes = await callOk("transfer_file", { action: "upload_url", path: "xfer/from-http.bin", url: "http://127.0.0.1:" + ulPort + "/form", multipartField: "file" });
  assert.equal(postRes.method, "POST");
  assert.ok(multipartReceived.includes('filename="from-http.bin"'));

  // 6. search_files: glob and content regex
  const globRes = await callOk("search_files", { path: ".", pattern: "*.js" });
  assert.ok(globRes.matches.some(m => m.path === "src/hello.js"));

  const grepRes = await callOk("search_files", { path: ".", query: "hello ' \\+", isRegex: true });
  assert.equal(grepRes.matches.length, 1);
  assert.equal(grepRes.matches[0].path, "src/hello.js");
  assert.equal(grepRes.matches[0].line, 2);
});

test("fast-search query builders, Everything loopback index acceleration, and zero-hit fallback", async t => {
  const { buildEverythingSearchQuery, extractMdfindSpec, fastSearchCandidateFiles } = await import("../../src/core/fast-search.js");

  const evQuery = buildEverythingSearchQuery("C:\\Users\\demo\\Documents", "*.pdf");
  assert.ok(evQuery.includes('"C:\\Users\\demo\\Documents\\"'));
  assert.ok(evQuery.includes("file:"));
  assert.ok(evQuery.includes('"*.pdf"'));
  assert.ok(evQuery.includes("!\\node_modules\\"));

  const mdPdf = extractMdfindSpec("**/*.pdf");
  assert.deepEqual(mdPdf, { predicate: 'kMDItemFSName == "*.pdf"c', authoritativeZero: true });
  const mdSub = extractMdfindSpec("renderer-src");
  assert.deepEqual(mdSub, { predicate: 'kMDItemFSName == "*renderer-src*"c', authoritativeZero: false });

  if (process.platform === "win32") {
    const dir = await realpath(await temporary(t));
    const sub = path.join(dir, "contracts");
    const nm = path.join(dir, "node_modules", "pkg");
    await mkdir(sub, { recursive: true });
    await mkdir(nm, { recursive: true });
    const contractFile = path.join(sub, "q4-agreement.txt");
    const ignoredFile = path.join(nm, "q4-agreement.txt");
    const secretEnv = path.join(dir, ".env");
    await writeFile(contractFile, "Signed Q4 contract Clause 42\n");
    await writeFile(ignoredFile, "node_modules noise\n");
    await writeFile(secretEnv, "SECRET_KEY=hidden\n");

    let fakeResults = [
      { type: "file", path: sub, name: "q4-agreement.txt" },
      { type: "file", path: nm, name: "q4-agreement.txt" },
      { type: "file", path: dir, name: ".env" },
    ];

    const srv = createHttpServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      const s = u.searchParams.get("search") || "";
      res.writeHead(200, { "content-type": "application/json" });
      if (!s) {
        res.end(JSON.stringify({ totalResults: 1200, results: [] }));
        return;
      }
      res.end(JSON.stringify({ totalResults: fakeResults.length, results: fakeResults }));
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    t.after(() => { srv.closeAllConnections?.(); srv.close(); });

    const prevHttp = process.env.EVERYTHING_HTTP_URL;
    const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    process.env.EVERYTHING_HTTP_URL = ["http", "://127.0.0.1:", String(srv.address().port)].join("");
    process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
    t.after(() => {
      if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
      else process.env.EVERYTHING_HTTP_URL = prevHttp;
      if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
      else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
    });

    const fastRes = await fastSearchCandidateFiles({
      rootDir: dir,
      pattern: "*agreement*",
      includeHidden: false,
      maxResults: 20,
      assertPublicPath: (p) => {
        if (path.basename(p) === ".env") throw new Error("blocked");
      },
      matchesFilePattern: (rel, name) => name.includes("agreement") || rel.includes("agreement"),
      skipDirs: new Set(["node_modules", ".git"]),
      artifactDir: dir,
      allowedRoots: [dir],
    });
    assert.ok(fastRes);
    assert.equal(fastRes.engine, "everything");
    assert.deepEqual(fastRes.matches.map((m) => m.path), ["contracts/q4-agreement.txt"]);

    const config = createRuntimeConfig({
      cwd: dir,
      env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
    });
    const registry = createToolRegistry({
      config,
      auth: createAuthService({ config }),
      audit: createAuditLogger({ auditDir: config.state.auditDir }),
      agentHub: createAgentHub({ baseDir: path.join(dir, "tasks"), defaultCwd: dir, providers: new Map() }),
    });

    const hitRes = await registry.callTool(
      { params: { name: "search_files", arguments: { path: dir, pattern: "*.txt", query: "Clause 42" } } },
      { kind: "secret-key" }
    );
    assert.equal(hitRes.isError, undefined);
    assert.equal(hitRes.structuredContent.engine, "everything");
    assert.equal(hitRes.structuredContent.count, 1);
    assert.equal(hitRes.structuredContent.matches[0].path, "contracts/q4-agreement.txt");

    fakeResults = [];
    const freshFile = path.join(sub, "brand-new.txt");
    await writeFile(freshFile, "fresh\n");
    const fallbackRes = await registry.callTool(
      { params: { name: "search_files", arguments: { path: dir, pattern: "brand-new.txt" } } },
      { kind: "secret-key" }
    );
    assert.equal(fallbackRes.isError, undefined);
    assert.equal(fallbackRes.structuredContent.count, 1);
    assert.equal(fallbackRes.structuredContent.matches[0].path, "contracts/brand-new.txt");
  }
});

test("search_files filters, time ranges, maxDepth, sorting, metadata, and cross-platform query builders", async t => {
  const {
    normalizeExtensions,
    parseTimeFilter,
    normalizeSearchOptions,
    windowsFileTimeToMs,
  } = await import("../../src/core/search-filters.js");
  const { buildEverythingSearchQuery, extractMdfindSpec } = await import("../../src/core/fast-search.js");

  // 1. Unit checks for filter normalization and time parsing
  assert.deepEqual(normalizeExtensions(["pdf", ".PNG", "*.JPG", " .tar.gz ", "", "pdf"]), [
    "pdf",
    "png",
    "jpg",
    "tar.gz",
  ]);

  const fixedNow = Date.parse("2026-12-08T12:00:00.000Z");
  assert.equal(parseTimeFilter("24h", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 24 * 3600 * 1000);
  assert.equal(parseTimeFilter("7d", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 7 * 86400 * 1000);
  assert.equal(parseTimeFilter("-30m", "modifiedAfter", { nowMs: fixedNow }), fixedNow - 30 * 60 * 1000);
  assert.equal(
    parseTimeFilter("2026-12-01", "modifiedAfter", { boundary: "after", nowMs: fixedNow }),
    Date.parse("2026-12-01T00:00:00.000Z")
  );
  assert.equal(
    parseTimeFilter("2026-12-01", "modifiedBefore", { boundary: "before", nowMs: fixedNow }),
    Date.parse("2026-12-01T23:59:59.999Z")
  );
  assert.throws(() => parseTimeFilter("not-a-valid-date", "modifiedAfter"), /Invalid time filter/);

  // 2026-01-01T00:00:00.000Z in Windows FILETIME (100ns ticks since 1601-01-01)
  const expected2026Ms = Date.parse("2026-01-01T00:00:00.000Z");
  const ft2026 = String(BigInt(expected2026Ms) * 10000n + 116444736000000000n);
  assert.equal(windowsFileTimeToMs(ft2026), expected2026Ms);
  assert.equal(windowsFileTimeToMs("0"), null);
  assert.equal(windowsFileTimeToMs("18446744073709551615"), null);
  assert.equal(windowsFileTimeToMs(""), null);

  assert.throws(() => normalizeSearchOptions({}), /Provide at least one search or filter criterion/);
  assert.throws(() => normalizeSearchOptions({ fileType: "dir", query: "hello" }), /Cannot combine fileType="dir"/);
  const depthOnlyOpts = normalizeSearchOptions({ maxDepth: 2, sortBy: "mtime", sortOrder: "asc" });
  assert.equal(depthOnlyOpts.maxDepth, 2);
  assert.equal(depthOnlyOpts.sortBy, "mtime");
  assert.equal(depthOnlyOpts.sortOrder, "asc");

  // 2. Cross-platform index query builders (Windows Everything + macOS Spotlight mdfind)
  const evDirQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "", { fileType: "dir" });
  assert.ok(evDirQuery.includes("folder:"));
  assert.ok(!evDirQuery.includes("file:"));
  const evExtQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "", {
    fileType: "file",
    extensions: [".PDF", "png"],
  });
  assert.ok(evExtQuery.includes("file:"));
  assert.ok(evExtQuery.includes("ext:pdf;png"));
  const evAnyQuery = buildEverythingSearchQuery("C:\\Work\\Docs", "report", { fileType: "any" });
  assert.ok(!evAnyQuery.includes("file:") && !evAnyQuery.includes("folder:"));

  const mdExt = extractMdfindSpec("", { extensions: [".pdf", "png"] });
  assert.equal(mdExt.predicate, '(kMDItemFSName == "*.pdf"c || kMDItemFSName == "*.png"c)');
  const mdDirAndTime = extractMdfindSpec("", {
    fileType: "dir",
    modifiedAfterMs: Date.parse("2026-12-01T00:00:00.000Z"),
    createdBeforeMs: Date.parse("2026-12-08T00:00:00.000Z"),
  });
  assert.ok(mdDirAndTime.predicate.includes('kMDItemContentType == "public.folder"'));
  assert.ok(mdDirAndTime.predicate.includes("kMDItemFSContentChangeDate >= $time.iso(2026-12-01T00:00:00Z)"));
  assert.ok(mdDirAndTime.predicate.includes("kMDItemFSCreationDate <= $time.iso(2026-12-08T00:00:00Z)"));
  assert.equal(mdDirAndTime.authoritativeZero, false);

  // 3. End-to-end search_files against a real 3-level directory tree (fallback walk)
  const dir = await realpath(await temporary(t));
  const sub1 = path.join(dir, "sub1");
  const sub2 = path.join(dir, "sub2");
  const deep = path.join(sub1, "deep");
  await mkdir(deep, { recursive: true });
  await mkdir(sub2, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const fOldestRoot = path.join(dir, "root-oldest.pdf");
  const fNewPng = path.join(dir, "root-new.png");
  const fMidPdf = path.join(sub1, "mid.pdf");
  const fMidTxt = path.join(sub1, "mid.txt");
  const fDeepVeryOld = path.join(deep, "very-old.pdf");
  const fDeepTxt = path.join(deep, "deep.txt");

  await writeFile(fOldestRoot, "1234567890");
  await writeFile(fNewPng, "x".repeat(500));
  await writeFile(fMidPdf, "y".repeat(120));
  await writeFile(fMidTxt, "line1\nfound target-needle in depth 2\n");
  await writeFile(fDeepVeryOld, "old");
  await writeFile(fDeepTxt, "found target-needle in depth 3\n");

  await utimes(fOldestRoot, nowSec - 10 * 86400, nowSec - 10 * 86400);
  await utimes(fNewPng, nowSec - 3600, nowSec - 3600);
  await utimes(fMidPdf, nowSec - 3 * 86400, nowSec - 3 * 86400);
  await utimes(fMidTxt, nowSec - 2 * 86400, nowSec - 2 * 86400);
  await utimes(fDeepVeryOld, nowSec - 30 * 86400, nowSec - 30 * 86400);
  await utimes(fDeepTxt, nowSec - 1800, nowSec - 1800);

  const stateDir = await realpath(await temporary(t));
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const callSearch = (argumentsObj) =>
    registry.callTool({ params: { name: "search_files", arguments: argumentsObj } }, { kind: "secret-key" });

  // Reference scenario: earliest files within 2 levels
  const earliestDepth2 = await callSearch({
    path: dir,
    maxDepth: 2,
    sortBy: "mtime",
    sortOrder: "asc",
    maxResults: 2,
  });
  assert.equal(earliestDepth2.isError, undefined);
  assert.equal(earliestDepth2.structuredContent.truncated, true);
  assert.deepEqual(
    earliestDepth2.structuredContent.matches.map((m) => m.path),
    ["root-oldest.pdf", "sub1/mid.pdf"]
  );
  const firstMatch = earliestDepth2.structuredContent.matches[0];
  assert.equal(firstMatch.isDirectory, false);
  assert.equal(firstMatch.size, 10);
  assert.ok(typeof firstMatch.mtime === "string" && !Number.isNaN(Date.parse(firstMatch.mtime)));
  assert.ok(typeof firstMatch.birthtime === "string" && !Number.isNaN(Date.parse(firstMatch.birthtime)));

  // Extension filter with mixed case and leading dots
  const extRes = await callSearch({ path: dir, extensions: [".PDF", "png"], sortBy: "size", sortOrder: "desc" });
  assert.equal(extRes.isError, undefined);
  assert.deepEqual(
    extRes.structuredContent.matches.map((m) => m.path),
    ["root-new.png", "sub1/mid.pdf", "root-oldest.pdf", "sub1/deep/very-old.pdf"]
  );

  // Relative time filter: modifiedAfter / modifiedBefore
  const recentRes = await callSearch({ path: dir, modifiedAfter: "5d", sortBy: "mtime", sortOrder: "desc" });
  assert.equal(recentRes.isError, undefined);
  const recentPaths = recentRes.structuredContent.matches.map((m) => m.path);
  assert.ok(recentPaths.includes("sub1/deep/deep.txt"));
  assert.ok(recentPaths.includes("root-new.png"));
  assert.ok(!recentPaths.includes("root-oldest.pdf"));
  assert.ok(!recentPaths.includes("sub1/deep/very-old.pdf"));

  const olderRes = await callSearch({ path: dir, modifiedBefore: "5d", sortBy: "mtime", sortOrder: "asc" });
  assert.equal(olderRes.isError, undefined);
  assert.deepEqual(
    olderRes.structuredContent.matches.map((m) => m.path),
    ["sub1/deep/very-old.pdf", "root-oldest.pdf"]
  );

  // Created time filter (allow 2h window: macOS APFS clamps birthtime to utimes mtime of nowSec - 3600)
  const createdHit = await callSearch({ path: dir, extensions: ["png"], createdAfter: "2h" });
  assert.equal(createdHit.isError, undefined);
  assert.deepEqual(createdHit.structuredContent.matches.map((m) => m.path), ["root-new.png"]);
  const createdMiss = await callSearch({ path: dir, extensions: ["png"], createdBefore: "1d" });
  assert.equal(createdMiss.isError, undefined);
  assert.equal(createdMiss.structuredContent.count, 0);

  // fileType: dir and any with maxDepth
  const dirOnly = await callSearch({ path: dir, fileType: "dir", maxDepth: 1, sortBy: "name", sortOrder: "asc" });
  assert.equal(dirOnly.isError, undefined);
  assert.deepEqual(dirOnly.structuredContent.matches.map((m) => m.path), ["sub1", "sub2"]);
  assert.ok(dirOnly.structuredContent.matches.every((m) => m.isDirectory === true && m.size === 0));

  const anyDepth1 = await callSearch({ path: dir, fileType: "any", maxDepth: 1, sortBy: "name", sortOrder: "desc" });
  assert.equal(anyDepth1.isError, undefined);
  assert.deepEqual(
    anyDepth1.structuredContent.matches.map((m) => m.path),
    ["sub2", "sub1", "root-oldest.pdf", "root-new.png"]
  );

  // Relevance sort
  const relSort = await callSearch({ path: dir, pattern: "mid", sortBy: "relevance" });
  assert.equal(relSort.isError, undefined);
  assert.ok(relSort.structuredContent.matches.length === 2);
  assert.ok(relSort.structuredContent.matches.every((m) => m.path.startsWith("sub1/mid.")));

  // Content search combined with extensions + maxDepth + metadata
  const contentDepth2 = await callSearch({
    path: dir,
    query: "target-needle",
    extensions: ["txt"],
    maxDepth: 2,
  });
  assert.equal(contentDepth2.isError, undefined);
  assert.equal(contentDepth2.structuredContent.count, 1);
  assert.equal(contentDepth2.structuredContent.matches[0].path, "sub1/mid.txt");
  assert.equal(contentDepth2.structuredContent.matches[0].line, 2);
  assert.equal(contentDepth2.structuredContent.matches[0].isDirectory, false);
  assert.ok(contentDepth2.structuredContent.matches[0].size > 0);
  assert.ok(typeof contentDepth2.structuredContent.matches[0].mtime === "string");

  // Error handling for invalid filter inputs
  const badDate = await callSearch({ path: dir, modifiedAfter: "yesterday-ish" });
  assert.equal(badDate.isError, true);
  const badDirQuery = await callSearch({ path: dir, fileType: "dir", query: "target-needle" });
  assert.equal(badDirQuery.isError, true);
});

test("Everything HTTP index reuses FILETIME metadata, pushes sort/ext/folder, and falls back safely on truncated maxDepth", async t => {
  if (process.platform !== "win32") return;

  const dir = await realpath(await temporary(t));
  const sub = path.join(dir, "reports");
  const deep = path.join(sub, "archive");
  await mkdir(deep, { recursive: true });
  const f1 = path.join(dir, "alpha.pdf");
  const f2 = path.join(sub, "beta.pdf");
  const f3 = path.join(deep, "gamma.pdf");
  await writeFile(f1, "a".repeat(50));
  await writeFile(f2, "b".repeat(200));
  await writeFile(f3, "c".repeat(10));

  const toFt = (iso) => String(BigInt(Date.parse(iso)) * 10000n + 116444736000000000n);
  const seenUrls = [];
  let mockTotal = 4;
  let mockResults = [
    {
      type: "file",
      path: dir,
      name: "alpha.pdf",
      size: "50",
      date_modified: toFt("2026-12-02T10:00:00.000Z"),
      date_created: toFt("2026-12-01T08:00:00.000Z"),
    },
    {
      type: "file",
      path: sub,
      name: "beta.pdf",
      size: "200",
      date_modified: toFt("2026-12-05T10:00:00.000Z"),
      date_created: toFt("2026-12-04T08:00:00.000Z"),
    },
    {
      type: "file",
      path: deep,
      name: "gamma.pdf",
      size: "10",
      date_modified: toFt("2026-11-01T10:00:00.000Z"),
      date_created: toFt("2026-11-01T08:00:00.000Z"),
    },
    {
      type: "folder",
      path: dir,
      name: "reports",
      date_modified: toFt("2026-12-06T10:00:00.000Z"),
      date_created: toFt("2026-12-01T07:00:00.000Z"),
    },
  ];

  const srv = createHttpServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const s = u.searchParams.get("search") || "";
    res.writeHead(200, { "content-type": "application/json" });
    if (!s) {
      res.end(JSON.stringify({ totalResults: 1200, results: [] }));
      return;
    }
    seenUrls.push(u);
    res.end(JSON.stringify({ totalResults: mockTotal, results: mockResults }));
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });

  const prevHttp = process.env.EVERYTHING_HTTP_URL;
  const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
  process.env.EVERYTHING_HTTP_URL = ["http", "://127.0.0.1:", String(srv.address().port)].join("");
  process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
  t.after(() => {
    if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
    else process.env.EVERYTHING_HTTP_URL = prevHttp;
    if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
  });

  const stateDir = await realpath(await temporary(t));
  const config = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1" },
  });
  const registry = createToolRegistry({
    config,
    auth: createAuthService({ config }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: dir, providers: new Map() }),
  });

  const evRes = await registry.callTool(
    {
      params: {
        name: "search_files",
        arguments: {
          path: dir,
          extensions: ["pdf"],
          maxDepth: 2,
          sortBy: "mtime",
          sortOrder: "asc",
        },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(evRes.isError, undefined);
  assert.equal(evRes.structuredContent.engine, "everything");
  assert.deepEqual(
    evRes.structuredContent.matches.map((m) => m.path),
    ["alpha.pdf", "reports/beta.pdf"]
  );
  assert.equal(evRes.structuredContent.matches[0].mtime, "2026-12-02T10:00:00.000Z");
  assert.equal(evRes.structuredContent.matches[0].birthtime, "2026-12-01T08:00:00.000Z");
  assert.equal(evRes.structuredContent.matches[0].size, 50);
  assert.equal(evRes.structuredContent.matches[0].isDirectory, false);

  const lastQuery = seenUrls[seenUrls.length - 1];
  assert.equal(lastQuery.searchParams.get("sort"), "date_modified");
  assert.equal(lastQuery.searchParams.get("ascending"), "1");
  assert.equal(lastQuery.searchParams.get("date_modified_column"), "1");
  assert.equal(lastQuery.searchParams.get("date_created_column"), "1");
  assert.ok(lastQuery.searchParams.get("search").includes("ext:pdf"));

  // Directory search through Everything HTTP
  const evDirRes = await registry.callTool(
    { params: { name: "search_files", arguments: { path: dir, fileType: "dir" } } },
    { kind: "secret-key" }
  );
  assert.equal(evDirRes.isError, undefined);
  assert.equal(evDirRes.structuredContent.engine, "everything");
  assert.deepEqual(evDirRes.structuredContent.matches.map((m) => m.path), ["reports"]);
  assert.equal(evDirRes.structuredContent.matches[0].isDirectory, true);
  assert.equal(evDirRes.structuredContent.matches[0].size, 0);

  // Truncated rawTotal with maxDepth must fall back to walk so shallow files are never lost
  mockTotal = 9999;
  mockResults = [
    {
      type: "file",
      path: deep,
      name: "gamma.pdf",
      size: "10",
      date_modified: toFt("2026-11-01T10:00:00.000Z"),
      date_created: toFt("2026-11-01T08:00:00.000Z"),
    },
  ];
  const fallbackOnTruncated = await registry.callTool(
    {
      params: {
        name: "search_files",
        arguments: { path: dir, extensions: ["pdf"], maxDepth: 2, sortBy: "name", sortOrder: "asc" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(fallbackOnTruncated.isError, undefined);
  assert.equal(fallbackOnTruncated.structuredContent.engine, "walk");
  assert.deepEqual(
    fallbackOnTruncated.structuredContent.matches.map((m) => m.path),
    ["alpha.pdf", "reports/beta.pdf"]
  );
});

test("Linux locate search reports truncation so pattern matches past the cap fall back to the walk", async t => {
  if (process.platform === "win32") return;
  const { searchViaLocate } = await import("../../src/core/fast-search.js");
  const dir = await realpath(await temporary(t));
  const names = [];
  for (let i = 1; i <= 12; i += 1) {
    const name = `file-${String(i).padStart(2, "0")}.txt`;
    names.push(name);
    await writeFile(path.join(dir, name), "x\n");
  }
  // Fake plocate: honors -l and prints paths under the prefix in name order.
  const fakeBin = path.join(dir, "fake-plocate");
  await writeFile(fakeBin, [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const args = process.argv.slice(2);",
    "let limit = Infinity; let prefix = '';",
    "for (let i = 0; i < args.length; i += 1) {",
    "  if (args[i] === '-l') limit = Number(args[i + 1]);",
    "  if (args[i] === '--') prefix = args[i + 1];",
    "}",
    "const root = prefix.replace(/\\/$/, '');",
    "const entries = fs.readdirSync(root).sort().map((name) => path.join(root, name));",
    "process.stdout.write(entries.slice(0, limit).join('\\n') + '\\n');",
    "",
  ].join("\n"));
  await chmod(fakeBin, 0o755);

  const capped = await searchViaLocate({ rootDir: dir, fetchLimit: 5, bin: fakeBin });
  assert.ok(capped, "locate result expected");
  assert.equal(capped.rawFetchedCount, 5);
  assert.ok(capped.rawTotal > capped.rawFetchedCount, "truncation must be visible to the caller");
  assert.equal(capped.items.length, 5);

  const complete = await searchViaLocate({ rootDir: dir, fetchLimit: 50, bin: fakeBin });
  assert.ok(complete, "locate result expected");
  assert.equal(complete.rawTotal, complete.rawFetchedCount);
});

test("fast-search internal batch paging, post-filter truncation, authoritativeZero, and search_files/list_directory/read_file/apply_patch regression", async t => {
  const { buildEverythingSearchQuery, extractMdfindSpec, fastSearchCandidateFiles } = await import("../../src/core/fast-search.js");

  // 1. Everything query builder avoids self-excluding root inside skipDirs and normalizes slash paths
  const distQuery = buildEverythingSearchQuery("C:\\repo\\dist", "src/foo");
  assert.ok(!distQuery.includes("!\\dist\\"), "must not exclude rootDir's own dist segment");
  assert.ok(distQuery.includes('path:"src\\foo"'), "must normalize / to \\ for Everything path query");

  // 2. extractMdfindSpec clears authoritativeZero when pattern cannot be pushed down
  const unpushedMd = extractMdfindSpec("file?.txt", { extensions: ["txt"] });
  assert.equal(unpushedMd.authoritativeZero, false);

  // 3. Windows Everything internal paging finds valid hits past 550 filtered-out items and avoids false authoritativeZero
  if (process.platform === "win32") {
    const dir = await realpath(await temporary(t));
    const nmDir = path.join(dir, "node_modules", "pkg");
    const srcDir = path.join(dir, "src");
    await mkdir(nmDir, { recursive: true });
    await mkdir(srcDir, { recursive: true });
    const validFiles = [];
    for (let i = 1; i <= 4; i += 1) {
      const f = path.join(srcDir, `hit-${i}.txt`);
      validFiles.push(f);
      await writeFile(f, `line-${i}\n`, "utf8");
    }

    const totalRaw = 554;
    const allMockItems = [];
    for (let i = 0; i < 550; i += 1) {
      allMockItems.push({ type: "file", path: nmDir, name: `noise-${i}.txt` });
    }
    for (let i = 1; i <= 4; i += 1) {
      allMockItems.push({ type: "file", path: srcDir, name: `hit-${i}.txt` });
    }

    let mode = "paged";
    const srv = createHttpServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      const s = u.searchParams.get("search") || "";
      res.writeHead(200, { "content-type": "application/json" });
      if (!s) {
        res.end(JSON.stringify({ totalResults: 1000, results: [] }));
        return;
      }
      if (mode === "paged") {
        const off = Number(u.searchParams.get("offset") || 0);
        const cnt = Number(u.searchParams.get("count") || 500);
        res.end(JSON.stringify({ totalResults: totalRaw, results: allMockItems.slice(off, off + cnt) }));
        return;
      }
      if (mode === "capped_false_zero") {
        // Simulates capped server returning 1 filtered-out item with totalResults=9999
        res.end(JSON.stringify({ totalResults: 9999, results: [allMockItems[0]] }));
      }
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    t.after(() => { srv.closeAllConnections?.(); srv.close(); });

    const prevHttp = process.env.EVERYTHING_HTTP_URL;
    const prevForce = process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
    process.env.EVERYTHING_HTTP_URL = `http://127.0.0.1:${srv.address().port}`;
    process.env.LOCAL_MCP_FORCE_FAST_SEARCH = "1";
    t.after(() => {
      if (prevHttp === undefined) delete process.env.EVERYTHING_HTTP_URL;
      else process.env.EVERYTHING_HTTP_URL = prevHttp;
      if (prevForce === undefined) delete process.env.LOCAL_MCP_FORCE_FAST_SEARCH;
      else process.env.LOCAL_MCP_FORCE_FAST_SEARCH = prevForce;
    });

    const pagedRes = await fastSearchCandidateFiles({
      rootDir: dir,
      pattern: "src/*.txt",
      maxResults: 20,
      assertPublicPath: () => {},
      matchesFilePattern: (rel) => rel.startsWith("src/") && rel.endsWith(".txt"),
      skipDirs: new Set(["node_modules", ".git"]),
      artifactDir: dir,
      allowedRoots: [dir],
    });
    assert.ok(pagedRes);
    assert.equal(pagedRes.truncated, false);
    assert.deepEqual(
      pagedRes.matches.map((m) => m.path),
      ["src/hit-1.txt", "src/hit-2.txt", "src/hit-3.txt", "src/hit-4.txt"]
    );

    // When server is capped and filtered results are 0, must degrade to null (walk) instead of false authoritativeZero
    mode = "capped_false_zero";
    const degraded = await fastSearchCandidateFiles({
      rootDir: dir,
      pattern: "src/*.txt",
      maxResults: 20,
      assertPublicPath: () => {},
      matchesFilePattern: (rel) => rel.startsWith("src/") && rel.endsWith(".txt"),
      skipDirs: new Set(["node_modules", ".git"]),
      artifactDir: dir,
      allowedRoots: [dir],
    });
    assert.equal(degraded, null);
  }

  // 4. End-to-end search_files offset pagination (file + content), list_directory pagination + .env boundary, read_file & apply_patch
  const workDir = await realpath(await temporary(t));
  for (let i = 1; i <= 7; i += 1) {
    await writeFile(path.join(workDir, `doc-${i}.txt`), i <= 5 ? `alpha-token line ${i}\n` : `other ${i}\n`, "utf8");
  }
  await writeFile(path.join(workDir, ".env"), "SECRET=1\n", "utf8");
  await writeFile(path.join(workDir, "longline.dat"), "A".repeat(400) + "\nsecond\n", "utf8");
  await writeFile(path.join(workDir, "blankpatch.txt"), "top\n\nold\nbottom\n", "utf8");

  const stateDir = await realpath(await temporary(t));
  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: { SECRET_KEY: randomUUID(), ALLOW_WRITES: "1", LOCAL_MCP_DISABLE_FAST_SEARCH: "1" },
  });
  const registry = createToolRegistry({
    config: cfg,
    auth: createAuthService({ config: cfg }),
    audit: createAuditLogger({ auditDir: path.join(stateDir, "audit") }),
    agentHub: createAgentHub({ baseDir: path.join(stateDir, "tasks"), defaultCwd: workDir, providers: new Map() }),
  });
  const callOk = async (name, args) => {
    const res = await registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    assert.ok(!res.isError, `${name} failed: ${res.content[0].text}`);
    return res.structuredContent;
  };

  // search_files file-mode pagination
  const sp1 = await callOk("search_files", { path: workDir, pattern: "doc-*.txt", maxResults: 3, offset: 0 });
  const sp2 = await callOk("search_files", { path: workDir, pattern: "doc-*.txt", maxResults: 3, offset: sp1.nextOffset });
  const sp3 = await callOk("search_files", { path: workDir, pattern: "doc-*.txt", maxResults: 3, offset: sp2.nextOffset });
  assert.equal(sp1.hasMore, true);
  assert.equal(sp1.nextOffset, 3);
  assert.equal(sp2.hasMore, true);
  assert.equal(sp2.nextOffset, 6);
  assert.equal(sp3.hasMore, false);
  assert.equal(sp3.nextOffset, null);
  assert.equal(sp3.count, 1);
  assert.equal(new Set([...sp1.matches, ...sp2.matches, ...sp3.matches].map((m) => m.path)).size, 7);

  // search_files content-mode pagination
  const cp1 = await callOk("search_files", { path: workDir, query: "alpha-token", maxResults: 2, offset: 0 });
  const cp2 = await callOk("search_files", { path: workDir, query: "alpha-token", maxResults: 2, offset: cp1.nextOffset });
  const cp3 = await callOk("search_files", { path: workDir, query: "alpha-token", maxResults: 2, offset: cp2.nextOffset });
  assert.equal(cp1.hasMore, true);
  assert.equal(cp2.hasMore, true);
  assert.equal(cp3.hasMore, false);
  assert.equal(cp3.count, 1);

  // list_directory pagination & .env boundary (9 visible files: doc-1..7 + longline.dat + blankpatch.txt)
  const ld1 = await callOk("list_directory", { path: workDir, limit: 5, offset: 0 });
  const ld2 = await callOk("list_directory", { path: workDir, limit: 5, offset: ld1.nextOffset });
  assert.equal(ld1.hasMore, true);
  assert.equal(ld1.entries.length, 5);
  assert.equal(ld2.hasMore, false);
  assert.equal(ld2.entries.length, 4);
  assert.ok(!ld2.entries.some((e) => e.name === ".env"));

  // read_file single-line byteLimit & startLine > totalLines
  const singleLineRead = await callOk("read_file", { path: "longline.dat", startLine: 1, maxBytes: 100 });
  assert.ok(singleLineRead.bytesRead <= 100);
  assert.equal(singleLineRead.truncated, true);
  assert.equal(singleLineRead.lineTruncated, true);
  assert.equal(singleLineRead.nextLine, 1);

  const pastEof = await callOk("read_file", { path: "longline.dat", startLine: 99 });
  assert.equal(pastEof.linesRead, 0);
  assert.equal(pastEof.startLine, 0);
  assert.equal(pastEof.endLine, 0);
  assert.equal(pastEof.eof, true);
  assert.equal(pastEof.truncated, false);

  // apply_patch unified diff with bare blank context line & malformed line rejection
  const blankDiff = [
    "--- a/blankpatch.txt",
    "+++ b/blankpatch.txt",
    "@@ -1,4 +1,4 @@",
    " top",
    "",
    "-old",
    "+new",
    " bottom",
  ].join("\n");
  await callOk("apply_patch", { patch: blankDiff });
  assert.equal(await readFile(path.join(workDir, "blankpatch.txt"), "utf8"), "top\n\nnew\nbottom\n");

  const badDiffRes = await registry.callTool(
    {
      params: {
        name: "apply_patch",
        arguments: { patch: "--- a/blankpatch.txt\n+++ b/blankpatch.txt\n@@ -1,2 +1,2 @@\n top\nbad-unprefixed\n" },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(badDiffRes.isError, true);
});

test("truncation metadata and error visibility in context-discovery, AgentStore, RuntimeManager.readLogsPage, and run_command", async t => {
  const { parseGuideRaw } = await import("../../src/core/context-discovery.js");
  const { AgentStore } = await import("../../src/agents/store.js");

  // 1. parseGuideRaw reports totalRules and truncated when > 30 rules
  const manyRules = Array.from({ length: 35 }, (_, i) => `- Rule ${i + 1}`).join("\n");
  const guideState = parseGuideRaw(manyRules, "GUIDE.md");
  assert.equal(guideState.rules.length, 30);
  assert.equal(guideState.totalRules, 35);
  assert.equal(guideState.truncated, true);

  // 2. AgentStore backs up corrupt inbox.json before writing and readInbox reports totalCount/hasOlder/truncated
  const baseDir = await realpath(await temporary(t));
  const store = new AgentStore(baseDir);
  await writeFile(store.inboxPath, "{corrupt-json", "utf8");
  store.enqueueMessage({ toAgent: "worker-a", fromAgent: "coord", title: "m1", content: "c1" });
  const hubEntries = await readdir(store.hubDir);
  assert.ok(hubEntries.some((f) => f.startsWith("inbox.json.corrupt-")), "corrupt inbox.json must be backed up");
  store.enqueueMessage({ toAgent: "worker-a", fromAgent: "coord", title: "m2", content: "c2" });
  store.enqueueMessage({ toAgent: "worker-a", fromAgent: "coord", title: "m3", content: "c3" });
  const inboxPage = store.readInbox("worker-a", { markRead: false, limit: 2 });
  assert.equal(inboxPage.returnedCount, 2);
  assert.equal(inboxPage.totalCount, 3);
  assert.equal(inboxPage.hasOlder, true);
  assert.equal(inboxPage.truncated, true);

  // 3. RuntimeManager.readLogsPage exposes truncation metadata while readLogs stays array
  const rmDir = await realpath(await temporary(t));
  const rm = new RuntimeManager(path.resolve("."), { dataDir: rmDir });
  const auditLines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ time: `2026-12-12T00:00:0${i}Z`, tool: "read_file", ok: true }));
  await mkdir(rm.auditDir, { recursive: true });
  await writeFile(path.join(rm.auditDir, "actions.jsonl"), auditLines.join("\n") + "\n", "utf8");
  const logsPage = rm.readLogsPage("audit", 3);
  assert.equal(logsPage.records.length, 3);
  assert.equal(logsPage.totalCount, 5);
  assert.equal(logsPage.truncated, true);
  assert.equal(logsPage.omittedCount, 2);
  assert.equal(rm.readLogs("audit", 3).length, 3);

  // 4. run_command timeout sets exitCode=124, timedOut=true, and non-empty stderr
  const cfg = createRuntimeConfig({
    cwd: baseDir,
    env: { SECRET_KEY: randomUUID(), ALLOW_SHELL: "1", ALLOW_UNSAFE_SHELL: "1" },
  });
  const registry = createToolRegistry({
    config: cfg,
    auth: createAuthService({ config: cfg }),
    audit: createAuditLogger({ auditDir: cfg.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(baseDir, "tasks"), defaultCwd: baseDir, providers: new Map() }),
  });
  const timeoutRes = await registry.callTool(
    {
      params: {
        name: "run_command",
        arguments: { command: [process.execPath, "-e", "setTimeout(() => {}, 5000)"], timeoutMs: 1000 },
      },
    },
    { kind: "secret-key" }
  );
  assert.equal(timeoutRes.isError, undefined);
  assert.equal(timeoutRes.structuredContent.exitCode, 124);
  assert.equal(timeoutRes.structuredContent.timedOut, true);
  assert.ok(timeoutRes.structuredContent.stderr.text.includes("timed out"));
});

test("Registry Ajv returns explicit field errors and edit_file / transfer_file enforce destructive safety guards", async (t) => {
  const dir = await temporary(t);
  const cfg = createRuntimeConfig({
    cwd: dir,
    env: { SECRET_KEY: randomUUID(), ALLOWED_ROOTS: dir, ALLOW_WRITES: "1" },
  });
  const auth = createAuthService({ config: cfg });
  const registry = createToolRegistry({
    config: cfg,
    auth,
    audit: createAuditLogger({ auditDir: cfg.state.auditDir }),
    agentHub: createAgentHub({ baseDir: path.join(dir, "hub"), defaultCwd: dir, providers: new Map() }),
  });
  const authCtx = { kind: "secret-key", caller: { id: "safety:test", clientName: "safety" } };

  const sampleFile = path.join(dir, "sample.txt");
  const subDir = path.join(dir, "nested");
  await mkdir(subDir, { recursive: true });
  await writeFile(sampleFile, "line1\nline2\nline3\n", "utf8");

  // 1. Unknown typo arg dry_run rejected explicitly naming dry_run
  const badArgRes = await registry.callTool(
    { params: { name: "edit_file", arguments: { path: sampleFile, old_string: "line1", new_string: "LINE1", dry_run: true } } },
    authCtx
  );
  assert.equal(badArgRes.isError, true);
  assert.match(badArgRes.content[0].text, /dry_run/i);
  assert.equal(await readFile(sampleFile, "utf8"), "line1\nline2\nline3\n");

  // 2. edit_file rejects mutually exclusive startLine + old_string
  const mixedEditRes = await registry.callTool(
    {
      params: {
        name: "edit_file",
        arguments: { path: sampleFile, old_string: "line1", new_string: "X", startLine: 1, content: "Y" },
      },
    },
    authCtx
  );
  assert.equal(mixedEditRes.isError, true);
  assert.match(mixedEditRes.content[0].text, /mutually exclusive/i);

  // 3. transfer_file move onto self (even with overwrite: true) refuses and keeps source file intact
  const selfMoveRes = await registry.callTool(
    {
      params: {
        name: "transfer_file",
        arguments: { action: "move", path: sampleFile, destination: sampleFile, overwrite: true },
      },
    },
    authCtx
  );
  assert.equal(selfMoveRes.isError, true);
  assert.match(selfMoveRes.content[0].text, /onto itself/i);
  assert.equal(await readFile(sampleFile, "utf8"), "line1\nline2\nline3\n");

  // 4. transfer_file move directory into its own subtree rejected
  const subMoveRes = await registry.callTool(
    {
      params: {
        name: "transfer_file",
        arguments: { action: "copy", path: subDir, destination: path.join(subDir, "inside"), recursive: true },
      },
    },
    authCtx
  );
  assert.equal(subMoveRes.isError, true);
  assert.match(subMoveRes.content[0].text, /subtree/i);

  // 5. transfer_file delete on allowedRoot itself refused
  const rootDeleteRes = await registry.callTool(
    { params: { name: "transfer_file", arguments: { action: "delete", path: dir, recursive: true } } },
    authCtx
  );
  assert.equal(rootDeleteRes.isError, true);
  assert.match(rootDeleteRes.content[0].text, /authorized root/i);
  assert.equal(existsSync(sampleFile), true);

  // 6. transfer_file delete with irrelevant destination arg refused
  const dirtyDelRes = await registry.callTool(
    { params: { name: "transfer_file", arguments: { action: "delete", path: sampleFile, destination: "other.txt" } } },
    authCtx
  );
  assert.equal(dirtyDelRes.isError, true);
  assert.match(dirtyDelRes.content[0].text, /destination/i);
});
