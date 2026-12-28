const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const bridgePath = path.join(__dirname, "..", "companion", "zontex-bridge", "bootstrap.js");

function makeItem(key, overrides = {}) {
  return {
    id: overrides.id || key.charCodeAt(0),
    key,
    itemType: overrides.itemType || "journalArticle",
    version: overrides.version ?? 1,
    clientVersion: overrides.clientVersion ?? overrides.version ?? 1,
    deleted: false,
    parentItemID: null,
    attachmentReaderType: null,
    getField(field) {
      return field === "title" ? (overrides.title || key) : null;
    },
    isAttachment: () => false,
    isAnnotation: () => false,
    isEditable: () => true,
    isNote: () => false,
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    ...overrides,
  };
}

function loadBridge(overrides = {}) {
  const items = overrides.items || new Map();
  const endpoints = {};
  const zotero = {
    initializationPromise: Promise.resolve(),
    Server: { Endpoints: endpoints, LocalAPI: { Settings: class {} } },
    Items: {
      get: (id) => [...items.values()].find((item) => item.id === id) || null,
      getAsync: async (id) => [...items.values()].find((item) => item.id === id) || null,
      getByLibraryAndKeyAsync: async (_libraryID, key) => items.get(key) || null,
    },
    Libraries: { get: () => ({ editable: true }) },
    Reader: {},
    SDT: {},
    Styles: { get: () => ({ styleID: "style" }) },
    QuickCopy: { getContentFromItems: () => ({ text: "text", html: "<p>text</p>" }) },
    Tags: { getColors: () => new Map() },
    getMainWindow: () => null,
    debug: () => {},
    logError: () => {},
    ...overrides.Zotero,
  };
  const context = vm.createContext({
    Services: overrides.Services,
    ChromeUtils: overrides.ChromeUtils,
    Components: overrides.Components,
    Zotero: zotero,
    console,
    setTimeout,
    clearTimeout,
  });
  const source = fs.readFileSync(bridgePath, "utf8");
  const exports = [
    "parseBody",
    "internalError",
    "annotationCompatibility",
    "readerCapabilities",
    "contextEndpointClass",
    "renderEndpointClass",
    "navigateEndpointClass",
    "loadSDTDocument",
    "materializedSDTSegments",
    "documentSegmentsEndpointClass",
    "annotationsEndpointClass",
    "annotationNoteEndpointClass",
    "buildPrivateSDTAnnotation",
    "createPrivateSDTAnnotation",
    "unwrapReaderValue",
    "sameAnnotationPosition",
    "tagImpact",
    "statusEndpointClass",
    "tagRenameEndpointClass",
    "tagMergeEndpointClass",
    "exactVersionMap",
    "itemMergeEndpointClass",
  ];
  const expose = exports
    .map((name) => `${name}: typeof ${name} === "function" ? ${name} : null`)
    .join(",");
  vm.runInContext(`${source}\nglobalThis.__bridge = {${expose}};`, context, { filename: bridgePath });
  return { api: context.__bridge, endpoints, items, Zotero: zotero };
}

function endpoint(Endpoint, body, request = {}) {
  const instance = new Endpoint();
  instance._parseJSONBody = request.parse || (() => body);
  return instance.run({ libraryID: 1, data: "", ...request });
}

function responseBody(response) {
  return JSON.parse(response[2]);
}

test("malformed JSON is a stable 400 JSON error", async () => {
  const { api } = loadBridge();
  const result = await endpoint(api.renderEndpointClass(), null, {
    parse: () => { throw new SyntaxError("bad json"); },
  });
  assert.equal(result[0], 400);
  assert.equal(result[1], "application/json");
  assert.equal(responseBody(result).error, "invalid-request");
});

test("reader reports the experimental private annotation backend", () => {
  const reader = {
    _iframeWindow: {},
    _internalReader: {
      _loadSDT() {},
      _getSourceAnnotationMeta() {},
      _annotationManager: { addAnnotation() {} },
    },
  };
  const { api } = loadBridge({
    Components: { utils: { cloneInto: (value) => value } },
    Zotero: { version: "10.0.1", SDT: { getReader() {} } },
  });
  const capabilities = JSON.parse(JSON.stringify(api.readerCapabilities(reader, "pdf")));
  assert.equal(capabilities.sdt, true);
  assert.equal(capabilities.createAnnotationFromSDT, true);
  assert.equal(capabilities.highlight, true);
  assert.equal(capabilities.underline, true);
  assert.equal(capabilities.annotation.experimental, true);
  assert.equal(capabilities.annotation.backend, "private-reader-internals");
  assert.deepEqual(capabilities.annotation.warnings, []);
});

