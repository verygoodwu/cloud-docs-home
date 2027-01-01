const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const context = { module: { exports: {} }, require: () => ({ Plugin: class {}, showMessage() {}, Dialog: class {
  constructor() { this.element = context.dialogElement; }
  destroy() {}
} }) };
const [NavView, HomeView] = vm.runInNewContext(fs.readFileSync(path.join(__dirname, "index.js"), "utf8") + "\n[NavView, HomeView];", context);

function directoryRefreshFixture() {
  return Object.assign(Object.create(context.module.exports.prototype), {
    nav: { openBoxId: "book-a", boxDocs: [], expanded: new Set() },
    pendingDocs: new Map(),
    deletedDocs: new Map(),
    saveExpanded() {}
  });
}

const documentInBookB = { id: "doc-b", box: "book-b", path: "/doc-b.sy", hpath: "/示例" };

test("a new suite whiteboard appears under the right folder before the index refresh finishes", async () => {
  const plugin = directoryRefreshFixture();
  const folder = { id: "qa", box: "book-a", path: "/qa.sy", hpath: "/示例目录", ial: 'custom-cdh-folder="true"' };
  const sameName = { ...folder, id: "other", path: "/other.sy" };
  plugin.nav.boxDocs = [sameName, folder];
  plugin.nav.closed = new Set([folder.path, sameName.path]);
  plugin.docCtxId = "already-open";
  plugin.syncViews = () => {};
  plugin.lifecycle = new AbortController();
  const view = Object.assign(Object.create(NavView.prototype), { plugin });
  let html;
  let finishRefresh;
  plugin.navView = { render: () => { html = view.renderTree(view.buildTree(plugin.nav.boxDocs)); } };
  plugin.refreshAllViews = () => new Promise(resolve => { finishRefresh = resolve; });
  const refresh = plugin.onSuiteDocumentCreated({
    id: "whiteboard", box: "book-a", path: "/qa/whiteboard.sy", hpath: "/示例目录/新建白板", title: "新建白板", kind: "whiteboard"
  });
  assert.match(html, /style="--depth:1"[^>]*data-id="whiteboard"/);
  assert.match(html, /cdh-file-whiteboard/);
  assert.deepEqual([...plugin.nav.expanded], [folder.path]);
  assert.deepEqual([...plugin.nav.closed], [sameName.path]);
  assert.equal(plugin.docCtxId, "already-open");
  plugin.lifecycle.abort();
  finishRefresh();
  await refresh;
});

test("revealing an import expands its collapsed ancestors, highlights only the imported row and scrolls to it", async () => {
  const plugin = directoryRefreshFixture();
  const folder = { id: "outer", box: "book-a", path: "/outer.sy", hpath: "/外层" };
  const nested = { id: "inner", box: "book-a", path: "/outer/inner.sy", hpath: "/外层/内层" };
  const imported = { id: "new", box: "book-a", path: "/outer/inner/new.sy", hpath: "/外层/内层/新文件.mm", title: "新文件.mm", kind: "mindmap" };
  plugin.nav.boxDocs = [folder, nested];
  plugin.nav.closed = new Set([folder.path, nested.path, "/other.sy"]);
  plugin.lifecycle = new AbortController();
  plugin.fetchOutline = async () => ({ title: imported.title, outline: [] });
  plugin.fetchBacklinks = async () => [];
  plugin.showHome = () => assert.fail("revealing an import must keep its editor visible");

  const view = Object.create(NavView.prototype);
  let scrollCount = 0;
  let html = "";
  const scroll = { scrollTop: 0, querySelector: () => html.includes("is-current") ? {
    dataset: { id: imported.id }, scrollIntoView: () => scrollCount++
  } : null };
  Object.assign(view, {
    plugin, state: {},
    sideHTML: () => view.renderTree(view.buildTree(plugin.nav.boxDocs)),
    el: { querySelector: () => scroll, set innerHTML(value) { html = value; } }
  });
  plugin.navView = view;

  await plugin.revealImportedDocument(imported);
  assert.match(html, /class="cdh-tree-row is-current"[^>]*data-id="new"/);
  assert.equal(html.match(/is-current/g).length, 1);
  assert.equal(scrollCount, 1);
  assert.deepEqual([...plugin.nav.closed], ["/other.sy"]);
  assert.equal(plugin.pendingDocs.has(imported.id), true);
});

test("revealing an import in another notebook switches the sidebar without opening home", async () => {
  const plugin = directoryRefreshFixture();
  const selections = [];
  plugin.nav.closed = new Set();
  plugin.navView = { render() {}, revealDoc: id => selections.push(id) };
  plugin.lifecycle = new AbortController();
  plugin.loadExpanded = () => ({ open: new Set(), closed: new Set() });
  plugin.fetchBoxDocs = async box => [...plugin.pendingDocs.values()].map(item => item.row).filter(row => row.box === box);
  plugin.fetchOutline = async () => ({ title: "示例", outline: [] });
  plugin.fetchBacklinks = async () => [];
  plugin.showHome = () => assert.fail("revealing an import must keep its editor visible");
  plugin.syncViews = () => {};

  await plugin.revealImportedDocument({ ...documentInBookB, title: "示例" });
  assert.equal(plugin.nav.openBoxId, documentInBookB.box);
  assert.equal(plugin.nav.boxDocs[0].id, documentInBookB.id);
  assert.deepEqual(selections, [documentInBookB.id]);
});

test("creating in another notebook does not insert into the open directory", () => {
  const plugin = directoryRefreshFixture();
  plugin.addDocLocal({ ...documentInBookB });
  assert.equal(plugin.pendingDocs.has(documentInBookB.id), true);
  assert.equal(plugin.nav.boxDocs.some(row => row.id === documentInBookB.id), false);
});

test("deletion clears a pending creation even when no directory is open", () => {
  const plugin = directoryRefreshFixture();
  plugin.nav.boxDocs = null;
  plugin.pendingDocs.set(documentInBookB.id, { row: documentInBookB, at: Date.now() });
  plugin.dropDocLocal(documentInBookB.id);
  assert.equal(plugin.pendingDocs.has(documentInBookB.id), false);
});

