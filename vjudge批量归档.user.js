// ==UserScript==
// @name         VJudge 一键批量归档（本地缓存并发版）
// @namespace    https://vjudge.net/
// @version      1.0
// @description  1.0：首次手动归档成功后保存参数，一键并发归档剩余题目；失败列表按题单顺序显示
// @match        https://vjudge.net/contest/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(() => {
    'use strict';

    if (window.__VJ_ARCHIVE_V4__) return;
    window.__VJ_ARCHIVE_V4__ = true;

    // ===== 可调整设置 =====
    const CONCURRENCY = 1;
    const REQUEST_INTERVAL = 2000;

    const nativeFetch = window.fetch.bind(window);

    let pageData = null;
    let savedCache = null;

    let captureLocked = false;
    let running = false;
    let paused = false;
    let stopped = false;

    let panel, status, progress, logs, summary;
    let failedBox, failedToggle;

    let results = [];
    let completed = 0;
    let total = 0;

    const sleep = ms =>
        new Promise(resolve => setTimeout(resolve, ms));

    // ===== 题单信息 =====

    function getContestData() {
        const match = location.pathname.match(/\/contest\/(\d+)/);
        const el = document.querySelector('textarea[name="dataJson"]');

        if (!match || !el) return null;

        try {
            const data = JSON.parse(el.value);

            if (!Array.isArray(data.problems)) return null;

            return {
                contestId: match[1],
                version: data.version,
                title: data.title || '',
                problems: data.problems.map(p => ({
                    num: String(p.num || ''),
                    title: p.title || '',
                    oj: p.oj || '',
                    probNum: p.probNum || ''
                })).filter(p => p.num)
            };
        } catch (e) {
            return null;
        }
    }

    // ===== 本地缓存 =====

    function cacheKey() {
        return `vj_archive_v4_${pageData.contestId}`;
    }

    function saveCache() {
        if (!pageData || !savedCache) return;

        try {
            localStorage.setItem(cacheKey(), JSON.stringify({
                contestId: pageData.contestId,
                version: pageData.version,
                title: pageData.title,
                problems: pageData.problems,
                params: savedCache.params,
                archived: savedCache.archived,
                firstNum: savedCache.firstNum,
                updatedAt: Date.now()
            }));
        } catch (e) {
            addLog('缓存保存失败：' + e.message);
        }
    }

    function loadCache() {
        try {
            const raw = localStorage.getItem(cacheKey());
            if (!raw) return null;

            const data = JSON.parse(raw);

            // 题单版本变化时，不使用旧参数
            if (data.contestId !== pageData.contestId) return null;
            if (data.version !== pageData.version) return null;
            if (!data.params || !data.params.bindingId) return null;

            return {
                params: data.params,
                archived: Array.isArray(data.archived)
                    ? data.archived
                    : [],
                firstNum: data.firstNum || ''
            };
        } catch (e) {
            return null;
        }
    }

    // ===== 界面 =====

    function addLog(message) {
        if (!logs) return;

        const item = document.createElement('div');
        item.textContent =
            `[${new Date().toLocaleTimeString()}] ${message}`;

        logs.appendChild(item);
        logs.scrollTop = logs.scrollHeight;
    }

    function makePanel() {
        if (document.getElementById('vj-archive-v4')) return;

        const style = document.createElement('style');
        style.textContent = `
          #vj-archive-v4 {
            position:fixed;
            right:20px;
            bottom:20px;
            width:370px;
            max-height:80vh;
            overflow:auto;
            z-index:999999;
            background:#fff;
            color:#222;
            border:1px solid #ccc;
            border-radius:10px;
            padding:14px;
            box-shadow:0 3px 18px #0003;
            font:14px/1.5 Arial;
          }
          #vj-archive-v4 button {
            padding:7px 12px;
            margin:5px 4px 5px 0;
            border:0;
            border-radius:5px;
            cursor:pointer;
          }
          #vj-archive-v4 .blue {
            background:#1677ff;
            color:white;
          }
          #vj-archive-v4 .green {
            background:#168447;
            color:white;
          }
          #vj-archive-v4 .gray {
            background:#eee;
            color:#222;
          }
          #vj-archive-v4 .red {
            color:#c62828;
          }
          #vj-archive-v4 .logs {
            max-height:140px;
            overflow:auto;
            font-size:12px;
            background:#fafafa;
            padding:6px;
          }
          #vj-archive-v4 .failed {
            display:none;
            background:#f6f6f6;
            padding:8px;
            border-radius:6px;
            max-height:200px;
            overflow:auto;
            overflow-wrap:anywhere;
          }
        `;

        document.head.appendChild(style);

        panel = document.createElement('div');
        panel.id = 'vj-archive-v4';

        panel.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center">
            <strong>VJudge 一键批量归档</strong>
            <button id="vj-fold" class="gray">收起</button>
          </div>

          <div id="vj-main">
            <p id="vj-status">正在读取题单...</p>
            <p id="vj-progress">等待开始</p>

            <button id="vj-one-click" class="green"
              style="display:none">
              一键归档剩余题目
            </button>

            <div>
              <button id="vj-pause" class="gray">暂停</button>
              <button id="vj-stop" class="gray">停止</button>
              <button id="vj-clear" class="gray">清除缓存</button>
            </div>

            <hr>

            <div id="vj-summary"></div>

            <button id="vj-failed-toggle" class="gray"
              style="display:none">
              展开失败题目
            </button>

            <div id="vj-failed" class="failed"></div>

            <hr>
            <strong>运行日志</strong>
            <div id="vj-logs" class="logs"></div>
          </div>
        `;

        document.body.appendChild(panel);

        status = panel.querySelector('#vj-status');
        progress = panel.querySelector('#vj-progress');
        summary = panel.querySelector('#vj-summary');
        failedBox = panel.querySelector('#vj-failed');
        failedToggle = panel.querySelector('#vj-failed-toggle');
        logs = panel.querySelector('#vj-logs');

        panel.querySelector('#vj-fold').onclick = () => {
            const main = panel.querySelector('#vj-main');
            main.style.display =
                main.style.display === 'none' ? '' : 'none';
        };

        panel.querySelector('#vj-one-click').onclick = () => {
            if (!savedCache || running) return;

            const params = new URLSearchParams(savedCache.params);
            startBatch('', params);
        };

        panel.querySelector('#vj-pause').onclick = () => {
            if (!running || stopped) return;

            paused = !paused;

            panel.querySelector('#vj-pause').textContent =
                paused ? '继续' : '暂停';

            status.textContent =
                paused ? '已暂停，等待当前请求完成...' : '继续归档中...';
        };

        panel.querySelector('#vj-stop').onclick = () => {
            if (!running) return;

            stopped = true;
            paused = false;

            status.textContent =
                '正在停止，已发出的请求会继续完成...';
        };

        panel.querySelector('#vj-clear').onclick = () => {
            if (!pageData) return;

            if (!confirm('确定清除当前题单的本地归档缓存吗？')) {
                return;
            }

            localStorage.removeItem(cacheKey());
            savedCache = null;
            captureLocked = false;

            panel.querySelector('#vj-one-click').style.display = 'none';

            status.textContent =
                '缓存已清除。下次需要手动成功 Archive 一道题。';

            addLog('当前题单缓存已清除。');
        };

        failedToggle.onclick = () => {
            const opening = failedBox.style.display === 'none';

            failedBox.style.display = opening ? 'block' : 'none';

            failedToggle.textContent =
                opening ? '折叠失败题目' : '展开失败题目';
        };
    }

    // ===== 请求参数解析 =====

    function getBodyParams(body) {
        if (body instanceof URLSearchParams) {
            return new URLSearchParams(body);
        }

        if (typeof body === 'string') {
            return new URLSearchParams(body);
        }

        if (body instanceof FormData) {
            const params = new URLSearchParams();

            for (const [key, value] of body.entries()) {
                if (typeof value === 'string') {
                    params.append(key, value);
                }
            }

            return params;
        }

        return null;
    }

    function getReason(json, raw, httpStatus) {
        const error = json?.error;
        const key = error?.i18nKey;

        const translations = {
            'submit.error.no_recent_submissions_found':
                '没有找到最近的提交记录。VJudge 可能尚未识别该 OJ 的提交记录。'
        };

        let reason = '';

        if (key && translations[key]) {
            reason = translations[key];
        } else if (error?.message) {
            reason = error.message;
        } else if (error?.msg) {
            reason = error.msg;
        } else if (error?.description) {
            reason = error.description;
        } else if (key) {
            reason = `服务器错误代码：${key}`;
        } else if (typeof error === 'string') {
            reason = error;
        } else if (json?.message || json?.msg) {
            reason = json.message || json.msg;
        } else {
            reason = '服务器未提供明确错误原因';
        }

        if (key && !translations[key]) {
            reason += `（${key}）`;
        }

        if (httpStatus) {
            reason += `；HTTP ${httpStatus}`;
        }

        if (raw) {
            reason += `；原始响应：${raw.slice(0, 500)}`;
        }

        return reason;
    }

    // ===== 进度与失败列表 =====

    function updateProgress() {
        const success = results.filter(x => x.success).length;
        const failed = results.length - success;

        progress.textContent =
            `已完成 ${completed}/${total} · 成功 ${success} · 失败 ${failed}`;

        summary.textContent =
            `并发数：${CONCURRENCY} | 成功：${success} | 失败：${failed}`;
    }

    function renderFailures() {
        // 并发请求按完成先后返回；展示前按题单原始顺序（A、B、C...）排序
        const order = new Map(
            pageData.problems.map((problem, index) => [problem.num, index])
        );

        const failed = results
            .filter(x => !x.success)
            .sort((a, b) =>
                (order.get(a.problem.num) ?? Number.MAX_SAFE_INTEGER) -
                (order.get(b.problem.num) ?? Number.MAX_SAFE_INTEGER)
            );

        failedBox.innerHTML = '';

        if (!failed.length) {
            failedToggle.style.display = 'none';
            return;
        }

        failedToggle.style.display = '';
        failedToggle.textContent = `展开失败题目 ${failed.length} 道`;

        failed.forEach(item => {
            const row = document.createElement('div');
            row.className = 'red';
            row.style.marginBottom = '12px';

            const title = document.createElement('strong');
            title.textContent =
                `${item.problem.num}. ${item.problem.title}`;

            const reason = document.createElement('div');
            reason.textContent = `失败原因：${item.reason}`;

            row.append(title, reason);
            failedBox.appendChild(row);
        });
    }

    async function waitIfPaused() {
        while (paused && !stopped) {
            await sleep(200);
        }

        return !stopped;
    }

    // ===== 单题归档 =====

    async function archiveOne(problem, contestId, params) {
        try {
            const body = new URLSearchParams(params);

            const response = await nativeFetch(
                `/contest/submit/${contestId}/${encodeURIComponent(problem.num)}`,
                {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'Content-Type':
                            'application/x-www-form-urlencoded; charset=UTF-8',
                        'X-Requested-With': 'XMLHttpRequest'
                    },
                    body: body.toString()
                }
            );

            const raw = await response.text();

            let json;

            try {
                json = JSON.parse(raw);
            } catch {
                throw new Error(
                    `响应不是有效 JSON；HTTP ${response.status}；原始响应：${raw.slice(0, 500)}`
                );
            }

            if (!response.ok || json.success !== true) {
                throw new Error(
                    getReason(json, raw, response.status)
                );
            }

            return {
                problem,
                success: true,
                reason: ''
            };

        } catch (error) {
            return {
                problem,
                success: false,
                reason: error.message || '请求异常'
            };
        }
    }

    // ===== 并发批量归档 =====

    async function startBatch(firstNum, params) {
        if (running) return;

        running = true;
        stopped = false;
        paused = false;

        const alreadyArchived = new Set(
            savedCache?.archived || []
        );

        if (firstNum) {
            alreadyArchived.add(firstNum);
        }

        const problems = pageData.problems.filter(
            p => !alreadyArchived.has(p.num)
        );

        total = problems.length;
        completed = 0;
        results = [];

        if (total === 0) {
            status.textContent = '所有题目都已经记录为归档成功。';
            summary.textContent = '没有需要处理的题目。';
            running = false;
            return;
        }

        status.textContent = `开始归档剩余 ${total} 道题。`;

        addLog(`开始处理 ${total} 道题，并发数 ${CONCURRENCY}。`);

        panel.querySelector('#vj-one-click').style.display = 'none';

        let nextIndex = 0;

        async function worker() {
            while (true) {
                if (!(await waitIfPaused())) return;
                if (stopped) return;

                const index = nextIndex++;

                if (index >= problems.length) return;

                const problem = problems[index];

                addLog(`开始：${problem.num} ${problem.title}`);

                const item = await archiveOne(
                    problem,
                    pageData.contestId,
                    params
                );

                results.push(item);
                completed++;

                if (item.success) {
                    addLog(`成功：${problem.num} ${problem.title}`);

                    if (savedCache) {
                        if (!savedCache.archived.includes(problem.num)) {
                            savedCache.archived.push(problem.num);
                        }

                        saveCache();
                    }
                } else {
                    addLog(`失败：${problem.num} ${item.reason}`);
                }

                updateProgress();

                if (REQUEST_INTERVAL > 0) {
                    await sleep(REQUEST_INTERVAL);
                }
            }
        }

        const workers = Array.from(
            { length: Math.min(CONCURRENCY, problems.length) },
            () => worker()
        );

        await Promise.all(workers);

        renderFailures();

        const success = results.filter(x => x.success).length;
        const failed = results.length - success;
        const unstarted = total - completed;

        if (stopped) {
            status.textContent =
                `已停止。还有 ${unstarted} 道题未处理。`;
        } else {
            status.textContent = '批量归档完成。';
        }

        summary.textContent =
            `成功 ${success} 道，失败 ${failed} 道，未处理 ${unstarted} 道。`;

        addLog(
            `任务结束：成功 ${success}，失败 ${failed}，未处理 ${unstarted}。`
        );

        running = false;

        // 失败题目没有写入 archived，下次可以继续重试
        if (savedCache) {
            panel.querySelector('#vj-one-click').style.display =
                pageData.problems.some(
                    p => !savedCache.archived.includes(p.num)
                ) ? '' : 'none';
        }
    }

    // ===== 捕获首次手动成功的 Archive 请求 =====

    async function onManualArchive(url, params, json) {
        if (captureLocked || running) return;

        const match = url.match(
            /\/contest\/submit\/(\d+)\/([^/?#]+)/
        );

        if (!match) return;

        const contestId = match[1];
        const firstNum = decodeURIComponent(match[2]);

        if (!pageData || contestId !== pageData.contestId) return;

        if (json?.success !== true) {
            status.textContent =
                `首次归档失败：${getReason(json, '', 200)}。未启动批量任务。`;

            addLog(`首次归档 ${firstNum} 失败。`);
            return;
        }

        const required = [
            'method',
            'open',
            'bindingId',
            'version'
        ];

        const missing = required.filter(k => !params.has(k));

        if (missing.length) {
            status.textContent =
                `首题成功，但请求缺少参数：${missing.join(', ')}。`;

            addLog('参数不完整，无法保存缓存。');
            return;
        }

        if (params.get('method') !== '2') {
            status.textContent = '检测到的不是 Archive 请求。';
            return;
        }

        if (params.get('version') !== pageData.version) {
            status.textContent = '请求版本与当前题单版本不一致。';
            return;
        }

        captureLocked = true;

        savedCache = {
            params: Object.fromEntries(params.entries()),
            archived: [firstNum],
            firstNum
        };

        saveCache();

        addLog(`首次归档成功：${firstNum}`);
        addLog('题单信息及请求参数已保存到本地浏览器。');

        await startBatch(firstNum, params);
    }

    // ===== 监听 Fetch（同时支持 fetch(url, options) 和 fetch(new Request(...))）=====

    window.fetch = function (input, init) {
        const isRequest = input instanceof Request;
        const requestUrl = isRequest ? input.url : String(input);
        const method = String(
            init?.method || (isRequest ? input.method : 'GET')
        ).toUpperCase();

        // init.body 优先；若没有覆盖 body，则从 Request.clone() 读取，
        // 不能直接读取原 Request，否则会消耗页面本身的请求体。
        let bodyPromise = Promise.resolve(null);

        if (method === 'POST') {
            if (init && init.body != null) {
                bodyPromise = Promise.resolve(getBodyParams(init.body));
            } else if (isRequest && input.body !== null) {
                bodyPromise = input.clone().text()
                    .then(text => getBodyParams(text))
                    .catch(() => null);
            }
        }

        const promise = nativeFetch(input, init);

        if (
            method === 'POST' &&
            /\/contest\/submit\/\d+\/[^/?#]+/.test(requestUrl)
        ) {
            Promise.all([
                bodyPromise,
                promise.then(response => response.clone().json())
            ]).then(([params, json]) => {
                if (params) onManualArchive(requestUrl, params, json);
            }).catch(() => {});
        }

        return promise;
    };

    // ===== 监听 XMLHttpRequest / jQuery AJAX =====

    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__vjArchiveUrl = new URL(url, location.href).href;
        this.__vjArchiveMethod = String(method).toUpperCase();

        return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (body) {
        const url = this.__vjArchiveUrl || '';
        const method = this.__vjArchiveMethod || '';

        const params =
            method === 'POST'
                ? getBodyParams(body)
                : null;

        if (
            params &&
            /\/contest\/submit\/\d+\/[^/?#]+/.test(url)
        ) {
            this.addEventListener('load', () => {
                try {
                    const json = JSON.parse(this.responseText);
                    onManualArchive(url, params, json);
                } catch {}
            }, { once: true });
        }

        return originalSend.call(this, body);
    };

    // ===== 初始化 =====

    function initialize() {
        makePanel();

        pageData = getContestData();

        if (!pageData) {
            status.textContent =
                '读取题单失败，请确认当前是 VJudge 团队题单页面。';
            return;
        }

        savedCache = loadCache();

        if (savedCache) {
            captureLocked = true;

            const archivedCount = savedCache.archived.length;
            const remaining = pageData.problems.filter(
                p => !savedCache.archived.includes(p.num)
            ).length;

            status.textContent =
                `已识别缓存题单：${pageData.title || pageData.contestId}`;

            summary.textContent =
                `共 ${pageData.problems.length} 道题 · 已归档记录 ${archivedCount} 道 · 剩余 ${remaining} 道`;

            addLog('发现匹配的本地缓存。');
            addLog('已恢复 Archive 请求参数。');

            if (remaining > 0) {
                panel.querySelector('#vj-one-click').style.display = '';
            } else {
                status.textContent = '这份题单的所有题目都已记录为归档成功。';
            }
        } else {
            status.textContent =
                `已读取 ${pageData.problems.length} 道题。请先手动成功 Archive 一道题。`;

            addLog(`题单读取成功，共 ${pageData.problems.length} 道题。`);
            addLog('尚无可用缓存，等待首次手动归档成功。');
        }

        addLog(`并发数：${CONCURRENCY}`);
    }

    if (document.readyState === 'loading') {
        document.addEventListener(
            'DOMContentLoaded',
            initialize,
            { once: true }
        );
    } else {
        initialize();
    }

})();