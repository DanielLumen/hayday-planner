// 卡通农场 UI 自动化测试
// 运行方式: node tests/ui_tests.js
const { chromium } = require("playwright");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { createServer } = require("../server");

const FILE_URL = pathToFileURL(path.join(__dirname, "..", "index.html")).href;
const SNAPSHOT_PATH = path.join(__dirname, "ui_snapshot.png");
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const EMBEDDED_IMAGE_DATA_URLS = {
  gold_voucher: `data:image/webp;base64,${fs.readFileSync(path.join(__dirname, "..", "icons", "gold_voucher.webp")).toString("base64")}`,
  peanuts: `data:image/webp;base64,${fs.readFileSync(path.join(__dirname, "..", "icons", "peanuts.webp")).toString("base64")}`,
};
const results = { passed: 0, failed: 0, tests: [] };

function check(name, ok, detail = "") {
  if (ok) {
    results.passed++;
    console.log(`  ✓ ${name}`);
  } else {
    results.failed++;
    console.log(`  ✗ ${name} — ${detail}`);
  }
  results.tests.push({ name, ok, detail });
}

async function testSyncRetry(browser) {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "hayday-ui-sync-test-"));
  const server = createServer({ dataFile: path.join(tempDirectory, "data.json") });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const syncPage = await browser.newPage();
  let attempts = 0;
  let markFirstAttemptStarted;
  let releaseFirstAttempt;
  const firstAttemptStarted = new Promise((resolve) => { markFirstAttemptStarted = resolve; });
  const firstAttemptRelease = new Promise((resolve) => { releaseFirstAttempt = resolve; });
  try {
    await syncPage.route("**/api/save", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const payload = route.request().postDataJSON();
      if (!Object.prototype.hasOwnProperty.call(payload, "hd_review_sync")) {
        await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
        return;
      }
      attempts++;
      if (attempts === 1) {
        markFirstAttemptStarted();
        await firstAttemptRelease;
        await route.abort("failed");
      }
      else await route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
    });
    const port = server.address().port;
    await syncPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    await syncPage.evaluate(() => persistText("hd_review_sync", "saved"));
    await firstAttemptStarted;
    const inFlightState = await syncPage.evaluate(() => ({
      pending: _serverPending.hd_review_sync,
      persisted: JSON.parse(localStorage.getItem(SERVER_PENDING_STORAGE) || '{}').hd_review_sync,
      saving: _serverSaving,
    }));
    check("同步请求进行中仍持久保留待发送数据", inFlightState.pending === "saved" && inFlightState.persisted === "saved" && inFlightState.saving, JSON.stringify(inFlightState));
    releaseFirstAttempt();
    await syncPage.waitForTimeout(1700);
    const state = await syncPage.evaluate(() => ({
      local: localStorage.getItem("hd_review_sync"),
      pending: Object.keys(_serverPending),
      persistedQueue: localStorage.getItem(SERVER_PENDING_STORAGE),
    }));
    check("同步失败后自动重试", attempts >= 2, `请求次数: ${attempts}`);
    check("同步成功后清空持久队列", state.local === "saved" && state.pending.length === 0 && state.persistedQueue === null, JSON.stringify(state));

    const pendingWriteFailure = await syncPage.evaluate(() => {
      const key = 'hd_atomic_pending_review';
      localStorage.setItem(key, 'original');
      const before = { value: localStorage.getItem(key), pending: JSON.stringify(_serverPending), stored: localStorage.getItem(SERVER_PENDING_STORAGE) };
      const original = Storage.prototype.setItem;
      let injected = false, message = '';
      Storage.prototype.setItem = function (writtenKey, value) {
        if (!injected && writtenKey === SERVER_PENDING_STORAGE) {
          injected = true;
          throw new Error('模拟同步队列存储失败');
        }
        return original.call(this, writtenKey, value);
      };
      try { persistText(key, 'not-committed'); } catch (error) { message = error.message; }
      finally { Storage.prototype.setItem = original; }
      return { injected, message, valueUnchanged: localStorage.getItem(key) === before.value,
        pendingUnchanged: JSON.stringify(_serverPending) === before.pending,
        storedUnchanged: localStorage.getItem(SERVER_PENDING_STORAGE) === before.stored };
    });
    check('同步队列持久化失败时业务数据与待发送队列一起回滚', pendingWriteFailure.injected && pendingWriteFailure.valueUnchanged && pendingWriteFailure.pendingUnchanged && pendingWriteFailure.storedUnchanged, JSON.stringify(pendingWriteFailure));

    const attemptsBeforeConflict = attempts;
    await syncPage.evaluate(() => {
      localStorage.setItem('hd_inv', '{"wheat":{"n":0}}');
      localStorage.setItem(SERVER_PENDING_STORAGE, JSON.stringify({ hd_inv: '{"wheat":{"n":0}}' }));
      localStorage.setItem(SERVER_REVISION_STORAGE, 'stale-browser-revision');
    });
    await syncPage.reload({ waitUntil: "networkidle" });
    await syncPage.waitForTimeout(500);
    const conflictState = await syncPage.evaluate(() => ({
      conflict: _serverConflict,
      localInventory: localStorage.getItem('hd_inv'),
      pending: JSON.parse(localStorage.getItem(SERVER_PENDING_STORAGE) || '{}'),
      status: document.querySelector('#saveStatus')?.textContent || '',
    }));
    check("旧浏览器待同步数据不会覆盖较新的服务器版本", conflictState.conflict && conflictState.localInventory.includes('"n":0') && conflictState.pending.hd_inv === conflictState.localInventory && attempts === attemptsBeforeConflict && conflictState.status.includes('同步冲突'), JSON.stringify({ conflictState, attempts, attemptsBeforeConflict }));
    const migrationSyncState = await syncPage.evaluate(() => {
      _serverPending = {};
      persistServerPending();
      localStorage.removeItem('hd_filter_order_version');
      migrateFilterOrderV2();
      return {
        marker: localStorage.getItem('hd_filter_order_version'),
        pending: Object.keys(_serverPending).sort(),
      };
    });
    check("筛选顺序迁移进入服务器同步队列", migrationSyncState.marker === '2' && migrationSyncState.pending.includes('hd_filter_order') && migrationSyncState.pending.includes('hd_order') && migrationSyncState.pending.includes('hd_filter_order_version'), JSON.stringify(migrationSyncState));

    const transientPage = await browser.newPage();
    try {
      await transientPage.addInitScript(() => {
        localStorage.setItem('hd_inv', '{"wheat":{"n":7}}');
        localStorage.setItem('_hd_server_pending', JSON.stringify({ hd_inv: '{"wheat":{"n":7}}' }));
        localStorage.setItem('_hd_server_revision', 'last-known-revision');
      });
      await transientPage.route("**/api/save", (route) => route.abort("failed"));
      await transientPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
      await transientPage.waitForTimeout(400);
      const transientState = await transientPage.evaluate(() => ({
        syncEnabled: _serverSyncEnabled,
        pending: _serverPending.hd_inv,
        persisted: JSON.parse(localStorage.getItem(SERVER_PENDING_STORAGE) || '{}').hd_inv,
        local: localStorage.getItem('hd_inv'),
      }));
      check("启动时同步接口暂时失败不会丢弃本地待同步数据", transientState.syncEnabled && transientState.pending === transientState.local && transientState.persisted === transientState.local, JSON.stringify(transientState));
    } finally {
      await transientPage.close();
    }
  } finally {
    await syncPage.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

async function testPublicShowcaseDefaults(browser) {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "hayday-ui-showcase-test-"));
  const server = createServer({ dataFile: path.join(tempDirectory, "data.json") });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const showcasePage = await browser.newPage();
  try {
    await showcasePage.route("**/api/save", (route) =>
      route.fulfill({ status: 404, contentType: "text/plain", body: "not found" }),
    );
    await showcasePage.route("**/public-data.json", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          hd_catalog_id_version: "2",
          hd_edits: '{"mod":{},"add":[],"del":[]}',
        }),
      }),
    );
    const port = server.address().port;
    await showcasePage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    const showcaseState = await showcasePage.evaluate(() => {
      const siloIds = D.items.filter((item) => item.st.indexOf("silo") === 0).map((item) => item.id);
      const barnIds = D.items.filter((item) => item.st.indexOf("silo") !== 0).map((item) => item.id);
      const siloValues = siloIds.map(gs);
      const barnValues = barnIds.map(gs);
      return {
        siloCap: S._sc,
        barnCap: S._bc,
        siloTotal: siloValues.reduce((sum, value) => sum + value, 0),
        barnTotal: barnValues.reduce((sum, value) => sum + value, 0),
        siloSpread: Math.max(...siloValues) - Math.min(...siloValues),
        barnSpread: Math.max(...barnValues) - Math.min(...barnValues),
        persisted: localStorage.getItem("hd_inv") !== null,
      };
    });
    check(
      "静态网页新访客获得两仓各 8000 的均匀展示库存",
      showcaseState.siloCap === 8000 &&
        showcaseState.barnCap === 8000 &&
        showcaseState.siloTotal === 8000 &&
        showcaseState.barnTotal === 8000 &&
        showcaseState.siloSpread <= 1 &&
        showcaseState.barnSpread <= 1 &&
        showcaseState.persisted,
      JSON.stringify(showcaseState),
    );
    const staticSaveState = await showcasePage.evaluate(() => {
      localStorage.setItem(SERVER_PENDING_STORAGE, JSON.stringify({ hd_stale_mirror: "old" }));
      restoreServerPending();
      persistText("hd_static_save_review", "saved");
      return {
        syncEnabled: _serverSyncEnabled,
        saved: localStorage.getItem("hd_static_save_review"),
        pending: Object.keys(_serverPending),
        persistedQueue: localStorage.getItem(SERVER_PENDING_STORAGE),
        status: document.querySelector("#saveStatus")?.textContent || "",
      };
    });
    check(
      "静态网页只保存到本机且不会形成后台重试队列",
      staticSaveState.syncEnabled === false &&
        staticSaveState.saved === "saved" &&
        staticSaveState.pending.length === 0 &&
        staticSaveState.persistedQueue === null &&
        staticSaveState.status.includes("已保存到本机"),
      JSON.stringify(staticSaveState),
    );

    await showcasePage.evaluate(() => {
      localStorage.setItem("hd_inv", JSON.stringify({
        wheat: { n: 7, tg: 30 },
        _sc: 321,
        _bc: 654,
        _gtSilo: 10,
        _gtBarn: 5,
      }));
    });
    await showcasePage.reload({ waitUntil: "networkidle" });
    const existingState = await showcasePage.evaluate(() => ({
      wheat: gs("wheat"),
      siloCap: S._sc,
      barnCap: S._bc,
    }));
    check(
      "静态网页已有库存不会被展示默认值覆盖",
      existingState.wheat === 7 && existingState.siloCap === 321 && existingState.barnCap === 654,
      JSON.stringify(existingState),
    );
  } finally {
    await showcasePage.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

// Every audit regression runs in its own temporary browser context. These tests
// never use the user's browser profile or the repository's private data.json.
async function withAuditPage(browser, callback) {
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem('hd_last_backup', String(Date.now())));
  const page = await context.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  try {
    await page.goto(FILE_URL, { waitUntil: 'networkidle' });
    await callback(page);
  } finally {
    await context.close();
  }
}