test("homepage recent documents exclude a deleted item in another notebook", async () => {
  const plugin = directoryRefreshFixture();
  plugin.config = { pins: [] };
  plugin.api = async (endpoint, body) => {
    if (endpoint.endsWith("/lsNotebooks")) return { notebooks: [{ id: "book-b" }] };
    return body.stmt.includes("COUNT") ? [] : [documentInBookB];
  };
  plugin.dropDocLocal(documentInBookB.id);
  const { recent } = await plugin.fetchState();
  assert.equal(recent.some(row => row.id === documentInBookB.id), false);
});

test("an older homepage refresh cannot replace a newer result", async () => {
  const view = Object.create(HomeView.prototype);
  let finishFirst;
  let finishSecond;
  const requests = [
    new Promise(resolve => { finishFirst = resolve; }),
    new Promise(resolve => { finishSecond = resolve; })
  ];
  view.plugin = { fetchState: () => requests.shift() };
  view.render = () => {};
  const first = view.reload();
  const second = view.reload();
  finishSecond({ recent: [] });
  await second;
  finishFirst({ recent: [documentInBookB] });
  await first;
  assert.equal(view.state.recent.length, 0);
});

test("an older sidebar refresh cannot replace a newer result", async () => {
  const view = Object.create(NavView.prototype);
  let finishFirst;
  const requests = [new Promise(resolve => { finishFirst = resolve; }), Promise.resolve({ countMap: { book: 2 } })];
  view.plugin = { fetchNavState: () => requests.shift() };
  view.render = () => {};
  const first = view.refresh();
  await view.refresh();
  finishFirst({ countMap: { book: 1 } });
  await first;
  assert.equal(view.state.countMap.book, 2);
});

test("a batch of created documents updates the sidebar once without changing the current selection", async () => {
  const plugin = directoryRefreshFixture();
  plugin.docCtxId = "current-document";
  let refreshes = 0;
  plugin.afterDocChange = async () => { refreshes++; };
  const entries = ["one", "two"].map(id => ({ id, box: "book-a", path: `/${id}.sy`, hpath: `/${id}`, title: id }));
  await plugin.onSuiteDocumentCreated(entries);
  assert.deepEqual(plugin.nav.boxDocs.map(row => row.id), ["one", "two"]);
  assert.equal(refreshes, 1);
  assert.equal(plugin.docCtxId, "current-document");
});

test("closed tab cleanup preserves live, custom and unindexed tabs and skips a changed list", async () => {
  const key = "local-closed-tabs";
  const open = "20260101000000-openbox";
  const closed = "20260101000001-closedb";
  const missing = "20260101000002-missing";
  const live = "20260101000003-livedoc";
  const editor = (rootId, notebookId) => ({ children: { instance: "Editor", rootId, notebookId } });
  const stale = editor(missing, open);
  const keep = [editor(live, open), editor(missing, closed), { children: { instance: "Custom", rootId: missing } }];
  const tabs = [stale, ...keep, stale];
  const plugin = Object.create(context.module.exports.prototype);
  plugin.lifecycle = new AbortController();
  plugin.app = { appId: "test-client" };
  context.siyuan = { storage: { [key]: tabs } };
  const writes = [];
  let persisted = tabs.concat(editor(live, open));
  plugin.api = async (url, body) => {
    if (url.endsWith("/lsNotebooks")) return { notebooks: [{ id: open, closed: false }, { id: closed, closed: true }] };
    if (url.endsWith("/sql")) return [{ id: live, box: open }, { id: "", box: open }];
    if (url.endsWith("/getLocalStorage")) return { [key]: persisted };
    if (url.endsWith("/setLocalStorageVal")) { writes.push(body); return; }
    assert.fail(url);
  };
  try {
    await plugin.pruneClosedTabs();
    assert.equal(writes.length, 0);
    persisted = tabs.map(({ children }) => ({ children: Object.fromEntries(Object.entries(children).reverse()) }));
    await plugin.pruneClosedTabs();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].app, "test-client");
    assert.equal(JSON.stringify(writes[0].val), JSON.stringify(keep));
    assert.equal(JSON.stringify(context.siyuan.storage[key]), JSON.stringify(keep));
  } finally {
    delete context.siyuan;
  }
});

test("refresh does not replace a newly selected notebook's documents", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  plugin.nav = { openBoxId: "A", boxDocs: [] };
  plugin.views = [];
  let finish;
  plugin.fetchBoxDocs = () => new Promise(resolve => { finish = resolve; });
  const pending = plugin.refreshAllViews();
  plugin.nav.openBoxId = "B";
  plugin.nav.boxDocs = [{ box: "B" }];
  finish([{ box: "A" }]);
  await pending;
  assert.equal(plugin.nav.boxDocs[0].box, "B");
});

test("tree drag moves by ID and rejects descendants and external files", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  const source = { id: "source", box: "box", path: "/source.sy", hpath: "/重名" };
  const descendant = { id: "child", box: "box", path: "/source/child.sy" };
  const destination = { id: "folder", box: "box", path: "/other/folder.sy", hpath: "/重名/文件夹" };
  plugin.nav = { boxDocs: [source, descendant, destination] };
  plugin.pendingDocs = new Map();
  plugin.afterDocChange = async () => {};
  const calls = [];
  plugin.api = async (endpoint, body) => calls.push([endpoint, body.fromIDs[0], body.toID]);
  const listeners = {};
  const view = new NavView({
    contains: () => true,
    classList: { add() {} },
    addEventListener: (type, callback) => { listeners[type] = callback; }
  }, Object.assign(plugin, { fetchNavState: async () => new Promise(() => {}) }));
  let pending;
  view.run = fn => { pending = fn(); };
  const row = id => ({ dataset: { menu: "doc", id }, classList: { add() {}, remove() {} } });
  const store = new Map();
  const transfer = { get types() { return [...store.keys()]; }, setData: store.set.bind(store), getData: store.get.bind(store) };
  let accepted = false;
  const event = (id, dataTransfer = transfer) => ({
    target: { closest: () => row(id) }, dataTransfer,
    preventDefault() { accepted = true; }, stopPropagation() {}
  });
  listeners.dragstart(event("source"));
  listeners.dragover(event("child"));
  listeners.dragover(event("folder", { types: ["Files"] }));
  assert.equal(accepted, false);
  listeners.dragover(event("folder"));
  assert.equal(accepted, true);
  listeners.drop(event("folder"));
  await pending;
  assert.deepEqual(calls, [["/api/filetree/moveDocsByID", "source", "folder"]]);
});