test("compatibility probe flags a future standard API without changing the current backend", () => {
  const reader = {
    _iframeWindow: {},
    _internalReader: {
      _primaryView: { createAnnotationFromSDT() {} },
      _loadSDT() {},
      _getSourceAnnotationMeta() {},
      _annotationManager: { addAnnotation() {} },
    },
  };
  const { api } = loadBridge({
    Components: { utils: { cloneInto: (value) => value } },
    Zotero: { version: "10.0.2" },
  });
  const compatibility = api.annotationCompatibility(reader);
  assert.equal(compatibility.backend, "private-reader-internals");
  assert.equal(compatibility.standardAvailable, true);
  assert.equal(compatibility.warnings.length, 2);
  assert.match(compatibility.warnings.join("\n"), /tested with Zotero 10\.0\.1/);
  assert.match(compatibility.warnings.join("\n"), /use it as primary/);
});

test("compatibility probe names missing private Reader methods", () => {
  const { api } = loadBridge({
    Components: { utils: { cloneInto: (value) => value } },
    Zotero: { version: "10.0.1" },
  });
  const compatibility = api.annotationCompatibility({ _iframeWindow: {}, _internalReader: {} });
  assert.equal(compatibility.privateAPI.state, "incompatible");
  assert.deepEqual(
    JSON.parse(JSON.stringify(compatibility.privateAPI.missing)),
    [
      "reader._internalReader._loadSDT",
      "reader._internalReader._getSourceAnnotationMeta",
      "reader._internalReader._annotationManager.addAnnotation",
    ],
  );
});

test("private annotation adapter unwraps cross-compartment SDT values", async () => {
  const mapper = {
    sdtToSourcePosition: () => ({ pageIndex: 2, rects: [[1, 2, 3, 4]] }),
    transformAnnotationPosition: (position) => position,
  };
  const internalReader = {
    _loadSDT: async () => ({ wrappedJSObject: { mapper } }),
    _getSourceAnnotationMeta: () => ({ sortIndex: "00002|000000|00000", pageLabel: "3" }),
    _annotationManager: { addAnnotation() {} },
  };
  const reader = { _iframeWindow: {}, _internalReader: internalReader };
  const { api } = loadBridge({
    Components: {
      utils: {
        cloneInto: (value) => value,
        waiveXrays: (value) => value.wrappedJSObject || value,
      },
    },
    Zotero: { version: "10.0.1" },
  });
  const built = await api.buildPrivateSDTAnnotation(
    { reader, internalReader },
    { start: [5, 0, 0], end: [5, 0, 7] },
    "highlight",
    "Missing",
  );
  assert.equal(built.position.pageIndex, 2);
  assert.equal(built.text, "Missing");
  assert.equal(built.pageLabel, "3");
});

test("compatibility distinguishes tested builds from future releases", () => {
  for (const version of ["10.0.11", "11.0", "11.0.1"]) {
    const { api } = loadBridge({ Zotero: { version } });
    const compatibility = api.annotationCompatibility();
    assert.equal(compatibility.warnings.length, version === "11.0.1" ? 1 : 0);
  }
});

test("context follows the foreground reader-only window and the focused PDF split", async () => {
  const pdf = makeItem("PDF00001", { id: 42 });
  const reader = {
    itemID: pdf.id, type: "pdf",
    getCurrentPosition: () => ({ pageIndex: 4 }),
    _internalReader: { _primaryView: {
      _iframeWindow: { PDFViewerApplication: { pdfViewer: { currentPageNumber: 2 } } },
    } },
  };
  const win = {
    Zotero_Tabs: { selectedType: "reader", selectedID: "pdf-tab" },
    ZoteroPane: { libraryView: null, getSelectedCollections() { throw Error("no library"); } },
  };
  const { api } = loadBridge({
    Services: { wm: { getMostRecentWindow: () => win } },
    items: new Map([[pdf.key, pdf]]),
    Zotero: {
      getMainWindow: () => ({ Zotero_Tabs: { selectedType: "library" } }),
      Reader: { getByTabID: id => id === "pdf-tab" && reader },
    },
  });
  const context = responseBody(await endpoint(api.contextEndpointClass()));
  assert.equal(context.activeTab.id, "pdf-tab");
  assert.deepEqual(context.library, { selectedCollections: [], selectedItems: [] });
  assert.equal(context.reader.attachmentKey, pdf.key);
  assert.equal(context.reader.page, 5);
  delete reader.getCurrentPosition;
  assert.equal(responseBody(await endpoint(api.contextEndpointClass())).reader.page, 2);
});

