import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "/assets/syntax-highlight.js") {
      return {
        shortCircuit: true,
        url: new URL("../src/ui/public/syntax-highlight.js", import.meta.url).href,
      };
    }
    return nextResolve(specifier, context);
  },
});

const {
  applyEditorEnterIndent,
  applyEditorShiftTabOutdent,
  applyEditorTabIndent,
  buildLineNumbersText,
  countCodeLines,
  EDITOR_HIGHLIGHT_MAX_BYTES,
  EDITOR_HIGHLIGHT_DEBOUNCE_LINES,
  EDITOR_HIGHLIGHT_DEBOUNCE_MS,
  EDITOR_HIGHLIGHT_MAX_LINE_LENGTH,
  EDITOR_HIGHLIGHT_MAX_LINES,
  getGutterDigitWidth,
  renderCodeEditorMarkup,
  renderCodePreviewMarkup,
  renderEditorHighlightHtml,
  shouldUsePlainTextEditor,
} = await import("../src/ui/public/code-editor-helpers.js");

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

test("countCodeLines and buildLineNumbersText handle empty files, multi-line LF, trailing newlines, and CRLF/CR", () => {
  assert.equal(countCodeLines(""), 1);
  assert.equal(countCodeLines(null), 1);
  assert.equal(countCodeLines("const a = 1;"), 1);
  assert.equal(countCodeLines("a\nb\nc"), 3);
  assert.equal(countCodeLines("a\nb\n"), 3);
  assert.equal(countCodeLines("a\r\nb\r\nc"), 3);
  assert.equal(countCodeLines("a\r\nb\r\n"), 3);
  assert.equal(countCodeLines("a\rb\rc"), 3);
  assert.equal(countCodeLines("\r\n"), 2);

  assert.equal(buildLineNumbersText(0), "1");
  assert.equal(buildLineNumbersText(1), "1");
  assert.equal(buildLineNumbersText(4), "1\n2\n3\n4");

  assert.equal(getGutterDigitWidth(1), 2);
  assert.equal(getGutterDigitWidth(99), 2);
  assert.equal(getGutterDigitWidth(100), 3);
  assert.equal(getGutterDigitWidth(3500), 4);
});

test("shouldUsePlainTextEditor enforces line and byte thresholds while keeping normal code highlighted", () => {
  assert.equal(EDITOR_HIGHLIGHT_MAX_LINES, 10000);
  assert.equal(EDITOR_HIGHLIGHT_MAX_BYTES, 500 * 1024);
  assert.equal(EDITOR_HIGHLIGHT_MAX_LINE_LENGTH, 5000);
  assert.equal(EDITOR_HIGHLIGHT_DEBOUNCE_LINES, 1500);
  assert.equal(EDITOR_HIGHLIGHT_DEBOUNCE_MS, 120);

  const normalCode = "export function add(a, b) {\n  return a + b;\n}\n";
  assert.equal(shouldUsePlainTextEditor(normalCode), false);

  const exactLineLimit = `${"x\n".repeat(EDITOR_HIGHLIGHT_MAX_LINES - 1)}x`;
  assert.equal(countCodeLines(exactLineLimit), EDITOR_HIGHLIGHT_MAX_LINES);
  assert.equal(shouldUsePlainTextEditor(exactLineLimit), false);

  const overLineLimit = `${"x\n".repeat(EDITOR_HIGHLIGHT_MAX_LINES)}x`;
  assert.equal(countCodeLines(overLineLimit), EDITOR_HIGHLIGHT_MAX_LINES + 1);
  assert.equal(shouldUsePlainTextEditor(overLineLimit), true);

  const overByteLimitAscii = "a".repeat(EDITOR_HIGHLIGHT_MAX_BYTES + 1);
  assert.equal(shouldUsePlainTextEditor(overByteLimitAscii), true);

  // Multi-byte UTF-8 CJK characters exceed 500KB even when string.length is ~175k
  const overByteLimitUtf8 = "中\n".repeat(120_000);
  assert.ok(overByteLimitUtf8.length < EDITOR_HIGHLIGHT_MAX_BYTES);
  assert.equal(shouldUsePlainTextEditor(overByteLimitUtf8), true);

  // Single minified line exceeding 5000 chars degrades even with lineCount === 1
  const minifiedSingleLine = "a".repeat(EDITOR_HIGHLIGHT_MAX_LINE_LENGTH + 1);
  assert.equal(countCodeLines(minifiedSingleLine), 1);
  assert.equal(shouldUsePlainTextEditor(minifiedSingleLine), true);
});