test("moving a folder updates both branches immediately and a stale index cannot undo the move", async () => {
  const plugin = directoryRefreshFixture();
  const source = { id: "source", box: "book-a", path: "/original/source.sy", hpath: "/来源/资料" };
  const child = { id: "child", box: "book-a", path: "/original/source/child.sy", hpath: "/来源/资料/子页" };
  const destination = { id: "target", box: "book-a", path: "/target.sy", hpath: "/目标" };
  const stale = [source, child, destination];
  plugin.nav.boxDocs = stale;
  plugin.nav.expanded.add(source.path);
  plugin.nav.closed = new Set([destination.path]);
  let indexRows = stale;
  let finishRefresh;
  let refreshStarted;
  const started = new Promise(resolve => { refreshStarted = resolve; });
  plugin.api = async endpoint => endpoint.endsWith("/sql") ? indexRows : null;
  plugin.afterDocChange = () => new Promise(resolve => { finishRefresh = resolve; refreshStarted(); });
  const move = plugin.moveDocTo(source, destination.id);
  await started;
  const expectedPaths = ["/target.sy", "/target/source.sy", "/target/source/child.sy"];
  assert.deepEqual(Array.from(plugin.nav.boxDocs, row => row.path), expectedPaths);
  assert.deepEqual([...plugin.nav.expanded], ["/target/source.sy", "/target.sy"]);
  assert.equal(plugin.nav.closed.has(destination.path), false);
  assert.deepEqual(Array.from(await plugin.fetchBoxDocs("book-a"), row => row.path).sort(), expectedPaths.slice().sort());
  assert.equal(plugin.pendingDocs.size, 2);
  indexRows = plugin.nav.boxDocs;
  await plugin.fetchBoxDocs("book-a");
  assert.equal(plugin.pendingDocs.size, 0);
  finishRefresh();
  await move;
});

test("a cross-notebook move hides the old indexed row and shows its subtree in the destination", async () => {
  const plugin = directoryRefreshFixture();
  const source = { id: "source", box: "book-a", path: "/original/source.sy", hpath: "/来源/资料" };
  const child = { id: "child", box: "book-a", path: "/original/source/child.sy", hpath: "/来源/资料/子页" };
  plugin.nav.boxDocs = [source, child];
  plugin.afterDocChange = async () => {};
  plugin.api = async (endpoint, body) => endpoint.endsWith("/sql") && body.stmt.includes("box='book-a'") ? [source, child] : [];
  await plugin.moveDocTo(source, "book-b");
  assert.equal(plugin.nav.boxDocs.length, 0);
  assert.equal((await plugin.fetchBoxDocs("book-a")).length, 0);
  assert.deepEqual(Array.from(await plugin.fetchBoxDocs("book-b"), row => [row.box, row.path, row.hpath]), [
    ["book-b", "/source.sy", "/资料"], ["book-b", "/source/child.sy", "/资料/子页"]
  ]);
});

test("a failed move leaves the current directory and pending rows untouched", async () => {
  const plugin = directoryRefreshFixture();
  const source = { id: "source", box: "book-a", path: "/source.sy", hpath: "/资料" };
  const rows = plugin.nav.boxDocs = [source];
  plugin.api = async () => { throw Error("move rejected"); };
  await assert.rejects(plugin.moveDocTo(source, "book-b"), /move rejected/);
  assert.equal(plugin.nav.boxDocs, rows);
  assert.equal(plugin.pendingDocs.size, 0);
});

test("renaming a folder survives an old index response and updates only its own descendants", async () => {
  const plugin = directoryRefreshFixture();
  const folder = { id: "folder", box: "book-a", path: "/folder.sy", hpath: "/旧名称", content: "旧名称" };
  const child = { id: "child", box: "book-a", path: "/folder/child.sy", hpath: "/旧名称/子页", content: "子页" };
  const unrelated = { ...child, id: "unrelated", path: "/other/unrelated.sy" };
  let indexed = [folder, child, unrelated];
  plugin.nav.boxDocs = indexed.map(row => ({ ...row }));
  plugin.api = async () => indexed;
  plugin.patchDocLocal(folder, "新名称");
  const patched = ["/新名称", "/新名称/子页", "/旧名称/子页"];
  assert.deepEqual(Array.from(await plugin.fetchBoxDocs("book-a"), row => row.hpath), patched);
  assert.equal(plugin.pendingDocs.size, 2);
  indexed = plugin.nav.boxDocs;
  await plugin.fetchBoxDocs("book-a");
  assert.equal(plugin.pendingDocs.size, 0);
});

test("toggling a folder flag survives stale data and preserves the whiteboard attribute", async () => {
  const plugin = directoryRefreshFixture();
  const row = { id: "page", box: "book-a", path: "/page.sy", hpath: "/白板", ial: '{: custom-cloud-document-kind="whiteboard"}' };
  let indexed = [{ ...row }];
  plugin.nav.boxDocs = [row];
  plugin.api = async endpoint => endpoint.endsWith("/sql") ? indexed : null;
  plugin.afterDocChange = async () => {};
  await plugin.setFolderFlag(row, true);
  assert.match((await plugin.fetchBoxDocs("book-a"))[0].ial, /custom-cdh-folder="true"/);
  assert.match(row.ial, /custom-cloud-document-kind="whiteboard"/);
  indexed = [{ ...row }];
  await plugin.fetchBoxDocs("book-a");
  assert.equal(plugin.pendingDocs.size, 0);
  await plugin.setFolderFlag(row, false);
  const cleared = (await plugin.fetchBoxDocs("book-a"))[0].ial;
  assert.doesNotMatch(cleared, /custom-cdh-folder/);
  assert.match(cleared, /custom-cloud-document-kind="whiteboard"/);
});

test("a duplicate appears under its physical parent even if folder titles are identical", async () => {
  const plugin = directoryRefreshFixture();
  const folder = { id: "folder", box: "book-a", path: "/folder.sy", hpath: "/同名" };
  const other = { ...folder, id: "other", path: "/other.sy" };
  plugin.nav.boxDocs = [other, folder];
  plugin.api = async () => ({ id: "copy", notebook: "book-a", path: "/folder/copy.sy", hPath: "/同名/副本" });
  plugin.afterDocChange = async () => {};
  await plugin.duplicateDoc({ box: "book-a", id: "original" });
  assert.equal(plugin.nav.boxDocs.find(row => row.id === "copy").path, "/folder/copy.sy");
  assert.deepEqual([...plugin.nav.expanded], [folder.path]);
});