test("context reads both legacy and loaded library panes, skipping pending views", async () => {
  const item = makeItem("ITEM0001");
  const pane = { getSelectedItems: () => [item] };
  const win = { ZoteroPane: pane, Zotero_Tabs: { selectedType: "library", selectedID: "tab-2" } };
  const { api } = loadBridge({ Zotero: { getMainWindow: () => win } });
  const selected = async () => responseBody(await endpoint(api.contextEndpointClass())).library.selectedItems;
  assert.equal((await selected())[0].key, item.key);
  pane.libraryView = { loaded: false };
  assert.deepEqual(await selected(), []);
  pane.libraryView.loaded = true;
  assert.equal((await selected())[0].key, item.key);
});

test("render sends citation mode through Zotero QuickCopy", async () => {
  const item = makeItem("ITEM0001");
  let call;
  const { api } = loadBridge({
    items: new Map([[item.key, item]]),
    Zotero: {
      Styles: { get: (id) => id === "style" ? { styleID: id } : null },
      QuickCopy: {
        getContentFromItems(items, format, callback, modified) {
          call = { items, format, callback, modified };
          return { text: "(Example, 2026)", html: "<span>(Example, 2026)</span>" };
        },
      },
    },
  });
  const result = await endpoint(api.renderEndpointClass(), {
    itemKeys: [item.key], style: "style", locale: "en-US", mode: "citation",
  });
  assert.equal(result[0], 200);
  assert.equal(call.modified, true);
  assert.equal(call.format.mode, "bibliography");
  assert.equal(call.format.locale, "en-US");
  assert.equal(responseBody(result).text, "(Example, 2026)");
});

test("render accepts the helper's empty default locale", async () => {
  const item = makeItem("ITEM0001");
  const { api } = loadBridge({ items: new Map([[item.key, item]]) });
  const result = await endpoint(api.renderEndpointClass(), {
    itemKeys: [item.key], style: "style", locale: "", mode: "bibliography",
  });
  assert.equal(result[0], 200);
});

test("render rejects missing items without calling QuickCopy", async () => {
  let called = false;
  const { api } = loadBridge({
    Zotero: { QuickCopy: { getContentFromItems: () => { called = true; } } },
  });
  const result = await endpoint(api.renderEndpointClass(), {
    itemKeys: ["MISSING1"], style: "style", mode: "bibliography",
  });
  assert.equal(result[0], 404);
  assert.equal(responseBody(result).error, "item-not-found");
  assert.equal(called, false);
});

test("navigate reveals a regular item", async () => {
  const item = makeItem("ITEM0001", { id: 42 });
  let selected;
  const { api } = loadBridge({
    items: new Map([[item.key, item]]),
    Zotero: { getMainWindow: () => ({ ZoteroPane: { selectItem: async (id) => { selected = id; } } }) },
  });
  const result = await endpoint(api.navigateEndpointClass(), {
    action: "reveal-item", itemKey: item.key,
  });
  assert.equal(result[0], 200);
  assert.equal(selected, 42);
});

test("navigate opens an annotation at its parent attachment", async () => {
  const attachment = makeItem("PDF00001", { id: 20, isAttachment: () => true });
  const annotation = makeItem("ANN00001", {
    id: 21, parentItemID: 20, isAnnotation: () => true, isRegularItem: () => false,
  });
  let opened;
  const { api } = loadBridge({
    items: new Map([[attachment.key, attachment], [annotation.key, annotation]]),
    Services: { wm: { getMostRecentWindow: () => ({ Zotero_Tabs: { selectedID: "front" } }) } },
    Zotero: { Reader: { open: async (...args) => { opened = args; } } },
  });
  const result = await endpoint(api.navigateEndpointClass(), {
    action: "open-annotation", itemKey: annotation.key,
  });
  assert.equal(result[0], 200);
  assert.deepEqual(JSON.parse(JSON.stringify(opened.slice(0, 2))), [20, { annotationID: "ANN00001" }]);
  assert.equal(opened[2].window.Zotero_Tabs.selectedID, "front");
});