test("renderEditorHighlightHtml and renderCodeEditorMarkup pad trailing newlines, escape XSS, and degrade large files", () => {
  const trailingLf = renderEditorHighlightHtml("const x = 1;\n", { filePath: "demo.js" });
  assert.equal(trailingLf.degraded, false);
  assert.equal(trailingLf.lineCount, 2);
  assert.ok(trailingLf.html.includes('<span class="sh-kw">const</span>'));
  assert.ok(trailingLf.html.endsWith("\n "), "Trailing newline must be padded with a space spacer");

  const trailingCrlf = renderEditorHighlightHtml("const x = 1;\r\n", { filePath: "demo.js" });
  assert.equal(trailingCrlf.lineCount, 2);
  assert.ok(!trailingCrlf.html.includes("\r"));
  assert.ok(trailingCrlf.html.endsWith("\n "));

  const noTrailing = renderEditorHighlightHtml("const x = 1;", { filePath: "demo.js" });
  assert.equal(noTrailing.lineCount, 1);
  assert.ok(!noTrailing.html.endsWith(" "));

  const emptyDoc = renderEditorHighlightHtml("", { filePath: "demo.js" });
  assert.equal(emptyDoc.degraded, false);
  assert.equal(emptyDoc.lineCount, 1);
  assert.equal(emptyDoc.html, " ");

  const xssAttempt = renderEditorHighlightHtml('<script>alert("xss")</script>\n<img src=x onerror=alert(1)>', {
    filePath: "index.html",
  });
  assert.ok(!/<script\b/i.test(xssAttempt.html), "Rendered highlight HTML must never emit raw <script>");
  assert.ok(!/<img\b/i.test(xssAttempt.html), "Rendered highlight HTML must never emit raw <img>");
  assert.ok(xssAttempt.html.includes("&lt;"));

  const normalEditor = renderCodeEditorMarkup('const msg = "<ok>";\n', { filePath: "a.js" });
  assert.equal(normalEditor.degraded, false);
  assert.ok(normalEditor.markup.includes('class="wb-code-editor"'));
  assert.ok(normalEditor.markup.includes('data-highlight-mode="syntax"'));
  assert.ok(normalEditor.markup.includes('class="wb-code-gutter"'));
  assert.ok(normalEditor.markup.includes(">1\n2<"));
  assert.ok(normalEditor.markup.includes('class="wb-code-highlight"'));
  assert.ok(normalEditor.markup.includes('id="file-editor-input"'));
  assert.ok(normalEditor.markup.includes('wrap="off"'));

  const bigContent = `${"line\n".repeat(EDITOR_HIGHLIGHT_MAX_LINES)}last`;
  const bigEditor = renderCodeEditorMarkup(bigContent, { filePath: "big.js" });
  assert.equal(bigEditor.degraded, true);
  assert.ok(bigEditor.markup.includes('class="wb-code-editor is-plain-fallback"'));
  assert.ok(bigEditor.markup.includes('data-highlight-mode="plain"'));
  assert.ok(bigEditor.markup.includes("<pre class=\"wb-code-highlight\" aria-hidden=\"true\"><code></code></pre>"));
  assert.ok(bigEditor.markup.includes('id="file-editor-input"'));
});

test("renderCodePreviewMarkup adds gutter, handles plain text and line highlights, and applyEditorTabIndent inserts 2 spaces", () => {
  const plainPreview = renderCodePreviewMarkup("alpha\r\nbeta\r\n", { filePath: "notes.txt" });
  assert.equal(plainPreview.lineCount, 3);
  assert.ok(plainPreview.markup.includes('class="wb-file-preview"'));
  assert.ok(plainPreview.markup.includes('class="wb-file-gutter"'));
  assert.ok(plainPreview.markup.includes(">1\n2\n3<"));
  assert.ok(plainPreview.markup.includes('<pre class="wb-file-preview-pre"><code>'));
  assert.ok(plainPreview.markup.includes('class="wb-code-eol"'));

  const targetPreview = renderCodePreviewMarkup("const a = 1;\nconst b = 2;", {
    filePath: "index.js",
    highlightLine: 2,
    highlightEndLine: 2,
  });
  assert.ok(targetPreview.markup.includes('class="wb-code-line is-target" data-line="2"'));

  const tabCollapsed = applyEditorTabIndent("const x = 1;", 0, 0);
  assert.equal(tabCollapsed.value, "  const x = 1;");
  assert.equal(tabCollapsed.selectionStart, 2);
  assert.equal(tabCollapsed.selectionEnd, 2);

  const tabReplaced = applyEditorTabIndent("hello world", 5, 6);
  assert.equal(tabReplaced.value, "hello  world");
  assert.equal(tabReplaced.selectionStart, 7);
  assert.equal(tabReplaced.selectionEnd, 7);
});