test("notebook counts reflect local create, subtree move and delete without double counting an updated index", async () => {
  const plugin = directoryRefreshFixture();
  plugin.loadConfig = async () => ({});
  const root = { id: "root", box: "book-a", path: "/root.sy", hpath: "/根" };
  const child = { id: "child", box: "book-a", path: "/root/child.sy", hpath: "/根/子页" };
  const fresh = { id: "new", box: "book-a", path: "/new.sy", hpath: "/新文档" };
  plugin.nav.boxDocs = [root, child];
  let indexed = [root, child];
  plugin.api = async (endpoint, body) => {
    if (endpoint.endsWith("/lsNotebooks")) return { notebooks: [{ id: "book-a" }, { id: "book-b" }] };
    assert.match(body.stmt, /COUNT/);
    return [...["book-a", "book-b"].map(box => ({ id: "", box, c: indexed.filter(row => row.box === box).length })),
      ...indexed.filter(row => body.stmt.includes(`'${row.id}'`)).map(row => ({ id: row.id, box: row.box }))];
  };
  const sidebar = await plugin.fetchNavState();
  const counts = state => [state.countMap["book-a"] || 0, state.countMap["book-b"] || 0];
  assert.deepEqual(counts(sidebar), [2, 0]);
  plugin.addDocLocal(fresh);
  assert.deepEqual(counts(sidebar), [3, 0]);
  plugin.patchMovedDocs(root, null, "book-b", plugin.nav.boxDocs);
  assert.deepEqual(counts(sidebar), [1, 2]);
  assert.deepEqual(counts(await plugin.fetchNavState()), [1, 2]);
  indexed = [fresh, ...[root, child].map(row => ({ ...row, box: "book-b" }))];
  assert.deepEqual(counts(await plugin.fetchNavState()), [1, 2]);
  plugin.dropDocLocal(fresh.id, fresh.box);
  assert.deepEqual(counts(await plugin.fetchNavState()), [0, 2]);
  indexed = indexed.filter(row => row.id !== fresh.id);
  assert.deepEqual(counts(await plugin.fetchNavState()), [0, 2]);
});

test("a count query in flight when a document is created is retried with the new document ID", async () => {
  const plugin = directoryRefreshFixture();
  let firstResponse;
  const queries = [];
  plugin.api = async (endpoint, { stmt }) => {
    queries.push(stmt);
    if (queries.length === 1) return new Promise(resolve => { firstResponse = resolve; });
    return [{ id: "", box: "book-a", c: 1 }, { id: "new", box: "book-a", c: 0 }];
  };
  const poll = plugin.fetchCountSnapshot();
  plugin.addDocLocal({ id: "new", box: "book-a", path: "/new.sy", hpath: "/新文档" });
  firstResponse([{ id: "", box: "book-a", c: 1 }]);
  assert.equal(plugin.projectCounts(await poll)["book-a"], 1);
  assert.equal(queries.length, 2);
  assert.match(queries[1], /id IN \('new'\)/);
});

test("new document defaults to the clicked folder and creates under its ID", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  const folder = { id: "folder", box: "box", hpath: "/项目/资料", content: "资料" };
  plugin.nav = { openBoxId: "box", expanded: new Set(), closed: new Set() };
  await NavView.prototype.onAction.call({ plugin }, "folderEmpty", null, {
    closest: () => ({ dataset: { id: folder.id, box: folder.box } })
  });
  const fields = Object.fromEntries(["title", "box", "parent", "location-status", "create", "cancel"].map(name => [
    name, { addEventListener(type, fn) { this[type] = fn; }, focus() {} }
  ]));
  fields.title.value = "会议纪要";
  fields.box.value = "box";
  context.dialogElement = { querySelector: selector => fields[selector.slice(10, -1)] };
  plugin.fetchBoxDocs = async () => [folder];
  plugin.afterDocChange = async () => {};
  plugin.pendingDocs = new Map();
  plugin.views = new Set();
  plugin.nav.boxDocs = [folder];
  plugin.saveExpanded = () => {};
  let created, opened;
  plugin.api = async (_endpoint, body) => { created = body; return "new"; };
  plugin.openDoc = async id => { opened = id; };
  plugin.openCreateDialog({ notebooks: [{ id: "box", name: "知识库" }] }, "box");
  await new Promise(setImmediate);
  assert.equal(fields.parent.value, folder.id);
  await fields.create.click();
  assert.equal(created.parentID, folder.id);
  assert.equal(created.path, "/项目/资料/会议纪要");
  assert.equal(opened, "new");
  assert.equal(plugin.nav.boxDocs.some(doc => doc.id === "new"), true);
});

test("compact tree separates folder expansion, document opening and typed files", () => {
  const view = Object.create(NavView.prototype);
  view.plugin = { manualOrder: context.module.exports.prototype.manualOrder, nav: { openBoxId: "box", expanded: new Set(), boxDocs: [
    { id: "folder", box: "box", hpath: "/资料", content: "资料", ial: 'custom-cdh-folder="true"' },
    { id: "doc", box: "box", hpath: "/硬件", content: "硬件" },
    { id: "sheet", box: "box", hpath: "/盘点", content: "盘点", ial: '{: custom-cloud-document-kind="spreadsheet"}' },
    { id: "child", box: "box", hpath: "/硬件/配置", content: "配置" }
  ] } };
  const html = view.sideTreeHTML();
  assert.doesNotMatch(html, /cdh-tree-tools/);
  assert.match(html, /data-id="folder"[^>]+data-act="folderEmpty"/);
  assert.match(html, /data-id="doc"[^>]+data-act="open"[^>]+>\s*<button[^>]+aria-expanded="false"/);
  assert.match(html, /电子表格[^>]+>\s*<span[^>]+>\s*<\/span>\s*<span class="cdh-tree-icon cdh-file-spreadsheet"/);
  assert.ok(view.boxMenuItems({ id: "box" }).some(item => item.label === "全部收起"));
});
test("notebook browsing uses document IDs to keep same-title branches separate", async () => {
  const view = Object.create(HomeView.prototype);
  const doc = (id, hpath, path, ial) => ({ id, box: "box", content: hpath.split("/").at(-1), hpath, path, ial });
  view.state = { notebooks: [{ id: "box", name: "Notebook" }], countMap: {} };
  view.plugin = { manualOrder: context.module.exports.prototype.manualOrder, nav: { openBoxId: "box", boxDocs: [
    doc("a", "/Same", "/a.sy"), doc("b", "/Same", "/b.sy"),
    doc("leaf", "/Same/Leaf", "/a/leaf.sy"),
    doc("empty", "/Same/Empty", "/b/empty.sy", 'custom-cdh-folder="true"')
  ] } };
  view.render = () => view.boxPaneHTML();
  const root = view.render();
  assert.match(root, /data-act="browse" data-id="a"/);
  assert.doesNotMatch(root, /data-id="leaf"/);
  const folder = await view.onAction("browse", "a");
  assert.match(folder, /data-act="open" data-id="leaf"/);
  assert.doesNotMatch(folder, /data-id="empty"/);
  assert.match(folder, /data-act="create-here" data-id="a"/);
  assert.match(await view.onAction("browse", "b"), /data-act="browse" data-id="empty"/);
  assert.match(await view.onAction("browse", "empty"), /aria-current="location">Empty/);
  assert.match(await view.onAction("browse", ""), /data-act="browse" data-id="a"/);
});