test("SDT loading passes the attachment ID to Zotero's reader", async () => {
  const attachment = makeItem("PDF00001", { id: 77 });
  let call;
  const document = { metadata: { source: { hash: "hash" } }, content: [] };
  const { api } = loadBridge({
    Zotero: {
      SDT: {
        async getReader(...args) {
          call = args;
          return { materialize: async () => document };
        },
      },
    },
  });
  assert.equal(await api.loadSDTDocument(attachment), document);
  assert.deepEqual(JSON.parse(JSON.stringify(call)), [77, { isPriority: true }]);
});

test("SDT materialization emits one segment per leaf block", () => {
  const { api } = loadBridge();
  const document = {
    content: [
      {
        type: "section",
        flowClass: "body",
        content: [
          { type: "paragraph", content: [{ text: "Hello " }, { text: "world" }] },
          { type: "paragraph", content: [{ text: "Second" }] },
        ],
      },
      { type: "paragraph", flowClass: "excluded", content: [{ text: "Auxiliary" }] },
    ],
  };
  const segments = JSON.parse(JSON.stringify(api.materializedSDTSegments(document)));
  assert.deepEqual(segments.map(({ id, text }) => ({ id, text })), [
    { id: "block:0.0", text: "Hello world" },
    { id: "block:0.1", text: "Second" },
  ]);
  assert.deepEqual(segments[0].spans.map((span) => span.ref), [[0, 0, 0], [0, 0, 1]]);
  assert.equal(api.materializedSDTSegments(document, true).length, 3);
});

test("document segments are compact by default and verbose on request", async () => {
  const attachment = makeItem("PDF00001", { id: 77, libraryID: 1 });
  const document = {
    metadata: { source: { hash: "hash" } },
    content: [{ type: "paragraph", flowClass: "body", content: [{ text: "Hello" }] }],
  };
  const reader = {
    itemID: 77,
    type: "pdf",
    _initPromise: Promise.resolve(),
    _internalReader: { _primaryView: { initializedPromise: Promise.resolve() } },
  };
  const { api } = loadBridge({
    items: new Map([[attachment.key, attachment]]),
    Zotero: {
      SDT: { getReader: async () => ({ materialize: async () => document }) },
      getMainWindow: () => ({ Zotero_Tabs: { selectedType: "reader", selectedID: "tab" } }),
      Reader: { getByTabID: () => reader },
    },
  });
  const compact = await endpoint(api.documentSegmentsEndpointClass(), null, {
    searchParams: new URLSearchParams({ attachmentKey: attachment.key }),
  });
  assert.equal(compact[0], 200);
  assert.deepEqual(JSON.parse(JSON.stringify(responseBody(compact).segments[0])), {
    id: "block:0",
    blockType: "paragraph",
    flowClass: "body",
    text: "Hello",
  });

  const verbose = await endpoint(api.documentSegmentsEndpointClass(), null, {
    searchParams: new URLSearchParams({ attachmentKey: attachment.key, verbose: "1" }),
  });
  assert.equal(verbose[0], 200);
  assert.equal(responseBody(verbose).segments[0].locator.kind, "sdt-block");
  assert.equal(responseBody(verbose).segments[0].spans.length, 1);
});

test("annotation endpoint rejects the internal raw RefPath shape", async () => {
  const attachment = makeItem("PDF00001", {
    id: 77,
    libraryID: 1,
    isAttachment: () => true,
    getAnnotations: () => [],
  });
  const view = { initializedPromise: Promise.resolve(), createAnnotationFromSDT() {} };
  const reader = {
    itemID: 77,
    type: "pdf",
    _initPromise: Promise.resolve(),
    _internalReader: { _primaryView: view },
  };
  const { api } = loadBridge({
    items: new Map([[attachment.key, attachment]]),
    Zotero: {
      getMainWindow: () => ({ Zotero_Tabs: { selectedType: "reader", selectedID: "tab" } }),
      Reader: { getByTabID: () => reader },
    },
  });
  const result = await endpoint(api.annotationsEndpointClass(), {
    attachmentKey: attachment.key,
    type: "highlight",
    expectedText: "Hello",
    target: { kind: "sdt", start: [0, -1], end: [0, 2] },
  });
  assert.equal(result[0], 400);
  assert.equal(responseBody(result).error, "invalid-target");
});