test("applyEditorEnterIndent inherits indent, increases after openers/colon, and splits bracket pairs", () => {
  const plain = applyEditorEnterIndent("  const x = 1;", 14, 14);
  assert.equal(plain.value, "  const x = 1;\n  ");
  assert.equal(plain.selectionStart, 17);
  assert.equal(plain.selectionEnd, 17);

  const tabIndent = applyEditorEnterIndent("\treturn true;", 13, 13);
  assert.equal(tabIndent.value, "\treturn true;\n\t");
  assert.equal(tabIndent.selectionStart, 15);

  const afterBraceWithSpaces = applyEditorEnterIndent("  if (ok) {   ", 14, 14);
  assert.equal(afterBraceWithSpaces.value, "  if (ok) {   \n    ");
  assert.equal(afterBraceWithSpaces.selectionStart, 19);

  const afterColon = applyEditorEnterIndent("  def run():", 12, 12);
  assert.equal(afterColon.value, "  def run():\n    ");
  assert.equal(afterColon.selectionStart, 17);

  const afterBracket = applyEditorEnterIndent("const list = [", 14, 14);
  assert.equal(afterBracket.value, "const list = [\n  ");
  assert.equal(afterBracket.selectionStart, 17);

  const afterParen = applyEditorEnterIndent("call(", 5, 5);
  assert.equal(afterParen.value, "call(\n  ");
  assert.equal(afterParen.selectionStart, 8);

  const splitCurly = applyEditorEnterIndent("  const obj = {}", 15, 15);
  assert.equal(splitCurly.value, "  const obj = {\n    \n  }");
  assert.equal(splitCurly.selectionStart, 20);
  assert.equal(splitCurly.selectionEnd, 20);

  const splitSquare = applyEditorEnterIndent("[]", 1, 1);
  assert.equal(splitSquare.value, "[\n  \n]");
  assert.equal(splitSquare.selectionStart, 4);

  const splitParen = applyEditorEnterIndent("  fn()", 5, 5);
  assert.equal(splitParen.value, "  fn(\n    \n  )");
  assert.equal(splitParen.selectionStart, 10);

  const midLeading = applyEditorEnterIndent("    foo", 2, 2);
  assert.equal(midLeading.value, "  \n    foo");
  assert.equal(midLeading.selectionStart, 5);

  const replaceSel = applyEditorEnterIndent("if (a) {xyz", 8, 11);
  assert.equal(replaceSel.value, "if (a) {\n  ");
  assert.equal(replaceSel.selectionStart, 11);
});

test("applyEditorShiftTabOutdent removes up to 2 spaces or 1 tab across single/multi-line selections", () => {
  const twoSpaces = applyEditorShiftTabOutdent("  const a = 1;", 6, 6);
  assert.equal(twoSpaces.value, "const a = 1;");
  assert.equal(twoSpaces.selectionStart, 4);
  assert.equal(twoSpaces.selectionEnd, 4);

  const oneSpace = applyEditorShiftTabOutdent(" const a = 1;", 1, 1);
  assert.equal(oneSpace.value, "const a = 1;");
  assert.equal(oneSpace.selectionStart, 0);

  const insideIndent = applyEditorShiftTabOutdent("    foo", 1, 1);
  assert.equal(insideIndent.value, "  foo");
  assert.equal(insideIndent.selectionStart, 0);

  const leadingTab = applyEditorShiftTabOutdent("\t  foo", 4, 4);
  assert.equal(leadingTab.value, "  foo");
  assert.equal(leadingTab.selectionStart, 3);

  const noIndent = applyEditorShiftTabOutdent("foo", 2, 2);
  assert.equal(noIndent.value, "foo");
  assert.equal(noIndent.selectionStart, 2);

  const multiSrc = "  aaa\n  bbb\n  ccc";
  // Select "aa\n  bb" (indices 3..10)
  const multi = applyEditorShiftTabOutdent(multiSrc, 3, 10);
  assert.equal(multi.value, "aaa\nbbb\n  ccc");
  assert.equal(multi.selectionStart, 1);
  assert.equal(multi.selectionEnd, 6);
  assert.equal(multi.value.slice(multi.selectionStart, multi.selectionEnd), "aa\nbb");

  // Selection ending at column 0 of line 2 ("  aaa\n") must NOT outdent line 2
  const trailingNewlineSel = applyEditorShiftTabOutdent("  aaa\n  bbb", 0, 6);
  assert.equal(trailingNewlineSel.value, "aaa\n  bbb");
  assert.equal(trailingNewlineSel.selectionStart, 0);
  assert.equal(trailingNewlineSel.selectionEnd, 4);
});