test("manual ordering persists IDs, survives reload and rolls back a failed save", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  plugin.config = { pins: [], navigationOrder: ["other"] };
  plugin.loadConfig = async () => plugin.config;
  let saved;
  plugin.saveConfig = async () => { saved = JSON.parse(JSON.stringify(plugin.config)); };
  plugin.syncViews = async () => {};
  await plugin.reorderNavigation("c", "a", false, ["a", "b", "c"]);
  assert.equal(JSON.stringify(saved.navigationOrder), JSON.stringify(["other", "c", "a", "b"]));
  plugin.config = saved;
  assert.ok(plugin.manualOrder("c", "a") < 0);
  plugin.saveConfig = async () => { throw Error("write failed"); };
  await assert.rejects(plugin.reorderNavigation("a", "c", false, ["c", "a", "b"]), /write failed/);
  assert.equal(JSON.stringify(plugin.config.navigationOrder), JSON.stringify(["other", "c", "a", "b"]));
});

test("drop edges reorder siblings while the center moves into a document", () => {
  const source = { id: "a", box: "book", path: "/a.sy" };
  const target = { id: "b", box: "book", path: "/b.sy" };
  const view = Object.create(NavView.prototype);
  view.draggedDoc = source;
  view.el = { contains: () => true };
  view.plugin = { nav: { boxDocs: [source, target] }, isSelfOrDescendant: () => false };
  const row = { dataset: { menu: "doc", id: "b" }, getBoundingClientRect: () => ({ top: 100, height: 40 }) };
  const event = y => ({ target: { closest: selector => selector === ".cdh-side-scroll" ? null : row }, clientY: y, dataTransfer: { types: ["application/x-cloud-docs-home-document"] } });
  assert.equal(view.docDropTarget(event(102)).order, "before");
  assert.equal(view.docDropTarget(event(138)).order, "after");
  assert.equal(view.docDropTarget(event(120)).order, undefined);
  view.draggedDoc = { id: "first", notebook: true };
  row.dataset = { menu: "box", box: "second" };
  assert.equal(view.docDropTarget(event(102)).order, "before");
  assert.equal(view.docDropTarget(event(138)).order, "after");
});

test("notebook gaps accept ordering instead of requiring a row hit", () => {
  const view = Object.create(NavView.prototype);
  view.draggedDoc = { id: "career", notebook: true };
  const row = (id, top) => ({ dataset: { box: id }, getBoundingClientRect: () => ({ top, height: 30 }) });
  const rows = [row("inbox", 100), row("saved", 140), row("career", 180)];
  const scroll = { querySelectorAll: () => rows };
  view.el = { contains: () => true };
  const event = y => ({
    clientY: y, target: { closest: selector => selector === ".cdh-side-scroll" ? scroll : null },
    dataTransfer: { types: ["application/x-cloud-docs-home-document"] }
  });
  assert.equal(view.docDropTarget(event(95)).id, "inbox");
  assert.equal(view.docDropTarget(event(95)).order, "before");
  assert.equal(view.docDropTarget(event(135)).id, "saved");
  assert.equal(view.docDropTarget(event(135)).order, "before");
});

test("failed or corrupt config reads cannot overwrite settings and can be retried", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  let writes = 0;
  plugin.saveData = async () => { writes++; };
  plugin.loadData = async () => { throw Error("offline"); };
  await assert.rejects(plugin.loadConfig(), /offline/);
  await assert.rejects(plugin.saveConfig(), /offline/);
  assert.equal(writes, 0);
  plugin.loadData = async () => "{bad json";
  await assert.rejects(plugin.saveConfig());
  assert.equal(writes, 0);
  plugin.loadData = async () => ({ pins: [{ id: "old", title: "Saved" }], navigationOrder: ["b", "a"] });
  const recovered = await plugin.loadConfig();
  assert.equal(recovered.pins[0].id, "old");
  await plugin.saveConfig();
  assert.equal(writes, 1);
});

test("manual, name and updated modes reorder both document views and survive reload", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  const docs = [
    { id: "a", box: "book", path: "/a.sy", hpath: "/Apple", content: "Apple", updated: "20260101" },
    { id: "b", box: "book", path: "/b.sy", hpath: "/Banana", content: "Banana", updated: "20260103" },
    { id: "c", box: "book", path: "/c.sy", hpath: "/Cherry", content: "Cherry", updated: "20260102" }
  ];
  plugin.config = { pins: [], navigationOrder: ["c", "b", "a"] };
  plugin.nav = { openBoxId: "book", expanded: new Set(), boxDocs: docs, sortMode: "manual" };
  let persisted;
  plugin.saveData = async (_key, config) => { persisted = JSON.stringify(config); };
  plugin.syncViews = () => {};
  const tree = Object.create(NavView.prototype); tree.plugin = plugin;
  const home = Object.create(HomeView.prototype); home.plugin = plugin;
  home.state = { notebooks: [{ id: "book", name: "Book" }], countMap: {} };
  const order = html => [...html.matchAll(/data-id="([abc])"/g)].map(match => match[1])
    .filter((id, index, ids) => ids.indexOf(id) === index);
  for (const [mode, ids] of [["manual", ["c","b","a"]], ["name", ["a","b","c"]], ["time", ["b","c","a"]]]) {
    await plugin.setSortMode(mode);
    assert.deepEqual(order(tree.sideTreeHTML()), ids);
    assert.deepEqual(order(home.boxPaneHTML()), ids);
  }
  const restored = Object.create(context.module.exports.prototype);
  restored.nav = {};
  restored.loadData = async () => persisted;
  await restored.loadConfig();
  assert.equal(restored.nav.sortMode, "time");
  assert.equal(restored.config.navigationOrder[0], "c");
});