test("annotation deduplication includes the native source position", async () => {
  const annotations = [];
  const existing = makeItem("OLD00001", { annotationType: "highlight" });
  const trashed = makeItem("TRASH001", { annotationType: "highlight", deleted: true });
  const tagged = makeItem("TAG00001", { annotationType: "highlight" });
  const created = makeItem("NEW00001");
  annotations.push(existing, trashed, tagged);
  const attachment = makeItem("PDF00001", {
    id: 77,
    libraryID: 1,
    isAttachment: () => true,
    getAnnotations: () => annotations,
  });
  const document = {
    metadata: { source: { hash: "hash" } },
    content: [{ type: "paragraph", content: [{ text: "Hello" }] }],
  };
  const positions = {
    OLD00001: { pageIndex: 0 },
    TRASH001: { pageIndex: 1, rects: [[1.234, 2, 3, 4]] },
    TAG00001: { pageIndex: 1, rects: [[1.234, 2, 3, 4]] },
    NEW00001: { pageIndex: 1 },
  };
  let addCalls = 0;
  const view = { initializedPromise: Promise.resolve() };
  const mapper = {
    sdtToSourcePosition: () => ({ pageIndex: 1, rects: [[1.23449, 2, 3, 4]] }),
    transformAnnotationPosition: (position) => position,
  };
  const internalReader = {
    _primaryView: view,
    _loadSDT: async () => ({ structure: document, mapper }),
    _getSourceAnnotationMeta: () => ({ sortIndex: "00000|000000|00000", pageLabel: "1" }),
    _annotationManager: {
      addAnnotation(payload) {
        addCalls++;
        assert.deepEqual(JSON.parse(JSON.stringify(payload.tags)), [{ name: "Method" }]);
        positions[created.key] = payload.position;
        annotations.push(created);
        setTimeout(() => {
          created.annotationType = "highlight";
          created.annotationPosition = JSON.stringify(payload.position);
        }, 10);
        return { id: created.key };
      },
    },
  };
  const reader = {
    itemID: 77,
    type: "pdf",
    _initPromise: Promise.resolve(),
    _iframeWindow: {},
    _internalReader: internalReader,
  };
  const { api } = loadBridge({
    items: new Map([[attachment.key, attachment]]),
    Components: { utils: { cloneInto: (value) => value } },
    Zotero: {
      SDT: { getReader: async () => ({ materialize: async () => document }) },
      Annotations: {
        toJSONSync: (annotation) => ({
          key: annotation.key,
          type: "highlight",
          text: "Hello",
          comment: "",
          color: "#ffd400",
          position: positions[annotation.key],
          tags: annotation.key === tagged.key
            ? [{ name: "Other" }]
            : (annotation.key === created.key ? [{ tag: "Method" }] : []),
        }),
      },
      getMainWindow: () => ({ Zotero_Tabs: { selectedType: "reader", selectedID: "tab" } }),
      Reader: { getByTabID: () => reader },
    },
  });
  const stale = await endpoint(api.annotationsEndpointClass(), {
    attachmentKey: attachment.key,
    sourceHash: "stale-hash",
    type: "highlight",
    expectedText: "Hello",
    target: { segmentId: "block:0", start: 0, end: 5 },
  });
  assert.equal(stale[0], 412);
  assert.equal(responseBody(stale).error, "document-changed");
  assert.equal(addCalls, 0);

  const changed = await endpoint(api.annotationsEndpointClass(), {
    attachmentKey: attachment.key,
    sourceHash: "hash",
    type: "highlight",
    expectedText: "World",
    tags: ["Method"],
    target: { segmentId: "block:0", start: 0, end: 5 },
  });
  assert.equal(changed[0], 412);
  assert.equal(responseBody(changed).error, "target-text-mismatch");
  assert.equal(addCalls, 0);

  const result = await endpoint(api.annotationsEndpointClass(), {
    attachmentKey: attachment.key,
    sourceHash: "hash",
    type: "highlight",
    expectedText: "Hello",
    tags: ["Method"],
    target: { segmentId: "block:0", start: 0, end: 5 },
  });
  assert.equal(result[0], 200);
  assert.equal(responseBody(result).created, true);
  assert.equal(responseBody(result).annotation.key, "NEW00001");
  assert.equal(responseBody(result).annotation.type, "highlight");
  assert.equal(responseBody(result).annotation.text, "Hello");
  assert.deepEqual(JSON.parse(JSON.stringify(responseBody(result).annotation.tags)), ["Method"]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(responseBody(result).annotation.position)),
    { pageIndex: 1, rects: [[1.23449, 2, 3, 4]] },
  );

  positions[created.key] = { pageIndex: 1, rects: [[1.234, 2, 3, 4]] };
  const duplicate = await endpoint(api.annotationsEndpointClass(), {
    attachmentKey: attachment.key,
    sourceHash: "hash",
    type: "highlight",
    tags: ["Method"],
    target: { segmentId: "block:0", start: 0, end: 5 },
  });
  assert.equal(duplicate[0], 200);
  assert.equal(responseBody(duplicate).created, false);
  assert.equal(responseBody(duplicate).duplicate, true);
  assert.equal(addCalls, 1);
});