test("UI & CSS contracts: gutter user-select: none, transparent overlay with caret-color, #file-editor-input, IME & Tab handlers", () => {
  const appSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "app.js"), "utf8");
  const kitSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "workspace-kit.js"), "utf8");
  const cssSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "public", "styles.css"), "utf8");
  const assetsSrc = readFileSync(path.join(REPO_ROOT, "src", "ui", "static-assets.js"), "utf8");

  assert.ok(assetsSrc.includes('routePath: "/assets/code-editor-helpers.js"'));
  assert.ok(assetsSrc.includes('routePath: "/assets/workspace-kit.js"'));
  assert.ok(kitSrc.includes('from "/assets/code-editor-helpers.js"'));
  assert.ok(appSrc.includes('import("/assets/workspace-kit.js")'));
  assert.ok(appSrc.includes("renderCodePreviewMarkup("));
  assert.ok(appSrc.includes("renderCodeEditorMarkup("));
  assert.ok(appSrc.includes("compositionstart"));
  assert.ok(appSrc.includes("compositionend"));
  assert.ok(appSrc.includes('e.key === "Tab"'));
  assert.ok(appSrc.includes("applyEditorEnterIndent("));
  assert.ok(appSrc.includes("applyEditorShiftTabOutdent("));
  assert.ok(appSrc.includes('e.key === "Enter"'));
  assert.ok(appSrc.includes("e.shiftKey"));
  assert.ok(appSrc.includes("saveOpenWorkspaceFile()"));
  assert.ok(appSrc.includes("highlightEl.scrollTop = textarea.scrollTop"));
  assert.ok(appSrc.includes("highlightEl.scrollLeft = textarea.scrollLeft"));

  const normalizedCss = cssSrc.replace(/\r\n?/g, "\n");
  assert.match(normalizedCss, /--wb-gutter-fg:/);
  assert.match(normalizedCss, /--wb-editor-selection:/);

  const readRuleBody = (selectorPattern) => {
    const m = normalizedCss.match(new RegExp(`(?:^|\\}\\s*)${selectorPattern}\\s*\\{([^}]*)\\}`));
    assert.ok(m, `Expected CSS rule matching ${selectorPattern}`);
    return m[1];
  };

  const fileGutterCss = readRuleBody("\\.wb-file-gutter");
  assert.match(fileGutterCss, /user-select:\s*none;/);
  assert.match(fileGutterCss, /font-variant-numeric:\s*tabular-nums;/);
  assert.match(fileGutterCss, /text-align:\s*right;/);
  assert.match(fileGutterCss, /white-space:\s*pre;/);

  const filePreviewPreCss = readRuleBody("\\.wb-file-preview-pre");
  assert.match(filePreviewPreCss, /white-space:\s*pre;/);
  assert.match(filePreviewPreCss, /font-family:\s*var\(--font-mono\);/);

  const codeGutterCss = readRuleBody("\\.wb-code-gutter");
  assert.match(codeGutterCss, /user-select:\s*none;/);
  assert.match(codeGutterCss, /font-variant-numeric:\s*tabular-nums;/);
  assert.match(codeGutterCss, /text-align:\s*right;/);

  const sharedEditorCss = readRuleBody("\\.wb-code-highlight,\\s*\\.wb-file-editor");
  assert.match(sharedEditorCss, /font-family:\s*var\(--font-mono\);/);
  assert.match(sharedEditorCss, /white-space:\s*pre;/);
  assert.match(sharedEditorCss, /letter-spacing:\s*0;/);
  assert.match(sharedEditorCss, /tab-size:\s*2;/);

  const editorInputCss = readRuleBody("\\.wb-file-editor");
  assert.match(editorInputCss, /color:\s*transparent;/);
  assert.match(editorInputCss, /-webkit-text-fill-color:\s*transparent;/);
  assert.match(editorInputCss, /caret-color:\s*var\(--fg\);/);

  const fallbackInputCss = readRuleBody("\\.wb-code-editor\\.is-plain-fallback\\s+\\.wb-file-editor");
  assert.match(fallbackInputCss, /color:\s*var\(--fg\);/);
  assert.match(fallbackInputCss, /-webkit-text-fill-color:\s*var\(--fg\);/);
});