test("homepage notebook cards use the same saved order as sidebar", () => {
  const plugin = Object.create(context.module.exports.prototype);
  plugin.config = { pins: [], navigationOrder: ["b", "a"] };
  const home = Object.create(HomeView.prototype);
  home.plugin = plugin;
  home.state = { config: plugin.config, openNotebooks: [{id:"a"},{id:"b"}], recent: [] };
  home.notebookCard = book => "<article>" + book.id + "</article>";
  assert.match(home.homePaneHTML(), /<article>b<.article><article>a<.article>/);
});

test("queued sorting preserves the newest choice after an earlier save fails", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  plugin.config = { pins: [], documentSortMode: "manual" };
  plugin.nav = { sortMode: "manual" };
  plugin.syncViews = () => {};
  let rejectFirst, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  let count = 0;
  plugin.saveConfig = async () => {
    count++;
    if (count === 1) { entered(); await new Promise((_resolve, reject) => { rejectFirst = reject; }); }
  };
  const first = plugin.setSortMode("name");
  const rejected = assert.rejects(first, /failed/);
  await ready;
  const second = plugin.setSortMode("time");
  rejectFirst(Error("failed"));
  await rejected; await second;
  assert.equal(plugin.nav.sortMode, "time");
  assert.equal(plugin.config.documentSortMode, "time");
});

test("same-title folders stay separate by physical document IDs", () => {
  const view = Object.create(NavView.prototype);
  view.plugin = { nav: {} };
  const row = (id, path, hpath) => ({ id, path, hpath, content: hpath.split("/").at(-1) });
  const tree = view.buildTree([
    row("a", "/a.sy", "/Same"), row("b", "/b.sy", "/Same"),
    row("leaf", "/a/leaf.sy", "/Same/Leaf")
  ]);
  assert.equal(tree.children.size, 2);
  assert.equal(tree.children.get("a").children.get("leaf").doc.id, "leaf");
  assert.equal(tree.children.get("b").children.size, 0);
});

test("created child stays visible while the SQL index still has the old list", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  const parent = {id:"folder", box:"book", path:"/folder.sy", hpath:"/Same", content:"Same"};
  plugin.nav = {boxDocs:[parent], expanded:new Set(), closed:new Set()};
  plugin.pendingDocs = new Map();
  plugin.deletedDocs = new Map();
  plugin.saveExpanded = () => {};
  plugin.api = async () => [{...parent}];
  plugin.addDocLocal({id:"new",box:"book",hpath:"/Same/New",content:"New"}, "folder");
  assert.equal(plugin.nav.boxDocs[1].path, "/folder/new.sy");
  assert.equal(plugin.nav.expanded.has("/folder.sy"), true);
  const rows = await plugin.fetchBoxDocs("book");
  assert.equal(rows.some(row => row.id === "new"), true);
});

test("deleted subtree cannot return from a stale SQL response and same-name siblings remain", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  const rows = [
    {id:"folder",box:"book",path:"/folder.sy",hpath:"/Same"},
    {id:"child",box:"book",path:"/folder/child.sy",hpath:"/Same/Child"},
    {id:"other",box:"book",path:"/other.sy",hpath:"/Same"}
  ];
  plugin.nav = {boxDocs:rows.map(row=>({...row}))};
  plugin.pendingDocs = new Map([["child",{row:rows[1],at:Date.now()}]]);
  plugin.deletedDocs = new Map();
  plugin.api = async () => rows.map(row=>({...row}));
  plugin.dropDocLocal("folder");
  assert.deepEqual(plugin.nav.boxDocs.map(row=>row.id), ["other"]);
  assert.deepEqual(Array.from(await plugin.fetchBoxDocs("book"), row => row.id), ["other"]);
  assert.equal(plugin.pendingDocs.has("child"), false);
  plugin.api = async () => [rows[2]];
  await plugin.fetchBoxDocs("book");
  assert.equal(plugin.deletedDocs.size, 0);
});

test("document changes render local rows before a slow directory fetch resolves", async () => {
  const plugin = Object.create(context.module.exports.prototype);
  const seen = [];
  let finish;
  plugin.navView = {render:()=>seen.push("tree")};
  plugin.syncViews = ()=>seen.push("content");
  plugin.refreshAllViews = ()=>new Promise(resolve=>{finish=resolve});
  context.setTimeout = () => 1;
  context.clearTimeout = () => {};
  try {
    const pending = plugin.afterDocChange();
    assert.deepEqual(seen,["tree","content"]);
    finish();
    await pending;
  } finally {delete context.setTimeout;delete context.clearTimeout;}
});

function interceptModal(t, open) {
  const original = context.showModal;
  context.showModal = open;
  t.after(() => { context.showModal = original; });
}

test("delete checks hidden direct children by physical path from home and same-name folders", async t => {
  const plugin = directoryRefreshFixture();
  const doc = { id: "parent", box: "A", hpath: "/同名", path: "/parent.sy" };
  let prompts = 0;
  plugin.api = async (path, body) => {
    if (path.endsWith("getPathByID")) {
      assert.equal(body.id, doc.id);
      return { notebook: doc.box, path: doc.path };
    }
    assert.equal(path, "/api/filetree/listDocsByPath");
    assert.equal(body.path, doc.path);
    assert.equal(body.notebook, doc.box);
    assert.equal(body.maxListCount, 0);
    assert.equal(body.showHidden, true);
    return { files: [{ id: "child" }] };
  };
  interceptModal(t, ({ body }) => {
    prompts++;
    assert.match(body, /1 篇直接子文档及其所有下级文档/);
    return false;
  });
  plugin.nav.boxDocs = null;
  await plugin.removeDoc(doc);
  plugin.nav.boxDocs = [doc, { id: "child", path: "/parent/child.sy", hpath: "/同名/1" },
    { id: "unrelated", path: "/other/unrelated.sy", hpath: "/同名/2" }];
  await plugin.removeDoc(doc);
  assert.equal(prompts, 2);
});