test("annotation endpoint reports private mapper drift explicitly", async () => {
  const attachment = makeItem("PDF00001", {
    id: 77,
    libraryID: 1,
    isAttachment: () => true,
    getAnnotations: () => [],
  });
  const document = {
    metadata: { source: { hash: "hash" } },
    content: [{ type: "paragraph", content: [{ text: "Hello" }] }],
  };
  const internalReader = {
    _primaryView: { initializedPromise: Promise.resolve() },
    _loadSDT: async () => ({ structure: document, mapper: { sdtToSourcePosition() {} } }),
    _getSourceAnnotationMeta() {},
    _annotationManager: { addAnnotation() {} },
  };
  const reader = {
    itemID: 77,
    type: "pdf",
    _initPromise: Promise.resolve(),
    _iframeWindow: {},
    _internalReader: internalReader,
  };
  const { api } = loadBridge({
    items: new Map([[attachment.key, attachment]]),
    Components: { utils: { cloneInto: (value) => value } },
    Zotero: {
      version: "10.0.1",
      SDT: { getReader: async () => ({ materialize: async () => document }) },
      getMainWindow: () => ({ Zotero_Tabs: { selectedType: "reader", selectedID: "tab" } }),
      Reader: { getByTabID: () => reader },
    },
  });
  const result = await endpoint(api.annotationsEndpointClass(), {
    attachmentKey: attachment.key,
    sourceHash: "hash",
    type: "underline",
    expectedText: "Hello",
    target: { segmentId: "block:0", start: 0, end: 5 },
  });
  assert.equal(result[0], 501);
  assert.equal(responseBody(result).error, "annotation-backend-incompatible");
  assert.deepEqual(
    JSON.parse(JSON.stringify(responseBody(result).details.missing)),
    ["sdt.mapper.transformAnnotationPosition"],
  );
});

test("annotation-note rejects duplicate keys and a read-only parent", async () => {
  const parent = makeItem("ITEM0001", { isEditable: () => false });
  const { api } = loadBridge({ items: new Map([[parent.key, parent]]) });
  const DuplicateEndpoint = api.annotationNoteEndpointClass();
  const duplicate = await endpoint(DuplicateEndpoint, {
    parentItemKey: parent.key,
    annotationKeys: ["ANN00001", "ANN00001"],
  });
  assert.equal(duplicate[0], 400);
  assert.equal(responseBody(duplicate).error, "invalid-annotation-keys");

  const readOnly = await endpoint(api.annotationNoteEndpointClass(), {
    parentItemKey: parent.key,
    annotationKeys: ["ANN00001"],
  });
  assert.equal(readOnly[0], 423);
  assert.equal(responseBody(readOnly).error, "library-read-only");
});

test("tag impact ignores a same-named tag that exists only in another library", async () => {
  const { api } = loadBridge({
    Zotero: {
      Tags: {
        getID: () => 9,
        getTagItems: async () => [],
        getColors: () => new Map(),
      },
    },
  });
  const impact = await api.tagImpact(1, "Elsewhere");
  assert.equal(impact.tagID, 9);
  assert.equal(impact.exists, false);
  assert.equal(impact.itemIDs.length, 0);
});

test("colored tag endpoint enforces nine positions and allows native reordering", async () => {
  const calls = [];
  const colors = new Map([
    ["/To Read", { color: "#6196BC", position: 0 }],
    ["/Reading", { color: "#F2A65A", position: 1 }],
  ]);
  const { api } = loadBridge({
    Zotero: {
      Tags: {
        getColors: () => colors,
        setColor: async (...args) => calls.push(args),
      },
    },
  });
  const Endpoint = api.statusEndpointClass();

  const reordered = await endpoint(Endpoint, {
    name: "/To Read",
    color: "#6196BC",
    position: 1,
  }, { method: "PUT" });
  assert.equal(reordered[0], 200);

  const outside = await endpoint(Endpoint, {
    name: "/Done",
    color: "#59A14F",
    position: 9,
  }, { method: "PUT" });
  assert.equal(outside[0], 400);

  const accepted = await endpoint(Endpoint, {
    name: "/Done",
    color: "#59A14F",
    position: 2,
  }, { method: "PUT" });
  assert.equal(accepted[0], 200);
  assert.deepEqual(calls, [
    [1, "/To Read", "#6196BC", 1],
    [1, "/Done", "#59A14F", 2],
  ]);
});