async function testAuditRegressions(browser) {
  await withAuditPage(browser, async (page) => {
    const targets = await page.evaluate(() => {
      S.bread.tg = 77;
      S.wheat.tg = 0;
      S.milk.tg = 0;
      const expected = D.items.map((item) => [item.id, gt(item.id)]);
      fillTargets();
      const filled = D.items.every((item) => gs(item.id) === gt(item.id));
      const afterFill = D.items.map((item) => [item.id, gt(item.id)]);
      resetAll();
      return { filled, empty: D.items.every((item) => gs(item.id) === 0), expected, afterFill,
        afterReset: D.items.map((item) => [item.id, gt(item.id)]) };
    });
    check('填满和清零只修改库存，完整保留用户目标和零目标', targets.filled && targets.empty &&
      JSON.stringify(targets.expected) === JSON.stringify(targets.afterFill) &&
      JSON.stringify(targets.expected) === JSON.stringify(targets.afterReset), JSON.stringify(targets));

    const capacity = await page.evaluate(() => {
      const targets = D.items.map((item) => gt(item.id));
      sc('b', 8000); sc('s', 8000);
      const barnCount = D.items.filter((item) => item.st === 'barn').length;
      const siloCount = D.items.filter((item) => item.st.indexOf('silo') === 0).length;
      const large = { barn: Number(document.getElementById('gtBarn').max), silo: Number(document.getElementById('gtSilo').max) };
      sc('b', 100); sc('s', 100);
      return { large, barnCount, siloCount,
        small: { barn: Number(document.getElementById('gtBarn').max), silo: Number(document.getElementById('gtSilo').max) },
        targetsUnchanged: JSON.stringify(targets) === JSON.stringify(D.items.map((item) => gt(item.id))) };
    });
    check('容量变更立即更新两仓目标上限而不改写单项目标', capacity.targetsUnchanged &&
      capacity.large.barn === Math.max(1, Math.floor(8000 / capacity.barnCount)) &&
      capacity.large.silo === Math.max(1, Math.floor(8000 / capacity.siloCount)) &&
      capacity.small.barn === Math.max(1, Math.floor(100 / capacity.barnCount)) &&
      capacity.small.silo === Math.max(1, Math.floor(100 / capacity.siloCount)), JSON.stringify(capacity));

    const zeroTargets = await page.evaluate(async () => {
      D.items.forEach((item) => { S[item.id] = { n: 0, tg: 0 }; });
      S.bread.tg = 2;
      sv();
      const needs = computeRecursiveNeeds();
      S.bread.tg = 0;
      const historyId = recordEditHistory('零目标测试', 'bread');
      const backup = await buildBackupData();
      S.bread.tg = 9; S.wheat.tg = 9;
      importBackupData(backup);
      const imported = { bread: gt('bread'), wheat: gt('wheat') };
      S.bread.tg = 4;
      const restored = restoreEditHistory(historyId);
      return { needs: { bread: needs.bread || 0, wheat: needs.wheat || 0, milk: needs.milk || 0 },
        exported: { bread: backup.items.bread.tg, wheat: backup.items.wheat.tg }, imported, restored,
        recovered: { bread: gt('bread'), wheat: gt('wheat') } };
    });
    check('零安全库存仍保留下游原料需求', zeroTargets.needs.bread === 2 && zeroTargets.needs.wheat === 6 && zeroTargets.needs.milk === 0, JSON.stringify(zeroTargets));
    check('零目标在导出、导入和恢复记录中无损往返', zeroTargets.restored &&
      Object.values(zeroTargets.exported).every((value) => value === 0) &&
      Object.values(zeroTargets.imported).every((value) => value === 0) &&
      Object.values(zeroTargets.recovered).every((value) => value === 0), JSON.stringify(zeroTargets));
    await page.reload({ waitUntil: 'networkidle' });
    check('重新启动不会把零目标强制改回默认库存', await page.evaluate(() => gt('bread') === 0 && gt('wheat') === 0));
  });

  await withAuditPage(browser, async (page) => {
    const patches = await page.evaluate(() => {
      saveEdits({ mod: { bread: { t: 777, ing: [{ i: 'wheat', q: 9 }] } }, add: [], del: [] });
      applyEdits();
      openEditModal('bread');
      document.getElementById('emName').value = '只修改名称的面包';
      saveItem();
      const oldExplicit = JSON.parse(JSON.stringify(loadEdits().mod.bread));
      const oldEffective = { t: im.bread.t, ing: im.bread.ing };
      openEditModal('corn_bread');
      document.getElementById('emName').value = '仅名称修改的玉米面包';
      saveItem();
      const newPatch = JSON.parse(JSON.stringify(loadEdits().mod.corn_bread));
      return { oldExplicit, oldEffective, newPatch };
    });
    check('仅编辑名称保留旧显式配方和非整分钟生产时间', patches.oldExplicit.t === 777 &&
      patches.oldExplicit.ing[0].q === 9 && patches.oldEffective.t === 777 && patches.oldEffective.ing[0].q === 9, JSON.stringify(patches));
    check('新名称修改不冻结未修改的配方、时间、设备和目标', patches.newPatch.nameCN === '仅名称修改的玉米面包' &&
      !['t', 'ing', 'bld', 'tg'].some((key) => Object.prototype.hasOwnProperty.call(patches.newPatch, key)), JSON.stringify(patches));
  });

  await withAuditPage(browser, async (page) => {
    const invalidEdits = await page.evaluate(() => {
      const cases = [
        { id: 'emTimeH', value: '-1' },
        { id: 'emTimeH', value: '1.5' },
        { id: 'emTimeM', value: '-2' },
        { id: 'emTimeM', value: '60' },
        { id: 'emTg', value: '-1' },
        { id: 'emTg', value: '1.5' },
        { ingredient: { i: 'wheat', q: -1 } },
        { ingredient: { i: 'wheat', q: 1.5 } },
        { ingredient: { i: 'does_not_exist', q: 1 } },
      ];
      return cases.map((test) => {
        openEditModal('bread');
        const before = { edits: localStorage.getItem('hd_edits'), inventory: localStorage.getItem('hd_inv'), item: JSON.stringify(im.bread) };
        if (test.id) document.getElementById(test.id).value = test.value;
        else _ingRows = [test.ingredient];
        let thrown = '';
        try { saveItem(); } catch (error) { thrown = error.message; }
        const result = { test, thrown, error: document.getElementById('emError').textContent,
          unchanged: before.edits === localStorage.getItem('hd_edits') && before.inventory === localStorage.getItem('hd_inv') && before.item === JSON.stringify(im.bread),
          staysOpen: !document.getElementById('editModal').classList.contains('hidden') };
        closeEditModal();
        return result;
      });
    });
    check('编辑拒绝负数、小数、越界时间和无效原料且不写用户数据', invalidEdits.every((entry) => entry.unchanged && entry.staysOpen && Boolean(entry.error) && !entry.thrown), JSON.stringify(invalidEdits));
  });

  await withAuditPage(browser, async (page) => {
    const derived = await page.evaluate(() => {
      D.items.forEach((item) => { S[item.id] = { n: 0, tg: 0 }; });
      S.bread.tg = 5; S.wheat.n = 100;
      sv(); renderAll();
      switchSidebarTab('priority', document.querySelector('.tab[data-tab="priority"]'));
      const neededBefore = document.getElementById('buyItems').textContent;
      ss('bread', 5);
      const afterStock = document.getElementById('buyItems').textContent;
      st('bread', 8);
      const afterTarget = document.getElementById('buyItems').textContent;
      const hardestBeforeEdit = document.getElementById('hardestItems').innerHTML;
      openEditModal('bread');
      document.getElementById('emName').value = '实时建议测试面包';
      document.getElementById('emTimeH').value = '99';
      document.getElementById('emTimeM').value = '0';
      saveItem();
      const hardestAfterEdit = document.getElementById('hardestItems').innerHTML;
      renderHardest();
      return { neededBefore, afterStock, afterTarget,
        buyAfterEdit: document.getElementById('buyItems').textContent,
        hardestBeforeEdit, hardestAfterEdit,
        freshlyCalculatedHardest: document.getElementById('hardestItems').innerHTML };
    });
    check('优先级模式下库存和目标变更同步刷新购买建议', derived.neededBefore.includes('缺5个') &&
      derived.afterStock.includes('无需购买') && derived.afterTarget.includes('缺3个'), JSON.stringify(derived));
    check('名称和生产时间编辑同步刷新建议与难度榜', derived.buyAfterEdit.includes('实时建议测试面包') &&
      derived.hardestAfterEdit !== derived.hardestBeforeEdit &&
      derived.hardestAfterEdit === derived.freshlyCalculatedHardest, JSON.stringify(derived));
    const emptyPlan = await page.evaluate(() => {
      switchSidebarTab('plan', document.querySelector('.tab[data-tab="plan"]'));
      const before = document.getElementById('buyItems').textContent;
      D.items.forEach((item) => { S[item.id].n = 1000000; });
      calcProductionPlan();
      return { before, needsEmpty: Object.values(computeRecursiveNeeds()).every((quantity) => quantity === 0),
        plan: document.getElementById('planResults').textContent,
        buy: document.getElementById('buyItems').textContent,
        cards: document.querySelectorAll('#buyItems .buy-card').length };
    });
    check('生产计划变为空结果时同步清除旧购买建议', emptyPlan.before.includes('缺3个') && emptyPlan.needsEmpty &&
      emptyPlan.plan.includes('库存充足') && emptyPlan.buy.includes('无需购买') && emptyPlan.cards === 0, JSON.stringify(emptyPlan));
  });

  await withAuditPage(browser, async (page) => {
    const production = await page.evaluate(() => {
      D.items.forEach((item) => { S[item.id] = { n: 0, tg: 0 }; });
      S.corn.n = 1; S.soyabean.n = 2; S.cow_feed.tg = 3;
      sv(); renderAll(); calcProductionPlan();
      const plan = Array.from(document.querySelectorAll('.plan-building')).find((group) => group.textContent.includes('饲料厂'));
      const time = plan?.querySelector('.plan-bld-time')?.textContent || '';
      const workloadLabel = plan?.querySelector('.plan-bld-meta')?.textContent || '';
      const expectedOneBatchTime = fmt(im.cow_feed.t);
      completeProduction('cow_feed', 3);
      const completed = { corn: gs('corn'), soyabean: gs('soyabean'), feed: gs('cow_feed') };
      const undo = document.querySelector('#toast .toast-action');
      if (undo) undo.click();
      return { time, workloadLabel, expectedOneBatchTime, completed, undoAvailable: Boolean(undo), recovered: { corn: gs('corn'), soyabean: gs('soyabean'), feed: gs('cow_feed'), target: gt('cow_feed') } };
    });
    check('生产计划一批工作量不会按个人设备数缩短', production.workloadLabel.includes('工作量') && production.time === production.expectedOneBatchTime, JSON.stringify(production));
    check('饲料入库按批扣原料且可撤销恢复数量和目标', production.undoAvailable &&
      production.completed.corn === 0 && production.completed.soyabean === 0 && production.completed.feed === 3 &&
      production.recovered.corn === 1 && production.recovered.soyabean === 2 && production.recovered.feed === 0 && production.recovered.target === 3, JSON.stringify(production));
  });

  await withAuditPage(browser, async (page) => {
    const explicitSources = await page.evaluate(() => {
      saveEdits({ mod: { milk: { ing: [{ i: 'cow_feed', q: 2 }] }, fish_fillet: { ing: [{ i: 'green_lure', q: 2 }] } }, add: [], del: [] });
      applyEdits();
      const network = buildRelationsModel();
      const milk = HayDayPlannerCore.simulateProductionDemand(network, 'milk', 1, {}, { batchOutputs: RELATION_BATCH_OUTPUTS });
      const fish = HayDayPlannerCore.simulateProductionDemand(network, 'fish_fillet', 1, {}, { batchOutputs: RELATION_BATCH_OUTPUTS });
      return { milkEdges: network.ingredientsById.milk.map((edge) => ({ to: edge.to, q: edge.q })),
        fishEdges: network.ingredientsById.fish_fillet.map((edge) => ({ to: edge.to, q: edge.q })),
        feedRequested: milk.totalsById.cow_feed?.requested,
        lureRequested: fish.totalsById.green_lure?.requested };
    });
    check('用户明确来源配方优先，不与内置饲料或捕鱼来源重复叠加', explicitSources.milkEdges.length === 1 &&
      explicitSources.milkEdges[0].to === 'cow_feed' && explicitSources.milkEdges[0].q === 2 &&
      explicitSources.fishEdges.length === 1 && explicitSources.fishEdges[0].to === 'green_lure' && explicitSources.fishEdges[0].q === 2 &&
      explicitSources.feedRequested === 2 && explicitSources.lureRequested === 2, JSON.stringify(explicitSources));
  });

  await withAuditPage(browser, async (page) => {
    const failures = await page.evaluate(() => {
      const state = () => ({ edits: localStorage.getItem('hd_edits'), inv: localStorage.getItem('hd_inv'), checked: localStorage.getItem('hd_checked'), S: JSON.stringify(S), bread: JSON.stringify(im.bread), pending: JSON.stringify(_serverPending) });
      const failNextWrite = (key, action) => {
        const original = Storage.prototype.setItem;
        let injected = false, thrown = '';
        Storage.prototype.setItem = function (writtenKey, value) {
          if (!injected && writtenKey === key) { injected = true; throw new Error('模拟存储提交失败'); }
          return original.call(this, writtenKey, value);
        };
        try { action(); } catch (error) { thrown = error.message; }
        finally { Storage.prototype.setItem = original; }
        return { injected, thrown };
      };
      openEditModal('bread');
      document.getElementById('emName').value = '不能半提交的面包';
      document.getElementById('emTg').value = String(gt('bread') + 1);
      const saveBefore = state();
      const saving = failNextWrite('hd_inv', () => saveItem());
      const saveUnchanged = JSON.stringify(state()) === JSON.stringify(saveBefore);
      closeEditModal();
      const edits = loadEdits();
      edits.add = (edits.add || []).concat([{ id: 'custom_atomic_delete', nameCN: '删除原子性测试', bld: 'bakery', ing: [], t: 60, tg: 0, st: 'barn', emoji: '📦' }]);
      saveEdits(edits); applyEdits();
      saveChecked({ custom_atomic_delete: true });
      S.custom_atomic_delete = { n: 4, tg: 0 }; sv();
      openEditModal('custom_atomic_delete');
      const deleteBefore = state();
      const deleting = failNextWrite('hd_checked', () => deleteItem());
      const deleteUnchanged = JSON.stringify(state()) === JSON.stringify(deleteBefore) && Boolean(im.custom_atomic_delete);
      closeEditModal();
      const history = recordEditHistory('恢复原子性测试', 'bread');
      const changed = loadEdits(); changed.mod = changed.mod || {}; changed.mod.bread = { nameCN: '恢复前保留名称' };
      saveEdits(changed); applyEdits();
      const restoreBefore = state();
      const restoring = failNextWrite('hd_inv', () => restoreEditHistory(history));
      const restoreUnchanged = JSON.stringify(state()) === JSON.stringify(restoreBefore);
      return { saving, saveUnchanged, deleting, deleteUnchanged, restoring, restoreUnchanged };
    });
    check('编辑提交中途失败时物品和库存整体回滚', failures.saving.injected && failures.saveUnchanged, JSON.stringify(failures));
    check('删除和恢复中途失败时用户数据整体回滚', failures.deleting.injected && failures.deleteUnchanged && failures.restoring.injected && failures.restoreUnchanged, JSON.stringify(failures));
  });

  await withAuditPage(browser, async (page) => {
    const undoSafety = await page.evaluate(() => {
      S.bread = { n: 0, tg: 10 }; sv();
      ss('bread', 7);
      const undoStock = _toastAction;
      const failUndoWrite = (action) => {
        const before = { memory: JSON.stringify(S), stored: localStorage.getItem('hd_inv') };
        const original = Storage.prototype.setItem;
        let injected = false, thrown = '';
        Storage.prototype.setItem = function (key, value) {
          if (!injected && key === 'hd_inv') { injected = true; throw new Error('模拟撤销库存写入失败'); }
          return original.call(this, key, value);
        };
        try { action(); } catch (error) { thrown = error.message; }
        finally { Storage.prototype.setItem = original; }
        return { injected, thrown, memoryUnchanged: JSON.stringify(S) === before.memory,
          storedUnchanged: localStorage.getItem('hd_inv') === before.stored,
          message: document.getElementById('toast').textContent };
      };
      const stockFailure = failUndoWrite(undoStock);
      st('bread', 4);
      const undoTarget = _toastAction;
      const targetFailure = failUndoWrite(undoTarget);
      const beforeLock = { memory: JSON.stringify(S), stored: localStorage.getItem('hd_inv') };
      _dataRecoverySnapshot = captureImportSnapshot();
      let stockLockMessage = '', targetLockMessage = '';
      try {
        undoStock();
        stockLockMessage = document.getElementById('toast').textContent;
        undoTarget();
        targetLockMessage = document.getElementById('toast').textContent;
      } finally { _dataRecoverySnapshot = null; }
      const lockUnchanged = JSON.stringify(S) === beforeLock.memory && localStorage.getItem('hd_inv') === beforeLock.stored;
      ss('bread', 8);
      const afterNewStock = { memory: JSON.stringify(S), stored: localStorage.getItem('hd_inv') };
      undoStock();
      const newStockPreserved = JSON.stringify(S) === afterNewStock.memory && localStorage.getItem('hd_inv') === afterNewStock.stored;
      const staleStockMessage = document.getElementById('toast').textContent;
      st('bread', 6);
      const afterNewTarget = { memory: JSON.stringify(S), stored: localStorage.getItem('hd_inv') };
      undoTarget();
      return { stockFailure, targetFailure, lockUnchanged, stockLockMessage, targetLockMessage,
        newStockPreserved, newTargetPreserved: JSON.stringify(S) === afterNewTarget.memory && localStorage.getItem('hd_inv') === afterNewTarget.stored,
        staleStockMessage, staleTargetMessage: document.getElementById('toast').textContent,
        stock: gs('bread'), target: gt('bread') };
    });
    check('库存和目标撤销写入失败时保持当前内存及持久数据', [undoSafety.stockFailure, undoSafety.targetFailure].every((failure) =>
      failure.injected && !failure.thrown && failure.memoryUnchanged && failure.storedUnchanged && failure.message.includes('撤销失败')), JSON.stringify(undoSafety));
    check('存储恢复锁存在时撤销不会先修改内存', undoSafety.lockUnchanged && undoSafety.stockLockMessage.includes('撤销失败') &&
      undoSafety.targetLockMessage.includes('撤销失败'), JSON.stringify(undoSafety));
    check('旧撤销回调不会覆盖后来继续修改的库存和目标', undoSafety.newStockPreserved && undoSafety.newTargetPreserved &&
      undoSafety.stock === 8 && undoSafety.target === 6 && undoSafety.staleStockMessage.includes('未覆盖新数据') &&
      undoSafety.staleTargetMessage.includes('未覆盖新数据'), JSON.stringify(undoSafety));
  });

  await withAuditPage(browser, async (page) => {
    const persistentFailure = await page.evaluate(async () => {
      saveEdits({ mod: { bread: { nameCN: '持续写入失败前的面包', t: 777, ing: [{ i: 'wheat', q: 9 }] } }, add: [], del: [] });
      saveChecked({ bread: true });
      persistJson('hd_order', ['bakery', 'sugar_mill']);
      persistJson('hd_filter_order', [{ st: '', bld: 'bakery' }]);
      applyEdits();
      S.bread = { n: 12, tg: 7 }; sv();
      const beforeBackup = await buildBackupData();
      const originalMemory = JSON.stringify(S), originalItem = JSON.stringify(im.bread);
      const protectedKeys = ['hd_inv', 'hd_checked', 'hd_order', 'hd_filter_order'];
      const originalValues = Object.fromEntries(protectedKeys.map((key) => [key, localStorage.getItem(key)]));
      openEditModal('bread');
      document.getElementById('emName').value = '不允许持久化的面包';
      document.getElementById('emTg').value = '99';
      const originalSet = Storage.prototype.setItem, originalRemove = Storage.prototype.removeItem;
      const originalRestore = restoreImportSnapshot;
      let editsCommitted = false, editWrites = 0, inventoryWrites = 0, inventoryWritesDuringRestore = 0, restoring = false, callbackRan = false, commitBlocked = '', persistBlocked = '';
      const removedProtectedKeys = [];
      restoreImportSnapshot = function (snapshot) { restoring = true; return originalRestore(snapshot); };
      Storage.prototype.setItem = function (key, value) {
        if (key === 'hd_edits') {
          editWrites++;
          if (editsCommitted) throw new Error('持续拒绝恢复编辑数据');
          originalSet.call(this, key, value);
          editsCommitted = true;
          return;
        }
        if (key === 'hd_inv') {
          inventoryWrites++;
          if (restoring) inventoryWritesDuringRestore++;
          throw new Error('持续拒绝库存写入');
        }
        return originalSet.call(this, key, value);
      };
      Storage.prototype.removeItem = function (key) {
        if (protectedKeys.includes(key)) removedProtectedKeys.push(key);
        return originalRemove.call(this, key);
      };
      let backup, recovery, memoryRestored, itemRestored;
      try {
        saveItem();
        recovery = Boolean(_dataRecoverySnapshot);
        memoryRestored = JSON.stringify(S) === originalMemory;
        itemRestored = JSON.stringify(im.bread) === originalItem;
        backup = await buildBackupData();
        try { commitAppDataMutation(() => { callbackRan = true; }); } catch (error) { commitBlocked = error.message; }
        try { persistText('hd_inv', 'must-not-write'); } catch (error) { persistBlocked = error.message; }
      } finally {
        Storage.prototype.setItem = originalSet;
        Storage.prototype.removeItem = originalRemove;
        restoreImportSnapshot = originalRestore;
      }
      return { editsCommitted, editWrites, inventoryWrites, inventoryWritesDuringRestore, recovery, memoryRestored, itemRestored,
        untouchedKeys: protectedKeys.every((key) => localStorage.getItem(key) === originalValues[key]), removedProtectedKeys,
        editsExported: JSON.stringify(backup?.edits) === JSON.stringify(beforeBackup.edits),
        inventoryExported: JSON.stringify(backup?.items) === JSON.stringify(beforeBackup.items),
        checkedExported: JSON.stringify(backup?.checked) === JSON.stringify(beforeBackup.checked),
        callbackRan, commitBlocked, persistBlocked };
    });
    check('持续写入失败时不删除未变化的数据并恢复原内存状态', persistentFailure.editsCommitted && persistentFailure.editWrites >= 2 &&
      persistentFailure.inventoryWrites >= 1 && persistentFailure.inventoryWritesDuringRestore === 0 && persistentFailure.untouchedKeys && persistentFailure.removedProtectedKeys.length === 0 &&
      persistentFailure.memoryRestored && persistentFailure.itemRestored, JSON.stringify(persistentFailure));
    check('回滚受阻时保留保护快照供完整导出并禁止后续写入', persistentFailure.recovery && persistentFailure.editsExported &&
      persistentFailure.inventoryExported && persistentFailure.checkedExported && !persistentFailure.callbackRan &&
      Boolean(persistentFailure.commitBlocked) && Boolean(persistentFailure.persistBlocked), JSON.stringify(persistentFailure));
  });
}