test("delete stops when children change during confirmation or cannot be checked", async t => {
  const plugin = directoryRefreshFixture();
  plugin.afterDocChange = async () => {};
  let children = [];
  let deletes = 0;
  plugin.api = async path => {
    if (path.endsWith("getPathByID")) return { notebook: "book-b", path: "/doc-b.sy" };
    if (path.endsWith("listDocsByPath")) return { files: children };
    if (path.endsWith("removeDocByID")) deletes++;
  };
  interceptModal(t, () => { children = [{ id: "added" }]; return true; });
  await assert.rejects(plugin.removeDoc(documentInBookB), /目录已变化/);
  children = null;
  await assert.rejects(plugin.removeDoc(documentInBookB), /无法确认/);
  assert.equal(deletes, 0);
  children = [{ id: "added" }];
  await plugin.removeDoc(documentInBookB);
  assert.equal(deletes, 1);
});

test("move selector ignores late notebook responses and blocks submission until ready", async t => {
  const plugin = directoryRefreshFixture();
  const pending = new Map();
  plugin.api = async () => ({ notebooks: [{ id: "A" }, { id: "B" }] });
  plugin.fetchBoxDocs = id => new Promise(resolve => pending.set(id, resolve));
  const box = { value: "A", addEventListener(type, fn) { this.change = fn; } };
  const parent = { value: "" };
  const button = {};
  const card = { querySelector: key => ({ "[data-cdh-box]": box, "[data-cdh-parent]": parent, "[data-cdh-ok]": button })[key] };
  let move;
  plugin.moveDocTo = async (...args) => { move = args; };
  interceptModal(t, async ({ onMount, onSubmit }) => {
    onMount(card);
    assert.equal(button.disabled, true);
    assert.equal(onSubmit(card), false);
    box.value = "B";
    const second = box.change();
    assert.equal(onSubmit(card), false);
    pending.get("B")([{ id: "folder-b", box: "B", hpath: "/目标" }]);
    await second;
    pending.get("A")([{ id: "folder-a", box: "A", hpath: "/来源" }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(button.disabled, false);
    assert.equal(parent.disabled, false);
    assert.match(parent.innerHTML, /folder-b/);
    assert.doesNotMatch(parent.innerHTML, /folder-a/);
    parent.value = "folder-a";
    assert.equal(onSubmit(card), false);
    parent.value = "folder-b";
    return onSubmit(card) !== false;
  });
  await plugin.moveDoc(documentInBookB);
  assert.deepEqual(move, [documentInBookB, "folder-b", "B"]);
});

test("move rechecks a cached parent's notebook before calling the kernel", async () => {
  const plugin = directoryRefreshFixture();
  plugin.nav.boxDocs = [{ id: "folder", box: "A", path: "/folder.sy" }];
  const calls = [];
  plugin.api = async endpoint => {
    calls.push(endpoint);
    if (endpoint.endsWith("getPathByID")) return { notebook: "B", path: "/folder.sy" };
    return "/target";
  };
  await assert.rejects(plugin.moveDocTo(documentInBookB, "folder", "A"), /位置已改变/);
  assert.equal(calls.includes("/api/filetree/moveDocsByID"), false);
});

test("a failing backlinks request keeps outline usable and can retry separately", async () => {
  const plugin = directoryRefreshFixture();
  plugin.nav.docTab = "backlink";
  let outlineQueries = 0, backlinkQueries = 0;
  plugin.fetchOutline = async () => { outlineQueries++; return { title: "文档", outline: [{ name: "标题" }] }; };
  plugin.fetchBacklinks = async () => {
    if (++backlinkQueries === 1) throw Error("offline");
    return [{ id: "back", doc: "引用文档" }];
  };
  const view = Object.assign(Object.create(NavView.prototype), { plugin });
  await plugin.syncDocContext("doc");
  assert.match(view.docBoxHTML(), /反链读取失败/);
  assert.equal(plugin.docCtx.outline[0].name, "标题");
  await view.onAction("retryDocSection", null, { closest: () => null, dataset: { mode: "backlinks" } });
  assert.match(view.docBoxHTML(), /引用文档/);
  assert.equal(outlineQueries, 1);
  assert.equal(backlinkQueries, 2);
});

test("fast document switches discard earlier context even on return to the same ID", async () => {
  const plugin = directoryRefreshFixture();
  let finish;
  plugin.fetchOutline = () => new Promise(resolve => { finish = resolve; });
  plugin.fetchBacklinks = async () => [];
  const stale = plugin.syncDocContext("doc");
  plugin.fetchOutline = async () => ({ title: "新标题", outline: [] });
  await plugin.syncDocContext("other");
  await plugin.syncDocContext("doc");
  finish({ title: "旧标题", outline: [] });
  await stale;
  assert.equal(plugin.docCtx.title, "新标题");
});

test("a settled change shares one snapshot across sidebar and multiple home views", async () => {
  const plugin = directoryRefreshFixture();
  plugin.config = { pins: [] };
  const calls = [];
  const doc = { id: "new", box: "book-a", path: "/new.sy", hpath: "/新文档" };
  plugin.addDocLocal(doc);
  plugin.api = async (endpoint, { stmt }) => {
    calls.push(stmt || endpoint);
    if (!stmt) return { notebooks: [{ id: "book-a" }] };
    if (stmt.includes("COUNT")) return [{ id: "", box: "book-a", c: 1 }, doc];
    return [doc];
  };
  plugin.navView = Object.assign(Object.create(NavView.prototype), { plugin, render() {} });
  plugin.views = [1, 2].map(() => Object.assign(Object.create(HomeView.prototype), { plugin, render() {} }));
  await plugin.afterDocChange();
  assert.equal(plugin.pendingDocs.size, 0);
  assert.equal(plugin._afterTimer, undefined);
  assert.equal(calls.length, 4);
  assert.equal(plugin.navView.state.countMap["book-a"], 1);
  assert.equal(plugin.views[0].state.totalDocs, 1);
  assert.equal(plugin.views[1].state.recent[0].id, doc.id);
  await plugin.afterDocChange();
  assert.equal(calls.length, 8);
});

test("recent and search keep file types and prompt before sharing an editable attachment", async t => {
  const plugin = directoryRefreshFixture();
  plugin.config = { pins: [] };
  plugin.nav.openBoxId = null;
  const row = { ...documentInBookB, content: "示例", ial: 'custom-cloud-document-kind="mindmap"' };
  plugin.api = async (endpoint, body) => {
    if (endpoint.endsWith("lsNotebooks")) return { notebooks: [{ id: row.box }] };
    assert.equal(endpoint, "/api/query/sql");
    if (body.stmt.includes("COUNT")) return [];
    assert.match(body.stmt, /path, hpath, content, updated, ial/);
    return [row];
  };
  const main = {}, summary = {}, pane = { scrollTop: 42 };
  const input = { value: "示例", selectionStart: 1 };
  const results = { parentElement: { classList: { add() {} } } };
  const root = {
    querySelector: key => ({ ".cdh-pane": pane, ".cdh-home-main": main, ".cdh-greet p": summary,
      "[data-cdh-search]": input, ".cdh-search-results": results })[key],
    set innerHTML(_) { assert.fail("refresh cannot detach the focused input"); }
  };
  const view = Object.assign(Object.create(HomeView.prototype), { plugin, root, searchVersion: 0 });
  await view.reload();
  await view.doSearch(input.value);
  await view.reload();
  assert.match(results.innerHTML, /cdh-list-icon-mindmap/);
  assert.match(main.innerHTML, /cdh-list-icon-mindmap/);
  assert.equal(input.selectionStart, 1);
  assert.equal(pane.scrollTop, 42);
  let prompts = 0;
  interceptModal(t, ({ body }) => { prompts++; assert.match(body, /共用同一个脑图附件/); return false; });
  await plugin.duplicateDoc(view.searchRows[0]);
  await plugin.duplicateDoc(view.state.recent[0]);
  assert.equal(prompts, 2);
});

test("search paginates on demand and ignores old results after changing the query", async () => {
  const plugin = directoryRefreshFixture();
  const input = { value: "示例" };
  const results = { parentElement: { classList: { add() {} } } };
  const root = { querySelector: key => key === ".cdh-search-results" ? results : input };
  const view = Object.assign(Object.create(HomeView.prototype), {
    plugin, root, searchVersion: 0, state: { boxName: {} }
  });
  const rows = Array.from({ length: 24 }, (_, i) => ({ ...documentInBookB, id: String(i), content: "示例" + i }));
  const offsets = [];
  plugin.api = async (endpoint, { stmt }) => {
    assert.match(stmt, /ORDER BY \(content LIKE .* DESC, updated DESC, id LIMIT 13 OFFSET/);
    const offset = Number(stmt.match(/OFFSET (\d+)$/)[1]);
    offsets.push(offset);
    return rows.slice(offset, offset + 13);
  };
  await view.doSearch(input.value);
  assert.equal(view.searchRows.length, 12);
  assert.match(results.innerHTML, /显示更多/);
  results.scrollTop = 75;
  await view.onAction("moreSearch", null, {});
  assert.deepEqual(offsets, [0, 12]);
  assert.equal(view.searchRows.length, 24);
  assert.doesNotMatch(results.innerHTML, /显示更多/);
  assert.equal(results.scrollTop, 75);
  const outdated = view.doSearch(input.value);
  input.value = "下一个词";
  await outdated;
  assert.equal(view.searchRows.length, 24);
});

test("directory indicates truncation only if the kernel has returned an extra row", async () => {
  const plugin = directoryRefreshFixture();
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: "row" + i, box: "book-a" }));
  plugin.api = async (endpoint, { stmt }) => {
    assert.match(stmt, /ORDER BY hpath, id LIMIT 3001/);
    return rows;
  };
  plugin.views = [];
  const view = Object.assign(Object.create(NavView.prototype), { plugin, buildTree() {}, renderTree: () => "" });
  await plugin.refreshAllViews();
  assert.doesNotMatch(view.sideTreeHTML(), /只读取前/);
  rows.push({ id: "extra", box: "book-a" });
  await plugin.refreshAllViews();
  assert.equal(plugin.nav.boxDocs.length, 3000);
  assert.match(view.sideTreeHTML(), /只读取前 3000 项/);
});