test("colored tag endpoint rejects a tenth native color", async () => {
  const colors = new Map(
    Array.from({ length: 9 }, (_, index) => [
      `Tag ${index}`,
      { color: "#123456", position: index },
    ]),
  );
  const { api } = loadBridge({
    Zotero: {
      Tags: {
        getColors: () => colors,
        setColor: async () => assert.fail("must not write"),
      },
    },
  });
  const result = await endpoint(api.statusEndpointClass(), {
    name: "Tenth",
    color: "#654321",
    position: 0,
  }, { method: "PUT" });
  assert.equal(result[0], 409);
});

test("tag rename preserves an existing uncolored target", async () => {
  const calls = [];
  const ids = { Legacy: 1, Current: 2 };
  const { api } = loadBridge({
    Zotero: {
      Tags: {
        getID: (name) => ids[name] || null,
        getTagItems: async (_libraryID, id) => id === 1 ? [10] : [20],
        getColors: () => new Map(),
        rename: async (...args) => calls.push(["rename", ...args]),
        setColor: async (...args) => calls.push(["setColor", ...args]),
      },
    },
  });
  const result = await endpoint(api.tagRenameEndpointClass(), {
    from: "Legacy", to: "Current", expectedCount: 1,
  });
  assert.equal(result[0], 200);
  assert.equal(responseBody(result).targetExisted, true);
  assert.deepEqual(calls, [
    ["rename", 1, "Legacy", "Current"],
    ["setColor", 1, "Current", false],
  ]);
});

test("tag rename rejects a stale impact count before mutation", async () => {
  let renamed = false;
  const { api } = loadBridge({
    Zotero: {
      Tags: {
        getID: () => 1,
        getTagItems: async () => [10, 20],
        getColors: () => new Map(),
        rename: async () => { renamed = true; },
      },
    },
  });
  const result = await endpoint(api.tagRenameEndpointClass(), {
    from: "Legacy", to: "Current", expectedCount: 1,
  });
  assert.equal(result[0], 412);
  assert.equal(responseBody(result).error, "tag-impact-changed");
  assert.equal(renamed, false);
});

test("tag merge uses the first colored source only when the target is absent", async () => {
  const calls = [];
  const ids = { Legacy: 1, Old: 2 };
  const colors = new Map([["Legacy", { color: "#FF0000", position: 3 }]]);
  const { api } = loadBridge({
    Zotero: {
      Tags: {
        getID: (name) => ids[name] || null,
        getTagItems: async (_libraryID, id) => id ? [id * 10] : [],
        getColors: () => colors,
        rename: async (...args) => calls.push(["rename", ...args]),
        setColor: async (...args) => calls.push(["setColor", ...args]),
      },
    },
  });
  const result = await endpoint(api.tagMergeEndpointClass(), {
    into: "Current",
    sources: [
      { name: "Legacy", expectedCount: 1 },
      { name: "Old", expectedCount: 1 },
    ],
    colorPolicy: "preserve-target",
  });
  assert.equal(result[0], 200);
  assert.equal(responseBody(result).targetExisted, false);
  assert.deepEqual(calls.filter(([name]) => name === "setColor"), [
    ["setColor", 1, "Current", "#FF0000", 3],
    ["setColor", 1, "Current", "#FF0000", 3],
  ]);
});

test("native merge requires an exact version map", () => {
  const { api } = loadBridge();
  assert.equal(api.exactVersionMap({ MASTER01: 2, OTHER001: 4 }, ["MASTER01", "OTHER001"]), true);
  assert.equal(api.exactVersionMap({ MASTER01: 2 }, ["MASTER01", "OTHER001"]), false);
  assert.equal(api.exactVersionMap({ MASTER01: 2, OTHER001: 4, EXTRA001: 1 }, ["MASTER01", "OTHER001"]), false);
});