async function run() {
  console.log("=== 卡通农场 UI 测试 ===\n");

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  const consoleErrors = [];

  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });

  try {
    await page.goto(FILE_URL, { waitUntil: "networkidle", timeout: 30000 });
    await page.evaluate(async () => {
      localStorage.clear();
      if (window.HayDayItemImages && HayDayItemImages.supported()) {
        await new Promise((resolve) => {
          const request = indexedDB.deleteDatabase(HayDayItemImages.DB_NAME);
          request.onsuccess = request.onerror = request.onblocked = () => resolve();
        });
      }
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForTimeout(800);

    const title = await page.title();
    check("页面标题", title.includes("卡通农场"));
    const staticRuntimeState = await page.evaluate(() => ({
      pinyinLoaded: typeof pinyinPro !== 'undefined' && _pyFL('小麦') === 'xm',
      handPiesIcon: ICONS.hand_pies,
      hasPersonalParallelMultipliers: typeof PROD_MULTIPLIERS !== 'undefined',
      duckFeatherBuilding: D.items.find((item) => item.id === 'duck_feather')?.bld,
      lobsterTailBuilding: D.items.find((item) => item.id === 'lobster_tail')?.bld,
      fanPolicyUrl: document.querySelector('.legal-note a')?.href,
      fanDisclaimer: document.querySelector('.legal-note')?.textContent || '',
    }));
    check("静态发布资源包含可用的拼音运行时", staticRuntimeState.pinyinLoaded, JSON.stringify(staticRuntimeState));
    check("手抓酥皮派使用自己的专用图片", staticRuntimeState.handPiesIcon === 'icons/hand_pies.png', JSON.stringify(staticRuntimeState));
    check("生产估算不再硬编码个人农场的并行数量", !staticRuntimeState.hasPersonalParallelMultipliers, JSON.stringify(staticRuntimeState));
    check("鸭毛和龙虾尾关联各自的专用设备", staticRuntimeState.duckFeatherBuilding === 'duck_salon' && staticRuntimeState.lobsterTailBuilding === 'lobster_pool', JSON.stringify(staticRuntimeState));
    const specialInventoryCards = await page.evaluate(() => ({
      duck: Boolean(document.querySelector('.item-tile[data-id="duck_feather"]')),
      lobster: Boolean(document.querySelector('.item-tile[data-id="lobster_tail"]')),
      visibleCount: document.querySelectorAll('.item-tile').length,
      itemCount: D.items.length,
    }));
    check("库存清单显示鸭毛、龙虾尾以及全部有效物品", specialInventoryCards.duck && specialInventoryCards.lobster && specialInventoryCards.visibleCount === specialInventoryCards.itemCount, JSON.stringify(specialInventoryCards));
    check("公开页面包含非官方声明和玩家内容条款链接", staticRuntimeState.fanDisclaimer.includes('非官方') && staticRuntimeState.fanDisclaimer.includes('未经 Supercell 认可或背书') && staticRuntimeState.fanPolicyUrl === 'https://supercell.com/en/fan-content-policy/', JSON.stringify(staticRuntimeState));
    const controlSemantics = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button'));
      const nameFor = (button) => (
        button.getAttribute('aria-label') ||
        button.getAttribute('title') ||
        button.textContent ||
        ''
      ).trim();
      return {
        buttonCount: buttons.length,
        invalidButtonTypes: buttons.filter((button) => button.type !== 'button').map((button) => nameFor(button)),
        unnamedButtons: buttons.filter((button) => !nameFor(button)).length,
        inventorySearchLabel: document.querySelector('#searchInput')?.getAttribute('aria-label'),
        warehouseLabels: ['gtSiloNum','gtSilo','gtBarnNum','gtBarn'].map((id) => document.getElementById(id)?.getAttribute('aria-label')),
        onlinePressed: document.querySelector('.plan-mode-btn[data-mode="online"]')?.getAttribute('aria-pressed'),
        offlinePressed: document.querySelector('.plan-mode-btn[data-mode="offline"]')?.getAttribute('aria-pressed'),
      };
    });
    check(
      "所有按钮都有明确类型和可读名称",
      controlSemantics.buttonCount > 200 &&
        controlSemantics.invalidButtonTypes.length === 0 &&
        controlSemantics.unnamedButtons === 0,
      JSON.stringify(controlSemantics),
    );
    check(
      "搜索、仓库目标和安排方式具有可访问状态",
      controlSemantics.inventorySearchLabel === '搜索物品、设备或原料' &&
        controlSemantics.warehouseLabels.every(Boolean) &&
        controlSemantics.onlinePressed === 'true' &&
        controlSemantics.offlinePressed === 'false',
      JSON.stringify(controlSemantics),
    );
    const specialBuildingEditState = await page.evaluate(() => {
      openEditModal('lobster_tail');
      const lobster = {
        value: document.querySelector('#emBld')?.value,
        options: Array.from(document.querySelectorAll('#emBld option')).map((option) => option.value),
      };
      closeEditModal();
      openEditModal('duck_feather');
      const duck = {
        value: document.querySelector('#emBld')?.value,
        options: Array.from(document.querySelectorAll('#emBld option')).map((option) => option.value),
      };
      closeEditModal();
      return { lobster, duck };
    });
    check("编辑物品时可选择龙虾池和小鸭沙龙", specialBuildingEditState.lobster.value === 'lobster_pool' && specialBuildingEditState.duck.value === 'duck_salon' && specialBuildingEditState.lobster.options.includes('duck_salon') && specialBuildingEditState.duck.options.includes('lobster_pool'), JSON.stringify(specialBuildingEditState));
    const effectiveTargetState = await page.evaluate(() => {
      if (!S.wheat) S.wheat = { n: 0, tg: 30 };
      const original = S.wheat.tg;
      S.wheat.tg = 119;
      openEditModal('wheat');
      const modalTarget = document.querySelector('#emTg')?.value;
      closeEditModal();
      S.wheat.tg = original;
      return { modalTarget };
    });
    check("编辑对话框显示用户当前生效的目标库存", effectiveTargetState.modalTarget === '119', JSON.stringify(effectiveTargetState));
    const feedCompletionState = await page.evaluate(() => {
      const snapshot = JSON.stringify(S);
      S.corn = { n: 1, tg: gt('corn') };
      S.soyabean = { n: 2, tg: gt('soyabean') };
      S.cow_feed = { n: 0, tg: gt('cow_feed') };
      completeProduction('cow_feed', 3);
      const result = { corn: gs('corn'), soyabean: gs('soyabean'), feed: gs('cow_feed') };
      S = JSON.parse(snapshot);
      sv();
      renderAll();
      return result;
    });
    check("完成一批奶牛饲料只扣一份配方并入库三袋", feedCompletionState.corn === 0 && feedCompletionState.soyabean === 0 && feedCompletionState.feed === 3, JSON.stringify(feedCompletionState));
    const overviewToggleInitial = await page.evaluate(() => ({
      text: document.querySelector('#infoToggle')?.textContent?.trim(),
      expanded: document.querySelector('#infoToggle')?.getAttribute('aria-expanded'),
      visible: getComputedStyle(document.querySelector('#infoBar')).display !== 'none',
    }));
    check("库存助手顶部概览按钮使用明确的收起文字", overviewToggleInitial.text === '收起' && overviewToggleInitial.expanded === 'true' && overviewToggleInitial.visible, JSON.stringify(overviewToggleInitial));
    await page.click('#infoToggle');
    const overviewToggleCollapsed = await page.evaluate(() => ({
      text: document.querySelector('#infoToggle')?.textContent?.trim(),
      expanded: document.querySelector('#infoToggle')?.getAttribute('aria-expanded'),
      hidden: getComputedStyle(document.querySelector('#infoBar')).display === 'none',
      bodyClass: document.body.classList.contains('info-collapsed'),
    }));
    check("库存助手概览收起后按钮改为展开文字", overviewToggleCollapsed.text === '展开' && overviewToggleCollapsed.expanded === 'false' && overviewToggleCollapsed.hidden && overviewToggleCollapsed.bodyClass, JSON.stringify(overviewToggleCollapsed));
    await page.click('#infoToggle');
    const collapseControlSystem = await page.evaluate(() => {
      // 约束所有现在和未来的展开/收起按钮，而不是维护一份容易遗漏的选择器名单。
      const controls = Array.from(document.querySelectorAll('button[aria-expanded],button.collapse-toggle'));
      const standard = controls.filter((button) => !button.classList.contains('collapse-toggle-compact'));
      const signatures = Array.from(new Set(standard.map((button) => {
        const style = getComputedStyle(button);
        return [style.height, style.borderRadius, style.borderStyle, style.fontSize].join('|');
      })));
      return {
        count: controls.length,
        missingClass: controls.filter((button) => !button.classList.contains('collapse-toggle')).length,
        invalidText: controls.filter((button) => !['展开','收起'].includes(button.textContent.trim())).map((button) => button.textContent.trim()),
        missingState: controls.filter((button) => !['true','false'].includes(button.getAttribute('aria-expanded'))).length,
        signatures,
      };
    });
    check("全局展开收起按钮使用同一组件、汉字和状态规则", collapseControlSystem.count > 35 && collapseControlSystem.missingClass === 0 && collapseControlSystem.invalidText.length === 0 && collapseControlSystem.missingState === 0 && collapseControlSystem.signatures.length === 1, JSON.stringify(collapseControlSystem));
    await page.click('#buyBanner .overview-toggle');
    const overviewSectionExpanded = await page.evaluate(() => ({
      expanded: document.querySelector('#buyBanner')?.classList.contains('expanded'),
      text: document.querySelector('#buyBanner .overview-toggle')?.textContent?.trim(),
      aria: document.querySelector('#buyBanner .overview-toggle')?.getAttribute('aria-expanded'),
    }));
    check("建议模块展开后统一显示收起文字", overviewSectionExpanded.expanded && overviewSectionExpanded.text === '收起' && overviewSectionExpanded.aria === 'true', JSON.stringify(overviewSectionExpanded));
    await page.click('#buyBanner .overview-toggle');
    check("侧栏标签包含可访问状态", await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.tab[role="tab"]'));
      return tabs.length === 3 && tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").length === 1;
    }));
    check("主视图可在库存、关系网与设备动线间切换", await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('.app-view-tab[role="tab"]'));
      return tabs.length === 3 && tabs.filter((tab) => tab.getAttribute("aria-selected") === "true").length === 1;
    }));
    const inventoryUrl = page.url();
    await page.click('.app-view-tab[data-app-view="relations"]');
    const relationOverview = await page.evaluate(() => ({
      sameUrl: location.href,
      inventoryHidden: document.querySelector('#inventoryView').hidden,
      relationsVisible: !document.querySelector('#relationsView').hidden,
      nodeCount: document.querySelectorAll('[data-network-node]').length,
      edgeCount: document.querySelectorAll('.network-edge-wrap').length,
      finalCount: document.querySelectorAll('.network-node.final').length,
      bandCount: document.querySelectorAll('[data-network-band]').length,
      standaloneCount: document.querySelectorAll('#standaloneExternalList .relation-unplaced-item').length,
      breadIsFinal: document.querySelector('[data-network-node="bread"]')?.classList.contains('final'),
      viewportWidth: document.documentElement.clientWidth,
      viewWidth: document.querySelector('#relationsView').getBoundingClientRect().width,
      graphHeight: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().height || 0,
      scale: _relationGraphView.scale,
      layoutNodeCount: _relationsLayout?.nodes.length || 0,
      layoutEdgeCount: _relationsLayout?.edges.length || 0,
      toolbarInsideControls: document.querySelector('#relationToolsControls')?.contains(document.querySelector('#relationCanvasToolbar')),
      toolbarPosition: getComputedStyle(document.querySelector('#relationCanvasToolbar')).position,
      graphBackground: getComputedStyle(document.querySelector('#relationGraphViewport')).backgroundImage,
      noteInsideControls: document.querySelector('#relationToolsControls')?.contains(document.querySelector('.relations-note-inline')),
      instructionCount: document.querySelectorAll('.relations-note').length,
      demandInitiallyCollapsed: document.querySelector('#relationDemandPlanner')?.classList.contains('is-collapsed'),
      demandTriggerExpanded: document.querySelector('#relationDemandTrigger')?.getAttribute('aria-pressed'),
    }));
    check("关系网在当前网页全宽显示", relationOverview.sameUrl === inventoryUrl && relationOverview.inventoryHidden && relationOverview.relationsVisible && relationOverview.viewWidth >= relationOverview.viewportWidth - 2, JSON.stringify(relationOverview));
    check("所有入网物品与关系同时显示在一张图中", relationOverview.nodeCount > 400 && relationOverview.edgeCount > 800 && relationOverview.nodeCount === relationOverview.layoutNodeCount && relationOverview.edgeCount === relationOverview.layoutEdgeCount && relationOverview.finalCount > 200 && relationOverview.bandCount >= 4, JSON.stringify(relationOverview));
    check("搜索、说明和视图按钮集中在画布顶部控制台", relationOverview.toolbarInsideControls && relationOverview.toolbarPosition === 'static' && relationOverview.noteInsideControls && relationOverview.instructionCount === 1 && relationOverview.graphBackground !== 'none', JSON.stringify(relationOverview));
    check("需求模拟默认收起并由控制台统一展开", relationOverview.demandInitiallyCollapsed && relationOverview.demandTriggerExpanded === 'false', JSON.stringify(relationOverview));
    check("最终产物按是否被作为原料判定，无关系物品单列", relationOverview.standaloneCount > 0 && !relationOverview.breadIsFinal, JSON.stringify(relationOverview));
    const fishingLayoutOrder = await page.evaluate(() => {
      const lureIds = ['red_lure','green_lure','blue_lure','purple_lure','gold_lure'];
      const depth = _relationsLayout.positionedById.red_lure?.depth;
      const layerIds = _relationsLayout.nodes.filter((node) => node.depth === depth).map((node) => node.id);
      const lureIndexes = lureIds.map((id) => layerIds.indexOf(id)).sort((a,b) => a-b);
      const netIndex = layerIds.indexOf('fishing_net');
      const ordering = relationLayoutOrdering();
      return {
        lureIndexes,
        netIndex,
        consecutive: lureIndexes.every((index, position) => position === 0 || index === lureIndexes[position - 1] + 1),
        netOutsideLures: netIndex < lureIndexes[0] || netIndex > lureIndexes[lureIndexes.length - 1],
        lureGroup: ordering.groupById.red_lure,
        netGroup: ordering.groupById.fishing_net,
      };
    });
    check("同设备鱼饵连续排列且渔网保持在独立设备区块", fishingLayoutOrder.consecutive && fishingLayoutOrder.netOutsideLures && fishingLayoutOrder.lureGroup === 'lure_workbench' && fishingLayoutOrder.netGroup === 'net_maker', JSON.stringify(fishingLayoutOrder));
    await page.setViewportSize({ width: 2560, height: 1440 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(320);
    const largeScreenRelations = await page.evaluate(() => ({
      graphHeight: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().height || 0,
      viewportHeight: innerHeight,
      scale: _relationGraphView.scale,
    }));
    check("大屏关系网使用可用高度并自动放大", largeScreenRelations.graphHeight > 1100 && largeScreenRelations.graphHeight >= largeScreenRelations.viewportHeight - 240 && largeScreenRelations.scale > relationOverview.scale * 1.5, JSON.stringify({ relationOverview, largeScreenRelations }));
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    await page.waitForTimeout(320);
    const relationAccessibility = await page.evaluate(() => ({
      graphRole: document.querySelector('#relationsGraph')?.getAttribute('role'),
      buttonNodes: document.querySelectorAll('.network-node[role="button"]').length,
      tabbableNodes: document.querySelectorAll('.network-node[tabindex="0"]').length,
      exportLabel: document.querySelector('button[aria-label="导出数据"]')?.getAttribute('aria-label'),
      importLabel: document.querySelector('button[aria-label="导入数据"]')?.getAttribute('aria-label'),
      fullscreenLabel: document.querySelector('#relationFullscreenButton')?.getAttribute('aria-label'),
    }));
    check("关系网节点可由键盘访问且工具按钮有明确名称", relationAccessibility.graphRole === 'group' && relationAccessibility.buttonNodes > 400 && relationAccessibility.tabbableNodes === 1 && relationAccessibility.exportLabel === '导出数据' && relationAccessibility.importLabel === '导入数据' && relationAccessibility.fullscreenLabel === '全屏显示关系网', JSON.stringify(relationAccessibility));

    const relationPanelCoverage = await page.evaluate(() => ({
      keys: Array.from(document.querySelectorAll('[data-relation-panel]')).map((panel) => panel.getAttribute('data-relation-panel')),
      missingToggles: Array.from(document.querySelectorAll('[data-relation-panel]')).filter((panel) => !panel.hidden && !panel.querySelector('.relation-panel-toggle')).map((panel) => panel.getAttribute('data-relation-panel')),
      readyPanels: Array.from(document.querySelectorAll('[data-relation-panel]')).filter((panel) => panel.querySelector('.relation-panel-toggle')).length,
      expandedToggles: document.querySelectorAll('[data-relation-panel] .relation-panel-toggle[aria-expanded="true"]').length,
      demandTriggerExpanded: document.querySelector('#relationDemandTrigger')?.getAttribute('aria-pressed'),
    }));
    check("关系网每个辅助功能模块都有独立收起按钮", ['tools','demand','selection','standalone'].every((key) => relationPanelCoverage.keys.includes(key)) && !relationPanelCoverage.keys.includes('guide') && relationPanelCoverage.missingToggles.length === 0 && relationPanelCoverage.demandTriggerExpanded === 'false', JSON.stringify(relationPanelCoverage));

    const standardLayout = await page.evaluate(() => ({
      height: _relationsLayout.height,
      width: _relationsLayout.width,
      rows: _relationsLayout.rowsPerColumn,
      nodes: _relationsLayout.nodes.length,
      edges: _relationsLayout.edges.length,
    }));
    await page.click('#relationCompactButton');
    await page.waitForTimeout(180);
    const compactLayout = await page.evaluate(() => ({
      height: _relationsLayout.height,
      width: _relationsLayout.width,
      rows: _relationsLayout.rowsPerColumn,
      nodes: _relationsLayout.nodes.length,
      edges: _relationsLayout.edges.length,
      pressed: document.querySelector('#relationCompactButton')?.getAttribute('aria-pressed'),
      label: document.querySelector('#relationCompactButton')?.textContent?.trim(),
    }));
    check("低高度排列减少纵向跨度且不丢失节点和关系", compactLayout.height < standardLayout.height && compactLayout.width > standardLayout.width && compactLayout.rows < standardLayout.rows && compactLayout.nodes === standardLayout.nodes && compactLayout.edges === standardLayout.edges && compactLayout.pressed === 'true' && compactLayout.label === '标准排列', JSON.stringify({ standardLayout, compactLayout }));
    await page.click('#relationCompactButton');
    await page.waitForTimeout(180);

    await page.click('#relationDemandTrigger');
    const panelsBeforeCollapse = await page.evaluate(() => ({
      top: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().top || 0,
      height: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().height || 0,
    }));
    await page.click('#relationDemandPlanner .relation-panel-toggle');
    await page.click('#relationToolsPanel .relations-heading-main > .relation-panel-toggle');
    await page.waitForTimeout(320);
    const panelsAfterCollapse = await page.evaluate(() => ({
      top: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().top || 0,
      height: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().height || 0,
      collapsed: ['tools','demand'].every((key) => document.querySelector('[data-relation-panel="'+key+'"]')?.classList.contains('is-collapsed')),
      allClosed: ['tools','demand'].every((key) => document.querySelector('[data-relation-panel="'+key+'"] .relation-panel-toggle')?.getAttribute('aria-expanded') === 'false'),
      nodes: document.querySelectorAll('.network-node').length,
    }));
    check("收起辅助模块会把释放的纵向空间补给关系图", panelsAfterCollapse.collapsed && panelsAfterCollapse.allClosed && panelsAfterCollapse.top < panelsBeforeCollapse.top && panelsAfterCollapse.height > panelsBeforeCollapse.height && panelsAfterCollapse.nodes > 400, JSON.stringify({ panelsBeforeCollapse, panelsAfterCollapse }));
    await page.click('#relationToolsPanel .relations-heading-main > .relation-panel-toggle');
    await page.click('#relationDemandTrigger');
    await page.waitForTimeout(320);

    await page.evaluate(() => selectRelationNode('honey_toast', true));
    const selectionPanelBefore = await page.evaluate(() => ({
      height: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().height || 0,
      panelHeight: document.querySelector('#relationSelection')?.getBoundingClientRect().height || 0,
      detailVisible: !document.querySelector('#relationSelection')?.hidden,
      toggle: document.querySelector('#relationSelection .relation-panel-toggle')?.getAttribute('aria-expanded'),
    }));
    await page.click('#relationSelection .relation-panel-toggle');
    await page.waitForTimeout(220);
    const selectionPanelCollapsed = await page.evaluate(() => ({
      height: document.querySelector('#relationGraphViewport')?.getBoundingClientRect().height || 0,
      panelHeight: document.querySelector('#relationSelection')?.getBoundingClientRect().height || 0,
      recordedExpandedHeight: _relationPanelExpandedHeights.selection || 0,
      viewportHeightStyle: getComputedStyle(document.querySelector('#relationGraphViewport')).height,
      collapsed: document.querySelector('#relationSelection')?.classList.contains('is-collapsed'),
      copyDisplay: getComputedStyle(document.querySelector('#relationSelection .relation-selection-copy')).display,
      selected: document.querySelector('[data-network-node="honey_toast"]')?.classList.contains('is-selected'),
      toggle: document.querySelector('#relationSelection .relation-panel-toggle')?.getAttribute('aria-expanded'),
    }));
    check("物品详情可独立收起且不清除当前关系", selectionPanelBefore.detailVisible && selectionPanelBefore.toggle === 'true' && selectionPanelCollapsed.collapsed && selectionPanelCollapsed.copyDisplay === 'none' && selectionPanelCollapsed.selected && selectionPanelCollapsed.toggle === 'false' && selectionPanelCollapsed.height >= selectionPanelBefore.height, JSON.stringify({ selectionPanelBefore, selectionPanelCollapsed }));
    await page.click('#relationSelection .relation-panel-toggle');
    await page.waitForTimeout(220);
    const editActionBeforeFullscreen = await page.evaluate(() => {
      const button = document.querySelector('#relationSelection [data-edit-id="honey_toast"]');
      return Boolean(button && getComputedStyle(button).display !== 'none');
    });
    await page.click('#relationFullscreenButton');
    await page.waitForTimeout(220);
    const fullscreenState = await page.evaluate(() => ({
        active: document.fullscreenElement === document.querySelector('#relationsView') || document.querySelector('#relationsView')?.classList.contains('is-pseudo-fullscreen'),
        pressed: document.querySelector('#relationFullscreenButton')?.getAttribute('aria-pressed'),
        label: document.querySelector('#relationFullscreenButton')?.textContent?.trim(),
        viewWidth: document.querySelector('#relationsView')?.getBoundingClientRect().width || 0,
        viewHeight: document.querySelector('#relationsView')?.getBoundingClientRect().height || 0,
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
        editActionDisplay: getComputedStyle(document.querySelector('#relationSelection [data-edit-id="honey_toast"]')).display,
        editModalHidden: document.querySelector('#editModal')?.classList.contains('hidden'),
    }));
    check("全屏按钮让关系网占满屏幕并切换为退出状态", fullscreenState.active && fullscreenState.pressed === 'true' && fullscreenState.label === '退出全屏' && fullscreenState.viewWidth >= fullscreenState.viewportWidth - 2 && fullscreenState.viewHeight >= fullscreenState.viewportHeight - 2, JSON.stringify(fullscreenState));
    check("全屏专注查看时隐藏编辑物品入口", editActionBeforeFullscreen && fullscreenState.editActionDisplay === 'none' && fullscreenState.editModalHidden, JSON.stringify({ editActionBeforeFullscreen, fullscreenState }));
    await page.evaluate(() => openEditModal('honey_toast'));
    const fullscreenEditGuard = await page.evaluate(() => ({
      modalHidden: document.querySelector('#editModal')?.classList.contains('hidden'),
      message: document.querySelector('#toast')?.textContent || '',
    }));
    check("全屏期间不会在关系网后方打开编辑对话框", fullscreenEditGuard.modalHidden && fullscreenEditGuard.message.includes('退出关系网全屏'), JSON.stringify(fullscreenEditGuard));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(220);
    if (await page.evaluate(() => Boolean(document.fullscreenElement || document.querySelector('#relationsView')?.classList.contains('is-pseudo-fullscreen')))) {
      await page.click('#relationFullscreenButton');
      await page.waitForTimeout(220);
    }
    const restoredFullscreenState = await page.evaluate(() => ({
        active: Boolean(document.fullscreenElement || document.querySelector('#relationsView')?.classList.contains('is-pseudo-fullscreen')),
        pressed: document.querySelector('#relationFullscreenButton')?.getAttribute('aria-pressed'),
        label: document.querySelector('#relationFullscreenButton')?.textContent?.trim(),
        editActionDisplay: getComputedStyle(document.querySelector('#relationSelection [data-edit-id="honey_toast"]')).display,
    }));
    check("再次操作或 Escape 可退出关系网全屏并恢复编辑入口", !restoredFullscreenState.active && restoredFullscreenState.pressed === 'false' && restoredFullscreenState.label === '全屏' && restoredFullscreenState.editActionDisplay !== 'none', JSON.stringify(restoredFullscreenState));
    await page.click('#relationSelection [data-edit-id="honey_toast"]');
    await page.waitForTimeout(30);
    const editDialogState = await page.evaluate(() => ({
      role: document.querySelector('#editModal .modal-box')?.getAttribute('role'),
      modal: document.querySelector('#editModal .modal-box')?.getAttribute('aria-modal'),
      labelledBy: document.querySelector('#editModal .modal-box')?.getAttribute('aria-labelledby'),
      overlayHidden: document.querySelector('#editModal')?.getAttribute('aria-hidden'),
      focused: document.activeElement?.id,
      backgroundInert: document.querySelector('#relationsView')?.inert,
    }));
    check("编辑物品以无障碍对话框打开并锁定背景焦点", editDialogState.role === 'dialog' && editDialogState.modal === 'true' && editDialogState.labelledBy === 'editModalTitle' && editDialogState.overlayHidden === 'false' && editDialogState.focused === 'emName' && editDialogState.backgroundInert, JSON.stringify(editDialogState));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(30);
    const editDialogClosed = await page.evaluate(() => ({
      hidden: document.querySelector('#editModal')?.classList.contains('hidden'),
      overlayHidden: document.querySelector('#editModal')?.getAttribute('aria-hidden'),
      backgroundInert: document.querySelector('#relationsView')?.inert,
      focusReturned: document.activeElement?.getAttribute('data-edit-id'),
    }));
    check("Escape 关闭编辑对话框并把焦点还给原按钮", editDialogClosed.hidden && editDialogClosed.overlayHidden === 'true' && !editDialogClosed.backgroundInert && editDialogClosed.focusReturned === 'honey_toast', JSON.stringify(editDialogClosed));

    const fishingSources = await page.evaluate(() => ({
      red: D.items.find((item) => item.id === 'red_lure')?.ing,
      green: D.items.find((item) => item.id === 'green_lure')?.ing,
      blue: D.items.find((item) => item.id === 'blue_lure')?.ing,
      purple: D.items.find((item) => item.id === 'purple_lure')?.ing,
      gold: D.items.find((item) => item.id === 'gold_lure')?.ing,
      net: D.items.find((item) => item.id === 'fishing_net')?.ing,
    }));
    check("鱼饵使用对应颜色礼券，红饵和渔网无原料", JSON.stringify(fishingSources) === JSON.stringify({
      red: [], green: [{ i: 'green_voucher', q: 1 }], blue: [{ i: 'blue_voucher', q: 1 }], purple: [{ i: 'purple_voucher', q: 1 }], gold: [{ i: 'gold_voucher', q: 1 }], net: [],
    }), JSON.stringify(fishingSources));

    await page.fill('#relationsSearch', '蜂蜜吐司');
    const relationSearchResults = await page.evaluate(() => ({
      visible: !document.querySelector('#relationsSearchResults')?.hidden,
      count: document.querySelectorAll('#relationsSearchResults [role="option"]').length,
      text: document.querySelector('#relationsSearchResults')?.textContent || '',
    }));
    check("关系网搜索显示可点击的明确候选项", relationSearchResults.visible && relationSearchResults.count >= 1 && relationSearchResults.text.includes('蜂蜜吐司'), JSON.stringify(relationSearchResults));
    await page.click('#relationsSearchResults [data-relation-search-id="honey_toast"]');
    const cheeseNetwork = await page.evaluate(() => {
      const root = document.querySelector('[data-network-node="honey_toast"]');
      const milk = document.querySelector('[data-network-node="milk"]');
      const activeLabels = Array.from(document.querySelectorAll('.network-edge-wrap.show-label .network-edge-label')).map((label) => label.textContent || '');
      const viewportRect = document.querySelector('#relationGraphViewport')?.getBoundingClientRect();
      const activeRects = Array.from(document.querySelectorAll('.network-node.is-active')).map((node) => node.getBoundingClientRect());
      return {
        allNodesRemain: document.querySelectorAll('[data-network-node]').length,
        selected: root?.classList.contains('is-selected'),
        activeIds: Array.from(document.querySelectorAll('.network-node.is-active')).map((node) => node.dataset.networkNode),
        hasSemanticQty: activeLabels.some((label) => /\d/.test(label)),
        leftToRight: Boolean(root && milk && Number(milk.dataset.depth) > Number(root.dataset.depth)),
        detail: document.querySelector('#relationSelection')?.textContent || '',
        viewMode: _relationGraphView.mode,
        zoomLabel: document.querySelector('#relationZoomMode')?.textContent,
        detailAboveGraph: document.querySelector('#relationSelection')?.getBoundingClientRect().bottom <= document.querySelector('#relationGraphViewport')?.getBoundingClientRect().top + 1,
        scale: _relationGraphView.scale,
        demandResultHidden: document.querySelector('#relationDemandResult')?.hidden,
        demandResultCleared: _relationDemandResult === null,
        demandTarget: document.querySelector('#relationDemandTarget')?.textContent || '',
        chainFitsViewport: Boolean(viewportRect && activeRects.length && Math.min(...activeRects.map((rect) => rect.left)) >= viewportRect.left - 1 && Math.max(...activeRects.map((rect) => rect.right)) <= viewportRect.right + 1 && Math.min(...activeRects.map((rect) => rect.top)) >= viewportRect.top - 1 && Math.max(...activeRects.map((rect) => rect.bottom)) <= viewportRect.bottom + 1),
      };
    });
    check("搜索只高亮并聚焦关系，不会把其他物品从全图移除", cheeseNetwork.allNodesRemain > 400 && cheeseNetwork.selected && cheeseNetwork.detail.includes('蜂蜜吐司'), JSON.stringify(cheeseNetwork));
    check("聚焦后显示完整动物饲料来源、数量与左右层级", ['milk','cow_feed','corn','soyabean'].every((id) => cheeseNetwork.activeIds.includes(id)) && cheeseNetwork.hasSemanticQty && cheeseNetwork.leftToRight, JSON.stringify(cheeseNetwork));
    check("点击产品不受库存影响并默认展示完整生产关系", cheeseNetwork.demandResultHidden && cheeseNetwork.demandResultCleared && cheeseNetwork.demandTarget.includes('已选择：蜂蜜吐司'), JSON.stringify(cheeseNetwork));
    check("缩放详情在图上方并自动显示完整链路", cheeseNetwork.viewMode === 'focus' && cheeseNetwork.zoomLabel === '缩放' && cheeseNetwork.detailAboveGraph && cheeseNetwork.detail.includes('配方：') && cheeseNetwork.scale > 0 && cheeseNetwork.scale <= 1 && cheeseNetwork.chainFitsViewport, JSON.stringify(cheeseNetwork));
    const largeRelationFocus = await page.evaluate(() => {
      selectRelationNode('wheat', true);
      const viewportRect = document.querySelector('#relationGraphViewport')?.getBoundingClientRect();
      const activeRects = Array.from(document.querySelectorAll('.network-node.is-active')).map((node) => node.getBoundingClientRect());
      return {
        activeCount: activeRects.length,
        scale: _relationGraphView.scale,
        chainFitsViewport: Boolean(viewportRect && activeRects.length && Math.min(...activeRects.map((rect) => rect.left)) >= viewportRect.left - 1 && Math.max(...activeRects.map((rect) => rect.right)) <= viewportRect.right + 1 && Math.min(...activeRects.map((rect) => rect.top)) >= viewportRect.top - 1 && Math.max(...activeRects.map((rect) => rect.bottom)) <= viewportRect.bottom + 1),
      };
    });
    check("元素众多的大型关系链也能完整进入画布", largeRelationFocus.activeCount > 100 && largeRelationFocus.scale > 0 && largeRelationFocus.scale < 1 && largeRelationFocus.chainFitsViewport, JSON.stringify(largeRelationFocus));
    await page.evaluate(() => selectRelationNode('honey_toast', true));
    const graphDragStart = await page.evaluate(() => {
      const rect = document.querySelector('#relationGraphViewport').getBoundingClientRect();
      return { x: rect.left + 12, y: rect.top + 12, viewX: _relationGraphView.x, viewY: _relationGraphView.y };
    });
    await page.mouse.move(graphDragStart.x, graphDragStart.y);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(graphDragStart.x + 70, graphDragStart.y + 35, { steps: 5 });
    await page.mouse.up({ button: 'left' });
    const afterLeftDrag = await page.evaluate(() => ({
      selectedId: _relationsSelectedId,
      selectedNode: document.querySelector('.network-node.is-selected')?.getAttribute('data-network-node'),
      viewX: _relationGraphView.x,
      viewY: _relationGraphView.y,
    }));
    check("鼠标左键拖动不会平移或误清除已选物品", afterLeftDrag.selectedId === 'honey_toast' && afterLeftDrag.selectedNode === 'honey_toast' && Math.abs(afterLeftDrag.viewX - graphDragStart.viewX) < .01 && Math.abs(afterLeftDrag.viewY - graphDragStart.viewY) < .01, JSON.stringify({ graphDragStart, afterLeftDrag }));
    await page.mouse.move(graphDragStart.x, graphDragStart.y);
    await page.mouse.down({ button: 'right' });
    const dragRendering = await page.evaluate(() => ({
      dragging: document.querySelector('#relationGraphViewport')?.classList.contains('dragging'),
      mutedNodeDisplay: getComputedStyle(document.querySelector('.network-node.is-muted')).display,
      mutedEdgeDisplay: getComputedStyle(document.querySelector('.network-edge-wrap.is-muted')).display,
    }));
    await page.mouse.move(graphDragStart.x + 90, graphDragStart.y + 45, { steps: 5 });
    await page.mouse.up({ button: 'right' });
    const afterRightDrag = await page.evaluate(() => {
      const viewport = document.querySelector('#relationGraphViewport');
      const contextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      const dispatchResult = viewport.dispatchEvent(contextEvent);
      return {
        selectedId: _relationsSelectedId,
        selectedNode: document.querySelector('.network-node.is-selected')?.getAttribute('data-network-node'),
        viewX: _relationGraphView.x,
        viewY: _relationGraphView.y,
        contextMenuPrevented: contextEvent.defaultPrevented && dispatchResult === false,
        hint: document.querySelector('.relations-note-inline')?.textContent || '',
        frameCleared: _relationGraphTransformFrame === null,
      };
    });
    check("鼠标右键可平移关系网并保持当前物品焦点", afterRightDrag.selectedId === 'honey_toast' && afterRightDrag.selectedNode === 'honey_toast' && afterRightDrag.viewX > afterLeftDrag.viewX + 70 && afterRightDrag.viewY > afterLeftDrag.viewY + 30, JSON.stringify({ afterLeftDrag, afterRightDrag }));
    check("拖动时隐藏非当前链路并在动画帧内合并位移更新", dragRendering.dragging && dragRendering.mutedNodeDisplay === 'none' && dragRendering.mutedEdgeDisplay === 'none' && afterRightDrag.frameCleared, JSON.stringify({ dragRendering, afterRightDrag }));
    check("关系网内屏蔽浏览器右键菜单并明确显示拖动说明", afterRightDrag.contextMenuPrevented && afterRightDrag.hint.includes('鼠标右键') && afterRightDrag.hint.includes('触屏单指'), JSON.stringify(afterRightDrag));
    const demandStorageBefore = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.keys(localStorage).sort().map((key) => [key, localStorage.getItem(key)]))));
    await page.fill('#relationDemandQty', '6');
    await page.click('#relationDemandRun');
    const demandSimulation = await page.evaluate(() => ({
      quantity: _relationDemandResult?.quantity,
      targetId: _relationDemandResult?.rootId,
      taskCount: _relationDemandResult?.tasks.length || 0,
      materialCount: Object.keys(_relationDemandResult?.totalsById || {}).length,
      nodeCount: document.querySelectorAll('[data-network-node]').length,
      activeCount: document.querySelectorAll('.network-node.is-active').length,
      resultText: document.querySelector('#relationDemandResult')?.textContent || '',
      storage: JSON.stringify(Object.fromEntries(Object.keys(localStorage).sort().map((key) => [key, localStorage.getItem(key)]))),
    }));
    check("需求模拟按指定数量递归列出逐层材料与生产顺序", demandSimulation.quantity === 6 && demandSimulation.targetId === 'honey_toast' && demandSimulation.taskCount > 3 && demandSimulation.materialCount > 5 && demandSimulation.resultText.includes('蜂蜜吐司 × 6') && demandSimulation.resultText.includes('逐层总需求') && demandSimulation.resultText.includes('生产顺序'), JSON.stringify(demandSimulation));
    check("需求模拟只高亮相关路径且完整关系网仍保留", demandSimulation.nodeCount > 400 && demandSimulation.activeCount > 5 && demandSimulation.activeCount < demandSimulation.nodeCount, JSON.stringify(demandSimulation));
    check("需求模拟只读库存，不改写任何本地存储", demandSimulation.storage === demandStorageBefore, JSON.stringify({ before: demandStorageBefore, after: demandSimulation.storage }));
    await page.locator('[data-network-node="honey_toast"]').press('ArrowRight');
    const keyboardRelation = await page.evaluate(() => ({
      activeId: document.activeElement?.getAttribute('data-network-node'),
      selectedId: document.querySelector('.network-node.is-selected')?.getAttribute('data-network-node'),
      tabbableNodes: document.querySelectorAll('.network-node[tabindex="0"]').length,
    }));
    check("方向键可沿关系移动且始终只有一个键盘入口", keyboardRelation.activeId && keyboardRelation.activeId !== 'honey_toast' && keyboardRelation.selectedId === keyboardRelation.activeId && keyboardRelation.tabbableNodes === 1, JSON.stringify(keyboardRelation));
    await page.press('#relationsSearch', 'Enter');
    await page.click('#relationDemandRun');

    const previousEdits = await page.evaluate(() => localStorage.getItem('hd_edits'));
    await page.click('#relationSelection [data-edit-id="honey_toast"]');
    check("物品编辑框不再显示历史遗留的备用图标输入项", await page.locator('#emEmoji').count() === 0);
    await page.evaluate(() => {
      const index = _ingRows.findIndex((row) => row.i === 'milk');
      _ingRows[index].q = 7;
      refreshIngUI();
      updateEditSaveState();
    });
    await page.click('#emSave');
    await page.waitForTimeout(150);
    const liveEditState = await page.evaluate(() => ({
      quantity: _relationsNetwork.ingredientsById.honey_toast.find((edge) => edge.to === 'milk')?.q,
      label: Array.from(document.querySelectorAll('.network-edge-wrap.show-label .network-edge-label')).map((node) => node.textContent || '').find((text) => text.includes('7')),
      selected: document.querySelector('[data-network-node="honey_toast"]')?.classList.contains('is-selected'),
      simulatedMilk: _relationDemandResult?.totalsById?.milk?.requested,
      emoji: loadEdits().mod.honey_toast?.emoji,
    }));
    check("物品编辑保存后立即重算关系网、连线数量与需求模拟", liveEditState.quantity === 7 && Boolean(liveEditState.label) && liveEditState.selected && liveEditState.simulatedMilk === 42, JSON.stringify(liveEditState));
    check("新保存的物品编辑统一使用箱子图标", liveEditState.emoji === '📦', JSON.stringify(liveEditState));
    await page.evaluate((saved) => {
      if (saved === null) localStorage.removeItem('hd_edits');
      else localStorage.setItem('hd_edits', saved);
      applyEdits();
      renderRelations();
    }, previousEdits);
    await page.waitForTimeout(150);
    await page.click('#relationSelection button:first-child');
    const restoredOverview = await page.evaluate(() => ({
      selectionHidden: document.querySelector('#relationSelection')?.hidden,
      viewMode: _relationGraphView.mode,
      zoomLabel: document.querySelector('#relationZoomMode')?.textContent,
      allNodesRemain: document.querySelectorAll('[data-network-node]').length,
      lowZoom: document.querySelector('#relationGraphViewport')?.classList.contains('is-low-zoom'),
      selectedCount: document.querySelectorAll('.network-node.is-selected').length,
    }));
    check("返回全景会清除聚焦但保留完整关系网", restoredOverview.selectionHidden && restoredOverview.viewMode === 'overview' && restoredOverview.zoomLabel === '缩放' && restoredOverview.allNodesRemain > 400 && restoredOverview.lowZoom && restoredOverview.selectedCount === 0, JSON.stringify(restoredOverview));
    const alternativeInventory = await page.evaluate(() => {
      const saved = { fish_fillet: S.fish_fillet, red_lure: S.red_lure, fishing_net: S.fishing_net };
      S.fish_fillet = { n: 0, tg: 5 };S.red_lure = { n: 5, tg: 5 };S.fishing_net = { n: 0, tg: 5 };
      selectRelationNode('fish_fillet', true);
      document.querySelector('#relationDemandQty').value = '5';
      runRelationDemandSimulation();
      const state = {
        choice: _relationDemandResult?.alternatives?.[0],
        redActive: document.querySelector('[data-network-node="red_lure"]')?.classList.contains('is-active'),
        netActive: document.querySelector('[data-network-node="fishing_net"]')?.classList.contains('is-active'),
        allNodesRemain: document.querySelectorAll('[data-network-node]').length,
        text: document.querySelector('#relationDemandResult')?.textContent || '',
      };
      for (const [id, value] of Object.entries(saved)) {
        if (value == null) delete S[id]; else S[id] = value;
      }
      relationGraphFit(false);
      return state;
    });
    check("多种来源不会重复相加，并优先采用当前库存可覆盖的路线", alternativeInventory.choice?.to === 'red_lure' && alternativeInventory.choice?.quantity === 5 && alternativeInventory.redActive && !alternativeInventory.netActive && alternativeInventory.allNodesRemain > 400 && alternativeInventory.text.includes('种来源择一'), JSON.stringify(alternativeInventory));

    const flowStorageBefore = await page.evaluate(() => JSON.stringify(Object.fromEntries(['hd_inv','hd_edits','hd_checked','hd_filter_order','hd_order','hd_item_orders'].map((key) => [key, localStorage.getItem(key)]))));
    await page.click('.app-view-tab[data-app-view="machine-flow"]');
    const machineFlowOverview = await page.evaluate(() => {
      const layerOf = (id) => Number(document.querySelector(`.machine-flow-card[data-machine-flow-id="${id}"]`)?.closest('.machine-flow-lane')?.dataset.machineFlowLayer);
      return {
        selectedTab: document.querySelector('.app-view-tab[aria-selected="true"]')?.dataset.appView,
        viewVisible: !document.querySelector('#machineFlowView')?.hidden,
        inventoryHidden: document.querySelector('#inventoryView')?.hidden,
        relationsHidden: document.querySelector('#relationsView')?.hidden,
        cards: document.querySelectorAll('#machineFlowRoute .machine-flow-card').length,
        lanes: document.querySelectorAll('#machineFlowRoute .machine-flow-lane').length,
        summary: document.querySelector('#machineFlowSummary')?.textContent || '',
        principle: document.querySelector('.machine-flow-principle')?.textContent || '',
        feed: layerOf('feed_mill'),
        animal: layerOf('animal_area'),
        dairy: layerOf('dairy'),
        lure: layerOf('lure_workbench'),
        net: layerOf('net_maker'),
        fish: layerOf('fishing_spot'),
        lobster: layerOf('lobster_pool'),
        duck: layerOf('duck_salon'),
        cycleBadges: Array.from(document.querySelectorAll('.machine-flow-link-pill')).filter((node) => node.textContent.includes('双向依赖')).length,
      };
    });
    check("设备动线在当前页面显示全部环节和蛇形分段", machineFlowOverview.selectedTab === 'machine-flow' && machineFlowOverview.viewVisible && machineFlowOverview.inventoryHidden && machineFlowOverview.relationsHidden && machineFlowOverview.cards >= 55 && machineFlowOverview.lanes >= 5 && machineFlowOverview.summary.includes('跨设备关系') && machineFlowOverview.principle.includes('不是设备等级'), JSON.stringify(machineFlowOverview));
    check("饲料、动物产品与乳品设备按来源关系向后排列", machineFlowOverview.feed < machineFlowOverview.animal && machineFlowOverview.animal < machineFlowOverview.dairy && machineFlowOverview.cycleBadges >= 2, JSON.stringify(machineFlowOverview));
    check("捕鱼与陷阱来源环节不会排在鱼饵或织网设备之前", machineFlowOverview.lure < machineFlowOverview.fish && machineFlowOverview.net < machineFlowOverview.fish && machineFlowOverview.net < machineFlowOverview.lobster && machineFlowOverview.net < machineFlowOverview.duck, JSON.stringify(machineFlowOverview));

    await page.click('.machine-flow-card[data-machine-flow-id="sugar_mill"]');
    const flowSelection = await page.evaluate(() => ({
      detailVisible: !document.querySelector('#machineFlowDetail')?.hidden,
      selected: document.querySelectorAll('.machine-flow-card.is-selected').length,
      related: document.querySelectorAll('.machine-flow-card.is-related').length,
      muted: document.querySelectorAll('.machine-flow-card.is-muted').length,
      text: document.querySelector('#machineFlowDetail')?.textContent || '',
    }));
    check("点击设备可高亮直接上下游并查看产品", flowSelection.detailVisible && flowSelection.selected === 1 && flowSelection.related > 5 && flowSelection.muted > 5 && flowSelection.text.includes('红糖') && flowSelection.text.includes('面包房'), JSON.stringify(flowSelection));
    await page.fill('#machineFlowSearch', '奶昔');
    const flowSearch = await page.evaluate(() => ({
      cards: document.querySelectorAll('#machineFlowRoute .machine-flow-card').length,
      names: Array.from(document.querySelectorAll('#machineFlowRoute .machine-flow-name')).map((node) => node.textContent),
      summary: document.querySelector('#machineFlowSummary')?.textContent || '',
    }));
    check("设备动线可同时搜索设备名和产品名", flowSearch.cards === 2 && flowSearch.names.includes('冰淇淋机') && flowSearch.names.includes('奶昔店') && flowSearch.summary.includes('2 个匹配'), JSON.stringify(flowSearch));
    await page.fill('#machineFlowSearch', '');
    await page.click('#machineFlowSourceToggle');
    const hiddenSources = await page.evaluate(() => ({
      pressed: document.querySelector('#machineFlowSourceToggle')?.getAttribute('aria-pressed'),
      sourceCards: document.querySelectorAll('.machine-flow-card.is-source').length,
      cards: document.querySelectorAll('#machineFlowRoute .machine-flow-card').length,
    }));
    check("来源环节可单独隐藏且不删除生产设备", hiddenSources.pressed === 'false' && hiddenSources.sourceCards === 0 && hiddenSources.cards >= 50, JSON.stringify(hiddenSources));
    await page.click('#machineFlowSourceToggle');
    const flowStorageAfterReadOnly = await page.evaluate(() => JSON.stringify(Object.fromEntries(['hd_inv','hd_edits','hd_checked','hd_filter_order','hd_order','hd_item_orders'].map((key) => [key, localStorage.getItem(key)]))));
    check("查看、搜索和高亮设备动线不改写库存、配方或排序", flowStorageAfterReadOnly === flowStorageBefore, 'catalog or inventory storage changed');

    const flowEditsBefore = await page.evaluate(() => localStorage.getItem('hd_edits'));
    await page.click('.machine-flow-card[data-machine-flow-id="sugar_mill"]');
    await page.locator('#machineFlowDetail .machine-flow-product').filter({ hasText: '红糖' }).click();
    await page.selectOption('#emBld', 'dairy');
    await page.click('#emSave');
    await page.waitForTimeout(100);
    const liveFlowEdit = await page.evaluate(() => ({
      selectedTab: document.querySelector('.app-view-tab[aria-selected="true"]')?.dataset.appView,
      sugarProducts: _machineFlowModel.nodeById.sugar_mill.productIds.length,
      dairyProducts: _machineFlowModel.nodeById.dairy.productIds.length,
      brownSugarProducer: _machineFlowModel.nodeById.dairy.productIds.includes('brown_sugar'),
    }));
    check("用户修改生产设备后动线立即重算", liveFlowEdit.selectedTab === 'machine-flow' && liveFlowEdit.sugarProducts === 2 && liveFlowEdit.dairyProducts === 5 && liveFlowEdit.brownSugarProducer, JSON.stringify(liveFlowEdit));
    await page.evaluate((saved) => {
      if (saved === null) localStorage.removeItem('hd_edits');
      else localStorage.setItem('hd_edits', saved);
      applyEdits();
      renderMachineFlow();
    }, flowEditsBefore);

    await page.click('.app-view-tab[data-app-view="inventory"]');
    check("至少30个分组", (await page.$$(".section-header")).length >= 30);
    check("至少200个物品tile", (await page.$$(".item-tile")).length >= 200);
    const inventoryVisualSystem = await page.evaluate(() => {
      const icon = document.querySelector('.tile-icon');
      const tile = document.querySelector('.item-tile');
      const rootStyle = getComputedStyle(document.documentElement);
      return {
        iconWidth: icon?.getBoundingClientRect().width || 0,
        tileRadius: getComputedStyle(tile).borderRadius,
        tileShadow: getComputedStyle(tile).boxShadow,
        surfaceToken: rootStyle.getPropertyValue('--surface-subtle').trim(),
        imageToken: rootStyle.getPropertyValue('--image-wash').trim(),
      };
    });
    check("库存卡片放大物品图片并使用统一的轻量表面层级", inventoryVisualSystem.iconWidth >= 32 && inventoryVisualSystem.tileRadius === '8px' && inventoryVisualSystem.tileShadow !== 'none' && inventoryVisualSystem.surfaceToken && inventoryVisualSystem.imageToken, JSON.stringify(inventoryVisualSystem));
    const firstGroupToggle = await page.$('.section-header .group-collapse-toggle');
    await firstGroupToggle.click();
    const groupCollapsed = await page.evaluate(() => {
      const header=document.querySelector('.section-header'),body=header?.nextElementSibling,button=header?.querySelector('.group-collapse-toggle');
      return {
        hiddenClass:body?.classList.contains('hidden'),
        visuallyHidden:body ? getComputedStyle(body).display === 'none' && body.getClientRects().length === 0 : false,
        text:button?.textContent?.trim(),
        aria:button?.getAttribute('aria-expanded')
      };
    });
    check("物品分组收起后内容实际隐藏且按钮状态正确", groupCollapsed.hiddenClass && groupCollapsed.visuallyHidden && groupCollapsed.text === '展开' && groupCollapsed.aria === 'false', JSON.stringify(groupCollapsed));
    await firstGroupToggle.click();
    const groupExpanded = await page.evaluate(() => {
      const header=document.querySelector('.section-header'),body=header?.nextElementSibling,button=header?.querySelector('.group-collapse-toggle');
      return {
        hiddenClass:body?.classList.contains('hidden'),
        visuallyVisible:body ? getComputedStyle(body).display !== 'none' && body.getClientRects().length > 0 : false,
        text:button?.textContent?.trim(),
        aria:button?.getAttribute('aria-expanded')
      };
    });
    check("物品分组再次展开后内容恢复且按钮状态正确", !groupExpanded.hiddenClass && groupExpanded.visuallyVisible && groupExpanded.text === '收起' && groupExpanded.aria === 'true', JSON.stringify(groupExpanded));

    const firstInput = await page.$(".tile-input");
    check("存在库存输入框", firstInput !== null);

    const firstId = await page.$eval(".item-tile", (el) => el.dataset.id);

    await firstInput.click();
    const focusedInput = await page.evaluate(() => document.activeElement?.classList.contains("tile-input"));
    check("点击输入框后聚焦", focusedInput);

    await firstInput.fill("5");
    await firstInput.press("Enter");
    await page.waitForTimeout(600);

    const saved = await page.$eval(`[data-id="${firstId}"] .tile-input`, (el) => el.value);
    check("回车后库存值保存", saved === "5");

    const focusedAfterEnter = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || !el.classList.contains("tile-input")) return null;
      return el.closest(".item-tile")?.dataset.id;
    });
    check("回车后焦点移到下一个输入框", focusedAfterEnter !== null && focusedAfterEnter !== firstId);

    const spinnerCss = await page.evaluate(() => {
      const css = Array.from(document.querySelectorAll("style"))
        .map((style) => style.textContent || "")
        .join("\n");
      return css.includes("::-webkit-inner-spin-button") && css.includes("-moz-appearance:textfield");
    });
    check("输入框隐藏浏览器数字箭头 CSS 存在", spinnerCss);

    const priorityItems = await page.$$("#priorityList .prio-item");
    check("优先级面板有缺货物品", priorityItems.length > 0);

    const hasBar = await page.$("#priorityList .prio-item .prio-bar");
    check("优先级物品前有颜色条", hasBar !== null);

    const priorityText = await page.$eval("#priorityList .prio-item", (el) => el.textContent || "");
    check("优先级面板显示'缺N个'", priorityText.includes("缺") && /\d+个/.test(priorityText), priorityText.substring(0, 60));

    const priorityHtml = await page.$eval("#priorityList", (el) => el.innerHTML);
    check("不显示优先级评分数值", !/score|评分|分数/i.test(priorityHtml));
    check("优先级解释生产链缺口", /安全库存缺|生产链需|用于 \d+ 种产品/.test(priorityText), priorityText.substring(0, 90));

    await page.click('.tab[data-tab="plan"]');
    const rawPlanText = await page.textContent("#planResults");
    check("基础原料按独立来源安排", rawPlanText.includes("独立来源") && !rawPlanText.includes("动物与基础原料"));
    const chainBadge = page.locator('#planResults .chain-depth-badge').filter({ hasText: /层级 [2-9]/ }).first();
    if (await chainBadge.count()) {
      const chainToggle = chainBadge.locator('..').locator('.chain-toggle');
      await chainToggle.click();
      const chainState = await chainToggle.evaluate((toggle) => {
        const tree = toggle.parentElement.querySelector('.chain-expanded');
        const rows = Array.from(tree.querySelectorAll('.chain-tree-row'));
        return {
          hasUndefined: tree.textContent.includes('undefined'),
          depths: rows.map((row) => Number(row.dataset.depth)),
          lefts: rows.map((row) => row.getBoundingClientRect().left),
          toggleText: toggle.textContent.trim(),
          expanded: toggle.getAttribute('aria-expanded'),
          unified: toggle.classList.contains('collapse-toggle'),
        };
      });
      check("生产链展开按钮遵循全局样式和文字规则", chainState.unified && chainState.toggleText === '收起' && chainState.expanded === 'true', JSON.stringify(chainState));
      check("生产链不显示 undefined", !chainState.hasUndefined, JSON.stringify(chainState));
      const alignedByDepth = chainState.depths.every((depth, index) =>
        chainState.lefts[index] === chainState.lefts[chainState.depths.indexOf(depth)]);
      check("生产链同级对齐并逐级缩进", alignedByDepth && chainState.depths.some((depth) => depth > 0), JSON.stringify(chainState));
    }
    await page.click('.plan-mode-btn[data-mode="offline"]');
    await page.fill('#offlineHours', '10');
    await page.locator('#offlineHours').blur();
    await page.waitForTimeout(200);
    const offlineModeState = await page.evaluate(() => ({
      note: document.querySelector('#planModeNote')?.textContent || '',
      onlinePressed: document.querySelector('.plan-mode-btn[data-mode="online"]')?.getAttribute('aria-pressed'),
      offlinePressed: document.querySelector('.plan-mode-btn[data-mode="offline"]')?.getAttribute('aria-pressed'),
    }));
    check("离线模式显示时间窗口", offlineModeState.note.includes('10 小时') && offlineModeState.onlinePressed === 'false' && offlineModeState.offlinePressed === 'true', JSON.stringify(offlineModeState));
    check("生产模式保存在本地", await page.evaluate(() => localStorage.getItem('hd_plan_mode') === 'offline' && localStorage.getItem('hd_offline_hours') === '10'));
    await page.click('.tab[data-tab="items"]');
    const itemListLayout = await page.evaluate(() => {
      const tab = document.querySelector('.tab[data-tab="items"]').getBoundingClientRect();
      const list = document.querySelector('#itemsList').getBoundingClientRect();
      const panel = document.querySelector('.side-panel').getBoundingClientRect();
      const columns = getComputedStyle(document.querySelector('.items-columns')).gridTemplateColumns.split(' ');
      return { sameSide: list.left >= panel.left && list.right <= panel.right, belowTab: list.top >= tab.bottom - 1, columns: columns.length };
    });
    check("物品清单在右侧标签正下方", itemListLayout.sameSide && itemListLayout.belowTab, JSON.stringify(itemListLayout));
    check("物品清单保持粮仓货仓两栏", itemListLayout.columns === 2, JSON.stringify(itemListLayout));
    await page.click('#itemsList .items-review-entry button');
    const reviewWorkspace = await page.evaluate(() => ({
      visible: !document.querySelector('#dataReviewPanel').hidden,
      inventoryHidden: document.querySelector('#inventoryMainLayout').hidden,
      filters: document.querySelectorAll('#dataReviewFilters .review-filter').length,
      summary: document.querySelector('#dataReviewSummary').textContent,
      missing: getDataReviewCounts().missing,
      honeyToast: getDataReviewState(im.honey_toast, loadEdits(), loadChecked()),
      goldVoucher: getDataReviewState(im.gold_voucher, loadEdits(), loadChecked()),
    }));
    check("数据校对从物品清单进入且不增加主导航", reviewWorkspace.visible && reviewWorkspace.inventoryHidden && reviewWorkspace.filters === 5 && reviewWorkspace.summary.includes('图片覆盖率'), JSON.stringify(reviewWorkspace));
    check("已确认目录图片被识别为真实内置图片", reviewWorkspace.missing > 0 && !reviewWorkspace.honeyToast.placeholderImage && !reviewWorkspace.honeyToast.missingImage && !reviewWorkspace.goldVoucher.placeholderImage && !reviewWorkspace.goldVoucher.missingImage, JSON.stringify(reviewWorkspace));
    const editRecoveryBefore = await page.evaluate(() => ({
      historyCount: loadEditHistory().length,
      name: im.bread.nameCN,
      target: gt('bread'),
      stock: gs('bread'),
      inventory: localStorage.getItem('hd_inv'),
    }));
    await page.evaluate(() => openEditModal('bread'));
    await page.fill('#emName', `${editRecoveryBefore.name}恢复测试`);
    await page.fill('#emTg', String(editRecoveryBefore.target + 3));
    await page.click('#emSave');
    await page.waitForTimeout(120);
    const editRecoverySaved = await page.evaluate(() => ({
      historyCount: loadEditHistory().length,
      latestLabel: loadEditHistory()[0]?.label || '',
      editedName: im.bread.nameCN,
      editedTarget: gt('bread'),
      localOnlyKey: !EDIT_HISTORY_STORAGE.startsWith('hd_'),
      queuedForServer: Object.prototype.hasOwnProperty.call(_serverPending, EDIT_HISTORY_STORAGE),
    }));
    check("物品保存前自动创建本地恢复点", editRecoverySaved.historyCount === editRecoveryBefore.historyCount + 1 && editRecoverySaved.latestLabel.includes(editRecoveryBefore.name) && editRecoverySaved.editedName.endsWith('恢复测试') && editRecoverySaved.editedTarget === editRecoveryBefore.target + 3, JSON.stringify(editRecoverySaved));
    await page.click('.edit-history-panel .collapse-toggle');
    const editHistoryPanelState = await page.evaluate(() => ({
      expanded: document.querySelector('.edit-history-panel .collapse-toggle')?.getAttribute('aria-expanded'),
      unified: document.querySelector('.edit-history-panel .collapse-toggle')?.classList.contains('collapse-toggle'),
      bodyVisible: !document.querySelector('#editHistoryBody')?.hidden,
      localOnlyKey: !EDIT_HISTORY_STORAGE.startsWith('hd_'),
      queuedForServer: Object.prototype.hasOwnProperty.call(_serverPending, EDIT_HISTORY_STORAGE),
    }));
    check("修改恢复使用统一按钮且记录不进入服务器同步", editHistoryPanelState.expanded === 'true' && editHistoryPanelState.unified && editHistoryPanelState.bodyVisible && editHistoryPanelState.localOnlyKey && !editHistoryPanelState.queuedForServer, JSON.stringify(editHistoryPanelState));
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#editHistoryList .edit-history-entry .btn').first().click();
    await page.waitForTimeout(120);
    const editRecoveryRestored = await page.evaluate(async () => {
      const backup = await buildBackupData();
      return {
        name: im.bread.nameCN,
        target: gt('bread'),
        stock: gs('bread'),
        inventory: localStorage.getItem('hd_inv'),
        historyCount: loadEditHistory().length,
        backupVersion: backup.version,
        catalogIdVersion: backup.catalogIdVersion,
        backupHasHistory: Object.prototype.hasOwnProperty.call(backup, 'editHistory'),
      };
    });
    check("恢复物品编辑和目标时保持库存数量不变", editRecoveryRestored.name === editRecoveryBefore.name && editRecoveryRestored.target === editRecoveryBefore.target && editRecoveryRestored.stock === editRecoveryBefore.stock && editRecoveryRestored.inventory === editRecoveryBefore.inventory && editRecoveryRestored.historyCount === editRecoverySaved.historyCount + 1, JSON.stringify(editRecoveryRestored));
    check("修改恢复记录不进入 v4 备份结构", editRecoveryRestored.backupVersion === 4 && editRecoveryRestored.catalogIdVersion === 2 && !editRecoveryRestored.backupHasHistory, JSON.stringify(editRecoveryRestored));
    const editHistoryClearBefore = await page.evaluate(() => ({
      edits: localStorage.getItem('hd_edits'),
      inventory: localStorage.getItem('hd_inv'),
      name: im.bread.nameCN,
    }));
    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#editHistoryList .edit-history-clear');
    const editHistoryCleared = await page.evaluate(() => ({
      historyCount: loadEditHistory().length,
      edits: localStorage.getItem('hd_edits'),
      inventory: localStorage.getItem('hd_inv'),
      name: im.bread.nameCN,
    }));
    check("清空恢复记录不改动物品和库存", editHistoryCleared.historyCount === 0 && editHistoryCleared.edits === editHistoryClearBefore.edits && editHistoryCleared.inventory === editHistoryClearBefore.inventory && editHistoryCleared.name === editHistoryClearBefore.name, JSON.stringify(editHistoryCleared));
    await page.evaluate(() => setDataReviewFilter('all'));
    const userDataBeforeImage = await page.evaluate(() => ({
      edits: localStorage.getItem('hd_edits'),
      inventory: localStorage.getItem('hd_inv'),
    }));
    await page.evaluate(() => chooseItemImage('bread'));
    const imageInput = page.locator('input[type="file"][accept*="image/png"]');
    check("上传按钮只接受常见图片格式", await imageInput.count() === 1);
    await imageInput.setInputFiles({ name: 'bread.png', mimeType: 'image/png', buffer: TINY_PNG });
    await page.waitForFunction(() => hasCustomItemImage('bread'));
    const uploadedImageState = await page.evaluate(async (before) => {
      const backup = await buildBackupData();
      return {
        custom: hasCustomItemImage('bread'),
        source: itemImageSrc('bread').slice(0, 22),
        version: backup.version,
        backupHasImage: Boolean(backup.itemImages.bread?.dataUrl),
        editsUntouched: localStorage.getItem('hd_edits') === before.edits,
        inventoryUntouched: localStorage.getItem('hd_inv') === before.inventory,
        detailUsesUpload: document.querySelector('#dataReviewDetail img')?.src.startsWith('data:image/'),
      };
    }, userDataBeforeImage);
    check("用户图片保存在独立图片库并立即显示", uploadedImageState.custom && uploadedImageState.source.startsWith('data:image/') && uploadedImageState.detailUsesUpload, JSON.stringify(uploadedImageState));
    check("上传图片不改写物品编辑和库存", uploadedImageState.editsUntouched && uploadedImageState.inventoryUntouched, JSON.stringify(uploadedImageState));
    check("新备份使用 v4 并包含用户图片", uploadedImageState.version === 4 && uploadedImageState.backupHasImage, JSON.stringify(uploadedImageState));
    const embeddedImageMigration = await page.evaluate(async ({ embeddedImages, differentImage }) => {
      const beforeEdits = localStorage.getItem('hd_edits');
      const beforeInventory = localStorage.getItem('hd_inv');
      const record = (id, dataUrl) => ({ id, dataUrl, mimeType: dataUrl.startsWith('data:image/webp') ? 'image/webp' : 'image/png', width: 256, height: 256, updatedAt: '2026-07-18T00:00:00.000Z' });
      await HayDayItemImages.put(record('gold_voucher', embeddedImages.gold_voucher));
      await HayDayItemImages.put(record('peanuts', embeddedImages.peanuts));
      localStorage.removeItem(EMBEDDED_ITEM_IMAGE_MIGRATION_STORAGE);
      const removed = await migrateEmbeddedItemImages();
      const repeated = await migrateEmbeddedItemImages();
      await refreshItemImageCache();
      const backup = await buildBackupData();
      await HayDayItemImages.put(record('gold_voucher', differentImage));
      localStorage.removeItem(EMBEDDED_ITEM_IMAGE_MIGRATION_STORAGE);
      const unmatchedRemoved = await migrateEmbeddedItemImages();
      await refreshItemImageCache();
      const unmatchedKept = hasCustomItemImage('gold_voucher');
      await HayDayItemImages.remove('gold_voucher');
      await refreshItemImageCache();
      return {
        removed,
        repeated,
        unmatchedRemoved,
        unmatchedKept,
        goldCustom: hasCustomItemImage('gold_voucher'),
        peanutsCustom: hasCustomItemImage('peanuts'),
        goldBuiltIn: itemImageSrc('gold_voucher') === ICONS.gold_voucher,
        peanutsBuiltIn: itemImageSrc('peanuts') === ICONS.peanuts,
        breadKept: Boolean(backup.itemImages.bread),
        imageCount: Object.keys(backup.itemImages).length,
        editsUntouched: localStorage.getItem('hd_edits') === beforeEdits,
        inventoryUntouched: localStorage.getItem('hd_inv') === beforeInventory,
      };
    }, { embeddedImages: EMBEDDED_IMAGE_DATA_URLS, differentImage: `data:image/png;base64,${TINY_PNG.toString('base64')}` });
    check("测试上传图片迁入内置资源后仅清理对应两条用户图片", embeddedImageMigration.removed === 2 && embeddedImageMigration.repeated === 0 && !embeddedImageMigration.goldCustom && !embeddedImageMigration.peanutsCustom && embeddedImageMigration.goldBuiltIn && embeddedImageMigration.peanutsBuiltIn && embeddedImageMigration.breadKept && embeddedImageMigration.imageCount === 1, JSON.stringify(embeddedImageMigration));
    check("同一物品编号下内容不同的用户图片不会被迁移误删", embeddedImageMigration.unmatchedRemoved === 0 && embeddedImageMigration.unmatchedKept, JSON.stringify(embeddedImageMigration));
    check("清理测试图片不会修改物品编辑或库存", embeddedImageMigration.editsUntouched && embeddedImageMigration.inventoryUntouched, JSON.stringify(embeddedImageMigration));
    const failedEmbeddedImageMigration = await page.evaluate(async () => {
      const beforeEdits = localStorage.getItem('hd_edits');
      const beforeInventory = localStorage.getItem('hd_inv');
      const originalGetAll = HayDayItemImages.getAll;
      localStorage.removeItem(EMBEDDED_ITEM_IMAGE_MIGRATION_STORAGE);
      HayDayItemImages.getAll = () => Promise.reject(new Error('模拟图片库读取失败'));
      const result = await migrateEmbeddedItemImagesSafely();
      HayDayItemImages.getAll = originalGetAll;
      return {
        result,
        marker: localStorage.getItem(EMBEDDED_ITEM_IMAGE_MIGRATION_STORAGE),
        editsUntouched: localStorage.getItem('hd_edits') === beforeEdits,
        inventoryUntouched: localStorage.getItem('hd_inv') === beforeInventory,
      };
    });
    check("图片库迁移失败时继续启动并保留下次重试机会", failedEmbeddedImageMigration.result === 0 && failedEmbeddedImageMigration.marker === null && failedEmbeddedImageMigration.editsUntouched && failedEmbeddedImageMigration.inventoryUntouched, JSON.stringify(failedEmbeddedImageMigration));
    const staleImageState = await page.evaluate(async (tinyPng) => {
      const before = itemImageSrc('bread');
      const stale = await buildBackupData();
      stale.itemImages.bread.dataUrl = tinyPng;
      stale.itemImages.bread.updatedAt = '2000-01-01T00:00:00.000Z';
      const merged = await importBackupImages(stale);
      await refreshItemImageCache();
      return { merged, unchanged: itemImageSrc('bread') === before };
    }, `data:image/png;base64,${TINY_PNG.toString('base64')}`);
    check("旧备份图片不能覆盖较新的本地图片", staleImageState.merged === 0 && staleImageState.unchanged, JSON.stringify(staleImageState));
    const imageMergeState = await page.evaluate(async () => {
      const backup = await buildBackupData();
      await HayDayItemImages.remove('bread');
      await refreshItemImageCache();
      const removed = !hasCustomItemImage('bread');
      const merged = await importBackupImages(backup);
      await refreshItemImageCache();
      return { removed, merged, restored: hasCustomItemImage('bread') };
    });
    check("新版备份以合并方式恢复图片", imageMergeState.removed && imageMergeState.merged === 1 && imageMergeState.restored, JSON.stringify(imageMergeState));
    const failedBundleImport = await page.evaluate(async (tinyPng) => {
      const beforeImages = await HayDayItemImages.exportMap();
      const beforeEdits = localStorage.getItem('hd_edits');
      const beforeInventory = localStorage.getItem('hd_inv');
      const backup = await buildBackupData();
      backup.items = {};
      backup.itemImages.bread = {
        dataUrl: tinyPng,
        mimeType: 'image/png',
        width: 1,
        height: 1,
        updatedAt: '2099-01-01T00:00:00.000Z',
      };
      const originalRecordEditHistory = recordEditHistory;
      let message = '';
      recordEditHistory = () => false;
      try {
        await importBackupBundle(backup);
      } catch (error) {
        message = error.message;
      } finally {
        recordEditHistory = originalRecordEditHistory;
      }
      const afterImages = await HayDayItemImages.exportMap();
      return {
        failed: message.includes('恢复点'),
        imageRestored: afterImages.bread?.dataUrl === beforeImages.bread?.dataUrl && afterImages.bread?.updatedAt === beforeImages.bread?.updatedAt,
        editsRestored: localStorage.getItem('hd_edits') === beforeEdits,
        inventoryRestored: localStorage.getItem('hd_inv') === beforeInventory,
      };
    }, `data:image/png;base64,${TINY_PNG.toString('base64')}`);
    check("数据导入失败时同时回滚图片库和本地数据", failedBundleImport.failed && failedBundleImport.imageRestored && failedBundleImport.editsRestored && failedBundleImport.inventoryRestored, JSON.stringify(failedBundleImport));
    const failedDataCommit = await page.evaluate(async () => {
      const before = {
        edits:localStorage.getItem('hd_edits'),
        inventory:localStorage.getItem('hd_inv'),
        filterOrder:localStorage.getItem('hd_filter_order'),
        buildings:D.buildings.map((building) => building.id).join(','),
        history:localStorage.getItem(EDIT_HISTORY_STORAGE),
      };
      const backup = await buildBackupData();
      backup.filterOrder = [{st:'',bld:'net_maker'},{st:'',bld:'bakery'}];
      const originalSaveInventory = sv;
      let message = '';
      sv = () => {throw new Error('模拟库存保存失败');};
      try{importBackupData(backup);}catch(error){message=error.message;}finally{sv=originalSaveInventory;}
      return {
        failed:message.includes('模拟库存保存失败'),
        edits:localStorage.getItem('hd_edits')===before.edits,
        inventory:localStorage.getItem('hd_inv')===before.inventory,
        filterOrder:localStorage.getItem('hd_filter_order')===before.filterOrder,
        buildings:D.buildings.map((building) => building.id).join(',')===before.buildings,
        history:localStorage.getItem(EDIT_HISTORY_STORAGE)===before.history,
      };
    });
    check("本地写入中途失败时恢复库存、编辑、排序和恢复记录", failedDataCommit.failed && failedDataCommit.edits && failedDataCommit.inventory && failedDataCommit.filterOrder && failedDataCommit.buildings && failedDataCommit.history, JSON.stringify(failedDataCommit));
    await page.click('#dataReviewPanel .data-review-heading .btn');
    check("退出校对后恢复原库存界面", await page.evaluate(() => document.querySelector('#dataReviewPanel').hidden && !document.querySelector('#inventoryMainLayout').hidden));
    await page.click('.tab[data-tab="priority"]');

    const tileMetaTexts = await page.$$eval(".tile-meta", (els) => els.map((el) => el.textContent));
    check("物品 tile 显示需求数量", tileMetaTexts.some((text) => /需产?\d+个/.test(text)));

    const dragHeaders = await page.$$(".section-header[draggable='true']");
    check("分组标题可拖拽", dragHeaders.length >= 30);

    const productDrag = await page.evaluate(() => {
      const grid = Array.from(document.querySelectorAll(".item-grid"))
        .find((candidate) => candidate.querySelectorAll(".item-tile").length >= 2);
      if (!grid) return null;
      const ids = Array.from(grid.querySelectorAll(".item-tile")).slice(0, 2).map((tile) => tile.dataset.id);
      return { group: grid.dataset.grp, first: ids[0], second: ids[1] };
    });
    check("产品卡片可拖拽", productDrag !== null && (await page.$$(".item-tile[draggable='true']")).length >= 200);
    if (productDrag) {
      await page.locator(`[data-id="${productDrag.first}"]`).dragTo(page.locator(`[data-id="${productDrag.second}"]`));
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForTimeout(300);
      const persistedFirstTwo = await page.$$eval(`.item-grid[data-grp="${productDrag.group}"] .item-tile`,
        (tiles) => tiles.slice(0, 2).map((tile) => tile.dataset.id));
      check("产品拖动顺序刷新后保留", persistedFirstTwo[0] === productDrag.second && persistedFirstTwo[1] === productDrag.first,
        persistedFirstTwo.join(","));
    }

    const onfocusAttr = await page.$eval(".tile-input", (el) => el.getAttribute("onfocus"));
    check("输入框 onfocus 包含 select()", onfocusAttr && onfocusAttr.includes("select"));

    await page.fill("#searchInput", "小麦");
    check("搜索时显示结果数量", /^找到 \d+ 项$/.test(await page.textContent("#searchResult")));
    check("搜索时显示清除按钮", await page.locator("#searchClear").isVisible());
    await page.click("#searchClear");
    check("清除搜索恢复完整清单", (await page.inputValue("#searchInput")) === "" && (await page.$$(".item-tile")).length >= 200);

    const migrationState = await page.evaluate(() => {
      localStorage.removeItem("hd_migrate_peanut_milkshake");
      localStorage.removeItem("hd_migrate_fish_and_chips");
      localStorage.setItem("hd_edits", JSON.stringify({
        mod: {
          peanut_milkshake: { nameCN: "花生奶昔", bld: "milkshake_bar", t: 5100, ing: [{ i: "peanut", q: 1 }] },
          fish_and_chips: { nameCN: "旧名称", bld: "deep_fryer", t: 4560, ing: [{ i: "fish_fillet", q: 2 }] },
          cacao: { nameCN: "可�可", emoji: "??", t: 777, ing: [{ i: "milk", q: 8 }] },
        },
        add: [],
        del: [],
      }));
      const edits = loadEdits();
      return { peanut: edits.mod.peanut_milkshake, fish: edits.mod.fish_and_chips, cacao: edits.mod.cacao };
    });
    check("历史迁移保留人工时间和配方", migrationState.peanut.t === 5100 && migrationState.peanut.ing.length === 1 && migrationState.fish.t === 4560 && migrationState.fish.ing.length === 1, JSON.stringify(migrationState));
    check("历史迁移不覆盖人工名称和设备", migrationState.peanut.bld === "milkshake_bar" && migrationState.fish.bld === "deep_fryer" && migrationState.fish.nameCN === "旧名称", JSON.stringify(migrationState));
    check("异常历史名称或备用图标不会删除用户整份配方修改", migrationState.cacao?.nameCN === "可�可" && migrationState.cacao?.t === 777 && migrationState.cacao?.ing[0]?.q === 8, JSON.stringify(migrationState));

    const importState = await page.evaluate(() => {
      if(!S.wheat)S.wheat={n:0,tg:(im.wheat&&im.wheat.tg)||5};
      S.wheat.n=37;
      sv();
      const historyBefore = loadEditHistory().length;
      const restored = importBackupData({
        gtSilo: 12,
        gtBarn: 9,
        siloCap: 500,
        barnCap: 600,
        items: { custom_review_item: { n: 7, tg: 9 } },
        edits: {
          mod: {},
          add: [{ id: "custom_review_item", nameCN: "测试自定义物品", emoji: "box", bld: "bakery", ing: [{ i: "wheat", q: 1 }, { i: "wheat", q: 2 }], t: 1800, tg: 9, st: "barn" }],
          del: ["lavender"],
        },
      });
      const savedEdits = JSON.parse(localStorage.getItem("hd_edits"));
      return {
        restored,
        stock: gs("custom_review_item"),
        target: gt("custom_review_item"),
        ingredients: savedEdits.add[0].ing,
        emoji: savedEdits.add[0].emoji,
        deletions: savedEdits.del,
        historyBefore,
        historyAfter: loadEditHistory().length,
        preservedWheat: gs('wheat'),
      };
    });
    check("自定义物品备份完整恢复", importState.restored === 1 && importState.stock === 7 && importState.target === 9, JSON.stringify(importState));
    check("不完整备份不会清空未包含物品的库存", importState.preservedWheat === 37, JSON.stringify(importState));
    check("导入时规范重复原料和依赖删除", importState.ingredients.length === 1 && importState.ingredients[0].q === 3 && !importState.deletions.includes("lavender"), JSON.stringify(importState));
    check("导入旧备份时统一历史物品图标", importState.emoji === '📦', JSON.stringify(importState));
    const exportedEmojiState = await page.evaluate(async () => {
      const backup = await buildBackupData();
      const records = Object.values(backup.edits.mod || {}).concat(backup.edits.add || []);
      return {
        records: records.length,
        allBoxes: records.every((item) => item?.emoji === '📦'),
      };
    });
    check("重新导出的编辑数据全部使用箱子图标", exportedEmojiState.records > 0 && exportedEmojiState.allBoxes, JSON.stringify(exportedEmojiState));
    check("导入物品编辑前自动创建恢复点", importState.historyAfter === importState.historyBefore + 1, JSON.stringify(importState));
    check("导入旧版备份不会清空已有用户图片", await page.evaluate(() => hasCustomItemImage('bread')));
    const unsafeImportState = await page.evaluate(() => {
      const editsBefore = localStorage.getItem('hd_edits');
      let message = '';
      try{
        validateImportedBackup({
          items: {},
          edits: {
            mod: {},
            add: [{id:"custom_bad');alert(1)//",nameCN:'恶意物品',bld:'bakery',ing:[{i:'wheat',q:1}],t:1,tg:1,st:'barn'}],
            del: [],
          },
        });
      }catch(error){message=error.message;}
      return {rejected:message.includes('编号无效'),untouched:localStorage.getItem('hd_edits')===editsBefore};
    });
    check("导入会拒绝可注入页面的自定义物品编号", unsafeImportState.rejected && unsafeImportState.untouched, JSON.stringify(unsafeImportState));
    const legacyBackupValidation = await page.evaluate(() => {
      const checked = validateImportedBackup({
        items: {_v:1,_bc:450,wheat:{n:3,tg:5}},
        edits: {
          mod: {rose_oil:{nameCN:'历史重复精油',bld:'essential_oils_lab',ing:[{i:'ginger',q:5}],t:600,tg:3}},
          add: [],
          del: [],
        },
      });
      return {wheat:checked.items.wheat.n,metadata:checked.items._v,preservedRose:Object.prototype.hasOwnProperty.call(checked.edits.mod,'rose_oil')};
    });
    check("历史备份元数据和已失效精油记录可无损往返", legacyBackupValidation.wheat === 3 && legacyBackupValidation.metadata === 1 && legacyBackupValidation.preservedRose, JSON.stringify(legacyBackupValidation));
    const customItemEditState = await page.evaluate(() => {
      const edits = loadEdits();
      edits.mod.custom_review_item = {nameCN:'测试自定义物品（已修改）'};
      saveEdits(edits);
      applyEdits();
      return {name:im.custom_review_item?.nameCN,stock:gs('custom_review_item')};
    });
    check("导入的自定义物品后续编辑能够生效且保留库存", customItemEditState.name === '测试自定义物品（已修改）' && customItemEditState.stock === 7, JSON.stringify(customItemEditState));
    const deleteRecoveryBefore = await page.evaluate(() => ({
      historyCount: loadEditHistory().length,
      stock: gs('custom_review_item'),
      inventory: localStorage.getItem('hd_inv'),
    }));
    await page.evaluate(() => openEditModal('custom_review_item'));
    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#emDelete');
    await page.waitForTimeout(100);
    const deleteRecoverySaved = await page.evaluate(() => ({
      exists: Boolean(im.custom_review_item),
      historyCount: loadEditHistory().length,
      latestId: loadEditHistory()[0]?.id || '',
      latestLabel: loadEditHistory()[0]?.label || '',
      stock: gs('custom_review_item'),
      inventory: localStorage.getItem('hd_inv'),
    }));
    check("删除物品前自动创建恢复点", !deleteRecoverySaved.exists && deleteRecoverySaved.historyCount === deleteRecoveryBefore.historyCount + 1 && deleteRecoverySaved.latestLabel.includes('删除') && deleteRecoverySaved.stock === deleteRecoveryBefore.stock && deleteRecoverySaved.inventory === deleteRecoveryBefore.inventory, JSON.stringify(deleteRecoverySaved));
    page.once('dialog', (dialog) => dialog.accept());
    await page.evaluate((id) => restoreEditHistory(id), deleteRecoverySaved.latestId);
    await page.waitForTimeout(100);
    const deleteRecoveryRestored = await page.evaluate(() => ({
      exists: Boolean(im.custom_review_item),
      stock: gs('custom_review_item'),
      inventory: localStorage.getItem('hd_inv'),
    }));
    check("恢复已删除物品时保留原库存", deleteRecoveryRestored.exists && deleteRecoveryRestored.stock === deleteRecoveryBefore.stock && deleteRecoveryRestored.inventory === deleteRecoveryBefore.inventory, JSON.stringify(deleteRecoveryRestored));

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileFilterState = await page.evaluate(() => ({
      visibleChips: Array.from(document.querySelectorAll("#filterRow .chip")).filter((chip) => getComputedStyle(chip).display !== "none").length,
      hasOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      toggleText: document.querySelector(".mobile-filter-toggle")?.textContent,
      statColumns: getComputedStyle(document.querySelector('#statsRow')).gridTemplateColumns.split(' ').length,
      topActions: ['导出数据', '导入数据'].map((label) => {
        const button = document.querySelector(`button[aria-label="${label}"]`);
        const rect = button?.getBoundingClientRect();
        return { label: button?.getAttribute('aria-label'), width: rect?.width || 0, height: rect?.height || 0 };
      }),
    }));
    check("移动端默认收起设备筛选", mobileFilterState.visibleChips === 8 && mobileFilterState.toggleText === "展开", JSON.stringify(mobileFilterState));
    check("移动端没有横向溢出", !mobileFilterState.hasOverflow, JSON.stringify(mobileFilterState));
    check("移动端摘要更紧凑且顶部操作保持可点和可读", mobileFilterState.statColumns === 3 && mobileFilterState.topActions.every((action) => action.label && action.width >= 44 && action.height >= 44), JSON.stringify(mobileFilterState));
    await page.click(".mobile-filter-toggle");
    check("移动端可展开全部设备", (await page.locator("#filterRow .chip:visible").count()) > 30 && (await page.textContent(".mobile-filter-toggle")) === "收起");
    await page.click('.tab[data-tab="items"]');
    await page.click('#itemsList .items-review-entry button');
    const mobileReviewState = await page.evaluate(() => ({
      documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      layoutColumns: getComputedStyle(document.querySelector('.data-review-layout')).gridTemplateColumns.split(' ').length,
      searchWidth: document.querySelector('#dataReviewSearch').getBoundingClientRect().width,
      panelWidth: document.querySelector('#dataReviewPanel').getBoundingClientRect().width,
      detailVisible: document.querySelector('#dataReviewDetail').getBoundingClientRect().height > 0,
    }));
    check("移动端数据校对改为单栏且没有横向溢出", !mobileReviewState.documentOverflow && mobileReviewState.layoutColumns === 1 && mobileReviewState.searchWidth <= mobileReviewState.panelWidth && mobileReviewState.detailVisible, JSON.stringify(mobileReviewState));
    await page.click('#dataReviewPanel .data-review-heading .btn');

    await page.click('.app-view-tab[data-app-view="machine-flow"]');
    const mobileMachineFlow = await page.evaluate(() => ({
      documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      selectedTab: document.querySelector('.app-view-tab[aria-selected="true"]')?.dataset.appView,
      navWidths: Array.from(document.querySelectorAll('.app-view-tab')).map((tab) => tab.getBoundingClientRect().width),
      cardColumns: getComputedStyle(document.querySelector('.machine-flow-grid')).gridTemplateColumns.split(' ').length,
      firstCardWidth: document.querySelector('.machine-flow-card')?.getBoundingClientRect().width || 0,
      searchHeight: document.querySelector('#machineFlowSearch')?.getBoundingClientRect().height || 0,
      toggleHeight: document.querySelector('#machineFlowSourceToggle')?.getBoundingClientRect().height || 0,
    }));
    check("移动端设备动线保持单栏、无横向溢出且操作可触摸", !mobileMachineFlow.documentOverflow && mobileMachineFlow.selectedTab === 'machine-flow' && mobileMachineFlow.navWidths.every((width) => width >= 80) && mobileMachineFlow.cardColumns === 1 && mobileMachineFlow.firstCardWidth > 280 && mobileMachineFlow.searchHeight >= 40 && mobileMachineFlow.toggleHeight >= 40, JSON.stringify(mobileMachineFlow));

    await page.click('.app-view-tab[data-app-view="relations"]');
    const mobileRelationOverview = await page.evaluate(() => {
      relationGraphFit(false);
      const viewport = document.querySelector('#relationGraphViewport');
      const toolbar = document.querySelector('#relationCanvasToolbar');
      const viewportRect = viewport?.getBoundingClientRect();
      const toolbarRect = toolbar?.getBoundingClientRect();
      const controlsRect = document.querySelector('#relationToolsControls')?.getBoundingClientRect();
      const nodeTops = Array.from(document.querySelectorAll('.network-node')).map((node) => node.getBoundingClientRect().top);
      const buttonHeights = Array.from(document.querySelectorAll('#relationCanvasToolbar button')).map((button) => button.getBoundingClientRect().height);
      return {
        toolbarInsideControls: document.querySelector('#relationToolsControls')?.contains(toolbar),
        controlsBeforeGraph: Boolean(viewportRect && controlsRect && viewportRect.top >= controlsRect.bottom - 1 && viewportRect.top <= controlsRect.bottom + 3),
        toolbarFitsControls: Boolean(toolbarRect && controlsRect && toolbarRect.left >= controlsRect.left && toolbarRect.right <= controlsRect.right + 1),
        firstNodeTop: viewportRect && nodeTops.length ? Math.min(...nodeTops) - viewportRect.top : 0,
        minButtonHeight: buttonHeights.length ? Math.min(...buttonHeights) : 0,
        viewMode: _relationGraphView.mode,
        zoomLabel: document.querySelector('#relationZoomMode')?.textContent,
      };
    });
    check("移动端控制台紧接关系网且按钮易于触摸", mobileRelationOverview.toolbarInsideControls && mobileRelationOverview.controlsBeforeGraph && mobileRelationOverview.toolbarFitsControls && mobileRelationOverview.viewMode === 'overview' && mobileRelationOverview.zoomLabel === '缩放' && mobileRelationOverview.minButtonHeight >= 44 && mobileRelationOverview.firstNodeTop >= 0 && mobileRelationOverview.firstNodeTop <= 60, JSON.stringify(mobileRelationOverview));
    await page.fill('#relationsSearch', '蜂蜜吐司');
    await page.press('#relationsSearch', 'Enter');
    await page.click('#relationDemandTrigger');
    await page.click('#relationDemandRun');
    const mobileRelations = await page.evaluate(() => {
      const viewport = document.querySelector('#relationGraphViewport');
      const svg = document.querySelector('#relationsGraph');
      const selection = document.querySelector('#relationSelection');
      const before = _relationGraphView.scale;
      const viewportRect = viewport?.getBoundingClientRect();
      const activeRects = Array.from(document.querySelectorAll('.network-node.is-active')).map((node) => node.getBoundingClientRect());
      const chainFitsViewport = Boolean(viewportRect && activeRects.length && Math.min(...activeRects.map((rect) => rect.left)) >= viewportRect.left - 1 && Math.max(...activeRects.map((rect) => rect.right)) <= viewportRect.right + 1 && Math.min(...activeRects.map((rect) => rect.top)) >= viewportRect.top - 1 && Math.max(...activeRects.map((rect) => rect.bottom)) <= viewportRect.bottom + 1);
      relationGraphZoom(1.25);
      return {
        documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        viewportFits: Boolean(viewport && viewport.getBoundingClientRect().width <= document.documentElement.clientWidth),
        touchPanEnabled: getComputedStyle(viewport).touchAction === 'none',
        zoomChanged: _relationGraphView.scale > before,
        nodeCount: document.querySelectorAll('[data-network-node]').length,
        svgWidth: svg?.getBoundingClientRect().width,
        focusScale: before,
        viewMode: _relationGraphView.mode,
        zoomLabel: document.querySelector('#relationZoomMode')?.textContent,
        detail: selection?.textContent || '',
        graphBeforeDetail: viewport?.getBoundingClientRect().bottom <= selection?.getBoundingClientRect().top + 1,
        graphStartsInFirstScreen: viewport?.getBoundingClientRect().top < innerHeight,
        detailInFirstScreen: selection?.getBoundingClientRect().bottom <= innerHeight,
        demandPlannerFits: document.querySelector('#relationDemandPlanner')?.getBoundingClientRect().width <= document.documentElement.clientWidth,
        demandResultVisible: !document.querySelector('#relationDemandResult')?.hidden,
        demandControlsHeight: document.querySelector('#relationDemandRun')?.getBoundingClientRect().height || 0,
        chainFitsViewport,
      };
    });
    check("移动端全图不撑宽页面，并支持缩放与拖动", !mobileRelations.documentOverflow && mobileRelations.viewportFits && mobileRelations.touchPanEnabled && mobileRelations.zoomChanged && mobileRelations.nodeCount > 400, JSON.stringify(mobileRelations));
    check("移动端搜索自动缩放到完整链路并优先展示关系图", mobileRelations.focusScale > 0 && mobileRelations.focusScale <= 1 && mobileRelations.chainFitsViewport && mobileRelations.viewMode === 'focus' && mobileRelations.zoomLabel === '缩放' && mobileRelations.graphBeforeDetail && mobileRelations.graphStartsInFirstScreen && mobileRelations.detail.includes('配方：'), JSON.stringify(mobileRelations));
    check("移动端需求模拟不撑宽页面且操作按钮可点击", mobileRelations.demandPlannerFits && mobileRelations.demandResultVisible && mobileRelations.demandControlsHeight >= 40, JSON.stringify(mobileRelations));
    await page.setViewportSize({ width: 320, height: 700 });
    await page.evaluate(() => {
      window.dispatchEvent(new Event('resize'));
      relationGraphFit(false);
    });
    await page.waitForTimeout(320);
    const narrowMobileRelations = await page.evaluate(() => {
      const viewport = document.querySelector('#relationGraphViewport')?.getBoundingClientRect();
      const toolbar = document.querySelector('#relationCanvasToolbar')?.getBoundingClientRect();
      const controls = document.querySelector('#relationToolsControls')?.getBoundingClientRect();
      return {
        documentOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        toolbarFits: Boolean(controls && toolbar && toolbar.left >= controls.left && toolbar.right <= controls.right + 1),
        controlsFit: Boolean(viewport && controls && controls.width <= document.documentElement.clientWidth && viewport.width <= document.documentElement.clientWidth),
        minButtonHeight: Math.min(...Array.from(document.querySelectorAll('#relationCanvasToolbar button')).map((button) => button.getBoundingClientRect().height)),
      };
    });
    check("窄屏关系网控制台不撑宽页面且仍保持可触摸", !narrowMobileRelations.documentOverflow && narrowMobileRelations.toolbarFits && narrowMobileRelations.controlsFit && narrowMobileRelations.minButtonHeight >= 44, JSON.stringify(narrowMobileRelations));
    await page.setViewportSize({ width: 390, height: 844 });

    check("页面无 JS 异常", pageErrors.length === 0, pageErrors.join(" | "));
    check("控制台无错误", consoleErrors.length === 0, consoleErrors.join(" | "));

    await testPublicShowcaseDefaults(browser);
    await testSyncRetry(browser);
    await testAuditRegressions(browser);

    if (results.failed > 0) {
      await page.screenshot({ path: SNAPSHOT_PATH, fullPage: false });
      console.log(`\n  失败截图已保存: ${SNAPSHOT_PATH}`);
    }
  } finally {
    await browser.close();
  }
}

async function runAndReport() {
  try {
    await run();
  } catch (error) {
    check("测试运行", false, error.stack || error.message);
  }
  const total = results.passed + results.failed;
  console.log(`\n═══ ${results.failed === 0 ? "全部通过" : "有失败"} ═══`);
  console.log(`通过: ${results.passed}/${total}  失败: ${results.failed}/${total}`);
  return results;
}

if (require.main === module) {
  runAndReport().then(() => process.exit(results.failed > 0 ? 1 : 0));
}

module.exports = { runAndReport, results };