test("a delayed local refresh stops when the directory has caught up", async t => {
  const plugin = directoryRefreshFixture();
  const timers = [];
  context.setTimeout = (callback, delay) => timers.push({ callback, delay });
  context.clearTimeout = () => {};
  t.after(() => { delete context.setTimeout; delete context.clearTimeout; });
  plugin.views = [];
  const doc = { id: "doc", box: "book-a", path: "/doc.sy", hpath: "/新建" };
  plugin.addDocLocal(doc);
  let reads = 0;
  plugin.api = async () => ++reads > 1 ? [doc] : [];
  await plugin.afterDocChange();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 1600);
  await timers.shift().callback();
  assert.equal(reads, 2);
  assert.equal(plugin.pendingDocs.size, 0);
  assert.equal(timers.length, 0);
});

test("unloading cancels pending startup, including retries and late config responses", async t => {
  const timers = new Map();
  const saved = { setTimeout: context.setTimeout, clearTimeout: context.clearTimeout, document: context.document };
  t.after(() => Object.assign(context, saved));
  context.setTimeout = fn => { timers.set(fn, fn); return fn; };
  context.clearTimeout = fn => timers.delete(fn);
  context.document = { querySelector: () => null };
  const plugin = Object.assign(directoryRefreshFixture(), {
    lifecycle: new AbortController(), views: new Set(), loadConfig: async () => ({})
  });
  let opens = 0;
  await plugin.ensureStartupHome(() => opens++);
  const [first] = timers.keys();
  timers.delete(first);
  first();
  const [retry] = timers.keys();
  assert.equal(typeof retry, "function");
  plugin.onunload();
  assert.equal(timers.size, 0);
  plugin.lifecycle = new AbortController();
  retry(); // already queued by the old session
  assert.equal(opens, 0);
  let resolve;
  const config = new Promise(r => { resolve = r; });
  plugin.loadConfig = () => config;
  const startup = plugin.ensureStartupHome(() => opens++);
  plugin.ensureNavTab();
  plugin.onunload();
  plugin.lifecycle = new AbortController();
  resolve({});
  await startup;
  assert.equal(timers.size, 0);
});