test("native merge commits through Zotero's module and verifies readback", async () => {
  const masterState = { collections: [10], attachments: [20], notes: [] };
  const otherState = { collections: [11], attachments: [], notes: [21] };
  const master = makeItem("MASTER01", {
    version: 2,
    getCollections: () => masterState.collections,
    getAttachments: () => masterState.attachments,
    getNotes: () => masterState.notes,
  });
  const other = makeItem("OTHER001", {
    version: 4,
    getCollections: () => otherState.collections,
    getAttachments: () => otherState.attachments,
    getNotes: () => otherState.notes,
  });
  const { api } = loadBridge({
    items: new Map([[master.key, master], [other.key, other]]),
    ChromeUtils: {
      importESModule: () => ({
        mergeItems: async (target, others) => {
          assert.equal(target, master);
          assert.equal(others.length, 1);
          assert.equal(others[0], other);
          masterState.collections.push(...otherState.collections);
          masterState.attachments.push(...otherState.attachments);
          masterState.notes.push(...otherState.notes);
          target.clientVersion++;
          others.forEach((item) => { item.deleted = true; });
        },
      }),
    },
  });
  const result = await endpoint(api.itemMergeEndpointClass(), {
    master: master.key,
    others: [other.key],
    expectedVersions: { MASTER01: 2, OTHER001: 4 },
  });
  assert.equal(result[0], 200);
  assert.deepEqual(responseBody(result), {
    merged: true,
    master: { key: "MASTER01", version: 3 },
    trashed: ["OTHER001"],
  });
});

test("native merge reports missing collections or children after readback", async () => {
  const master = makeItem("MASTER01", {
    version: 2,
    getCollections: () => [10],
    getAttachments: () => [],
    getNotes: () => [],
  });
  const other = makeItem("OTHER001", {
    version: 4,
    getCollections: () => [11],
    getAttachments: () => [20],
    getNotes: () => [21],
  });
  const { api } = loadBridge({
    items: new Map([[master.key, master], [other.key, other]]),
    ChromeUtils: {
      importESModule: () => ({ mergeItems: async (_target, others) => {
        others.forEach((item) => { item.deleted = true; });
      } }),
    },
  });
  const result = await endpoint(api.itemMergeEndpointClass(), {
    master: master.key,
    others: [other.key],
    expectedVersions: { MASTER01: 2, OTHER001: 4 },
  });
  assert.equal(result[0], 500);
  assert.deepEqual(responseBody(result).details, {
    missingCollections: [11],
    missingAttachments: [20],
    missingNotes: [21],
  });
});

test("native merge rejects stale versions before loading the module", async () => {
  const master = makeItem("MASTER01", { version: 3 });
  const other = makeItem("OTHER001", { version: 4 });
  let loaded = false;
  const { api } = loadBridge({
    items: new Map([[master.key, master], [other.key, other]]),
    ChromeUtils: { importESModule: () => { loaded = true; return {}; } },
  });
  const result = await endpoint(api.itemMergeEndpointClass(), {
    master: master.key,
    others: [other.key],
    expectedVersions: { MASTER01: 2, OTHER001: 4 },
  });
  assert.equal(result[0], 412);
  assert.equal(responseBody(result).error, "item-version-changed");
  assert.equal(loaded, false);
});

test("native merge rejects an individually read-only item", async () => {
  const master = makeItem("MASTER01", { version: 2 });
  const other = makeItem("OTHER001", { version: 4, isEditable: () => false });
  const { api } = loadBridge({ items: new Map([[master.key, master], [other.key, other]]) });
  const result = await endpoint(api.itemMergeEndpointClass(), {
    master: master.key,
    others: [other.key],
    expectedVersions: { MASTER01: 2, OTHER001: 4 },
  });
  assert.equal(result[0], 423);
  assert.equal(responseBody(result).error, "item-read-only");
});

test("native merge reports a failed trash readback", async () => {
  const master = makeItem("MASTER01", { version: 2 });
  const other = makeItem("OTHER001", { version: 4 });
  const { api } = loadBridge({
    items: new Map([[master.key, master], [other.key, other]]),
    ChromeUtils: { importESModule: () => ({ mergeItems: async () => {} }) },
  });
  const result = await endpoint(api.itemMergeEndpointClass(), {
    master: master.key,
    others: [other.key],
    expectedVersions: { MASTER01: 2, OTHER001: 4 },
  });
  assert.equal(result[0], 500);
  assert.equal(responseBody(result).error, "merge-readback-failed");
});

module.exports = { endpoint, loadBridge, makeItem, responseBody };
