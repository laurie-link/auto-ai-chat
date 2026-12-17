/* global chrome */
(function () {
  if (globalThis.__CHATGPT_AI_AUTOCHAT_LOADED) return;
  globalThis.__CHATGPT_AI_AUTOCHAT_LOADED = true;

  const HOSTS = ["chatgpt.com", "www.chatgpt.com", "chat.openai.com"];

  let questionRunLock = Promise.resolve();
  let activeQuestion = null;

  class ChatGPTStageError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  function checkCancelled() {
    if (activeQuestion?.cancelled) {
      throw new ChatGPTStageError("CHATGPT_CANCELLED", "采集已停止");
    }
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function withQuestionLock(fn) {
    const run = questionRunLock.then(fn);
    questionRunLock = run.catch(() => {});
    return run;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /**
   * @param {"info"|"warn"|"error"} level
   * @param {string} message
   * @param {unknown} [detail]
   */
  function trace(level, message, detail) {
    let detailStr;
    if (detail !== undefined) {
      try {
        detailStr = typeof detail === "string" ? detail : JSON.stringify(detail);
      } catch {
        detailStr = String(detail);
      }
    }
    const payload = {
      type: "DEBUG_LOG",
      level,
      source: "chatgpt-content",
      message,
      ...(detailStr !== undefined ? { detail: detailStr } : {}),
    };
    chrome.runtime.sendMessage(payload).catch(() => {});
    const line = `[chatgpt-content] ${message}${detailStr ? ` ${detailStr}` : ""}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  function isChatGPTPage() {
    return HOSTS.includes(location.hostname);
  }

  /**
   * @param {() => Element | null} fn
   */
  async function waitFor(fn, timeoutMs, intervalMs, code, message) {
    const start = Date.now();
    do {
      checkCancelled();
      const el = fn();
      if (el) return el;
      if (Date.now() - start >= timeoutMs) break;
      await sleep(intervalMs);
    } while (true);
    throw new ChatGPTStageError(code, message);
  }

  /**
   * @param {() => boolean | Promise<boolean>} fn
   */
  async function waitUntil(fn, timeoutMs = 180000, intervalMs = 300) {
    const start = Date.now();
    do {
      checkCancelled();
      if (await fn()) return;
      if (Date.now() - start >= timeoutMs) break;
      await sleep(intervalMs);
    } while (true);
    throw new Error("等待条件超时");
  }

  /**
   * 是否可见（排除 display:none / 零尺寸），避免命中隐藏 textarea 等。
   * @param {Element} el
   */
  function isVisible(el) {
    if (!(el instanceof HTMLElement)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none") return false;
    return true;
  }

  /**
   * 取**最后一个可见**的匹配元素。
   *
   * 从对话页点「New chat」时，ChatGPT 不会卸载旧对话：旧 `main` / 旧 composer 会以
   * 0×0 的尺寸留在 DOM 里，新视图挂在**后面**。`querySelector` 只返回文档序第一个，
   * 于是永远命中那个已废弃的隐藏节点，表现为「找不到输入框 / 发送按钮超时」。
   *
   * @param {string} selector
   * @param {ParentNode} [scope]
   * @returns {HTMLElement | null}
   */
  function lastVisible(selector, scope = document) {
    const all = scope.querySelectorAll(selector);
    for (let i = all.length - 1; i >= 0; i--) {
      const el = all[i];
      if (el instanceof HTMLElement && isVisible(el)) return el;
    }
    return null;
  }

  const NEW_CHAT_LABELS = new Set([
    "new chat", "start a new chat", "新聊天", "新对话", "新会话",
    "新建聊天", "新建对话", "新建会话", "新增聊天", "新增對話", "新增會話",
  ]);

  function findNewChatButton() {
    const explicit = lastVisible(
      '[data-testid="create-new-chat-button"], [data-testid="sidebar-new-chat"], [data-testid="new-chat-button"]'
    );
    if (explicit && !isDisabled(explicit)) return explicit;

    for (const el of document.querySelectorAll("button, a, [role=\"button\"]")) {
      if (!isVisible(el) || isDisabled(el)) continue;
      // Some compact layouts expose only a tooltip/title, others an accessibility label.
      const names = [el.getAttribute("aria-label"), el.getAttribute("title"), el.textContent];
      if (names.some((name) => NEW_CHAT_LABELS.has(String(name || "").replace(/\s+/g, " ").trim().toLowerCase()))) {
        return el;
      }
    }
    // A generic first sidebar button may be Search, Images, or a project: don't click it.
    return null;
  }

  function emptyHomeEditor() {
    if (location.pathname !== "/" || countAssistantMessages() > 0 || countUserMessages() > 0) return null;
    return findPromptEditor();
  }

  function waitForPromptEditor(findEditor = findPromptEditor) {
    return waitFor(
      findEditor, 28000, 200, "CHATGPT_COMPOSER_TIMEOUT",
      "等待元素超时：找不到 ChatGPT 输入框。请打开已登录的普通聊天首页并保持前台。",
    );
  }

  async function startNewChat() {
    trace("info", "startNewChat: 等候首页输入框或新建对话入口");
    if (location.pathname === "/") {
      // On the homepage the composer often mounts after the navigation controls.
      // Keep waiting for it; don't switch permanently to looking for a button.
      if (countAssistantMessages() === 0 && countUserMessages() === 0) {
        return waitForPromptEditor(emptyHomeEditor);
      }
    }

    const next = await waitFor(() => {
      const editor = emptyHomeEditor();
      if (editor) return { editor };
      const button = findNewChatButton();
      return button ? { button } : null;
    }, 22000, 250, "CHATGPT_NEW_CHAT_TIMEOUT",
    "等待元素超时：找不到 ChatGPT 新建对话入口。请回到普通聊天首页再试。");
    if (next.editor) return next.editor;

    trace("info", "startNewChat: 点击已识别的新建对话入口");
    checkCancelled();
    next.button.click();
    return waitForPromptEditor(emptyHomeEditor);
  }

  /**
   * @param {HTMLElement} el
   * @returns {string}
   */
  function getPromptText(el) {
    if (el instanceof HTMLTextAreaElement) return (el.value || "").trim();
    return (el.innerText || el.textContent || "").trim();
  }

  async function waitForGenerationEnd(maxMs = 180000) {
    if (!isGenerating()) {
      await sleep(200);
      return;
    }
    await waitUntil(() => !isGenerating(), maxMs, 400);
    await sleep(400);
  }

  /**
   * 主输入区。2026 版没有 `#prompt-textarea` 了：输入框是
   * `form[data-chatgpt-composer]` 内一个无 id 的 `div.ProseMirror[contenteditable][role=textbox]`。
   * 回退：name / 主区域可见 textarea / 可见 contenteditable textbox（仍用结构，不用文案）。
   *
   * @returns {HTMLElement | null}
   */
  function findPromptEditor() {
    const byComposer = lastVisible(
      "form[data-chatgpt-composer] [contenteditable=\"true\"][role=\"textbox\"], " +
        "[contenteditable=\"true\"][role=\"textbox\"].ProseMirror, " +
        "form[data-chatgpt-composer] .ProseMirror[contenteditable=\"true\"], " +
        "form[data-chatgpt-composer] [contenteditable=\"plaintext-only\"], " +
        "form[data-chatgpt-composer] textarea"
    );
    if (byComposer) return byComposer;

    const byId = lastVisible("#prompt-textarea");
    if (byId && (byId instanceof HTMLTextAreaElement || byId.isContentEditable)) return byId;

    const byName = lastVisible('textarea[name="prompt-textarea"]');
    if (byName) return byName;

    const main = lastVisible("main");
    if (main) {
      const tas = /** @type {HTMLTextAreaElement[]} */ ([...main.querySelectorAll("textarea")]);
      let best = /** @type {HTMLTextAreaElement | null} */ (null);
      let bestArea = 0;
      for (const ta of tas) {
        if (!isVisible(ta)) continue;
        const r = ta.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea) {
          bestArea = area;
          best = ta;
        }
      }
      if (best) return best;

      const editables = /** @type {HTMLElement[]} */ (
        [...main.querySelectorAll('[role="textbox"][contenteditable="true"], .ProseMirror[contenteditable="true"]')]
      );
      for (let i = editables.length - 1; i >= 0; i--) {
        const el = editables[i];
        if (isVisible(el) && el.getBoundingClientRect().width > 40) return el;
      }
    }

    const pm = lastVisible(
      'div[contenteditable="true"][role="textbox"], .ProseMirror[contenteditable="true"]'
    );
    if (pm && pm.getBoundingClientRect().width > 40) return pm;

    return null;
  }

  /**
   * @param {HTMLElement} el
   * @param {string} text
   */
  async function setPromptText(el, text) {
    el.focus();
    await sleep(80);

    if (el instanceof HTMLTextAreaElement) {
      // Update the real textarea value before notifying controlled-input listeners.
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (nativeSetter) nativeSetter.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    if (el.isContentEditable) {
      let inserted = false;
      try {
        const selection = window.getSelection();
        if (selection && document.activeElement === el) {
          const contents = document.createRange();
          contents.selectNodeContents(el);
          selection.removeAllRanges();
          selection.addRange(contents);
          inserted = document.execCommand("insertText", false, text);
        }
      } catch (_) {
        /* Fall back to the editor node only, not a document-wide selection. */
      }
      if (!inserted && getPromptText(el) !== text) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      }
      return;
    }

    el.textContent = "";
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
    el.textContent = text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
  }

  const COMPOSER_REGION = '[data-chatgpt-composer], [data-testid="composer"], [data-testid="composer-root"], #composer, #prompt-textarea-container';
  const SEND_NAMES = new Set([
    "send", "send message", "send prompt", "send question", "send now", "submit", "submit prompt",
    "发送", "发送消息", "发送讯息", "发送提示", "发送提示词", "发送问题", "提交提示",
    "傳送", "傳送訊息", "傳送提示", "發送", "發送訊息", "發送提示", "發送提示詞",
    "送出", "送出訊息", "送出提示",
  ]);
  const NOT_A_SEND_ACTION = /\b(?:stop|cancel|voice|dictat\w*|microphone|record\w*|attach\w*|upload\w*)\b|停止|暂停|取消|语音|語音|听写|聽寫|麦克风|麥克風|錄音|录音|附件|上传|上傳/i;

  function normalizeControlName(value) {
    return String(value || "").replace(/\s+/g, " ").trim()
      .replace(/\s*[（(](?:enter|return|↵|回车|回車)[）)]\s*$/i, "")
      .replace(/[：:。.]$/, "").toLowerCase();
  }

  function readActionNames(control) {
    const get = (attr) => control.getAttribute(attr);
    const referenced = (get("aria-labelledby") || "").split(/\s+/).filter(Boolean)
      .map((id) => document.getElementById?.(id)?.textContent || "").join(" ");
    return [get("aria-label"), get("title"), get("data-tooltip-content"), referenced, control.textContent]
      .map(normalizeControlName).filter(Boolean);
  }

  function findSendButton(editor) {
    const form = editor.closest("form");
    const composer = editor.closest(COMPOSER_REGION);
    const scopes = [...new Set([composer, form].filter(Boolean))];
    // Some ChatGPT layouts put the composer action in a sibling toolbar, not
    // inside the form. Try only nearby ancestors; never scan the whole page.
    let parent = (composer || form || editor).parentElement;
    for (let i = 0; parent && i < 3 && !parent.matches("main, body, html, [role=main]"); i++) {
      scopes.push(parent);
      parent = parent.parentElement;
    }

    for (const scope of new Set(scopes)) {
      const candidates = new Set([
        ...scope.querySelectorAll('[data-testid="send-button"], [data-testid="composer-send-button"], #composer-submit-button'),
        ...scope.querySelectorAll('[data-testid="send-button"]'),
        ...scope.querySelectorAll('button[type="submit"]'),
        ...scope.querySelectorAll('button, [role="button"], input[type="submit"]'),
      ]);
      let best = [];
      let priority = 0;
      for (const node of candidates) {
        if (!isVisible(node) || node.closest('[aria-hidden="true"], [inert]')) continue;
        const associatedForm = node.form || node.closest("form");
        if (form && associatedForm && associatedForm !== form) continue;
        const testid = node.getAttribute("data-testid");
        const names = readActionNames(node);
        if (NOT_A_SEND_ACTION.test([testid, ...names].join(" "))) continue;
        const semantic = names.some(name => SEND_NAMES.has(name));
        let score = 0;
        let method;
        if (testid === "send-button" || testid === "composer-send-button") {
          score = 3;
          method = "composer-testid";
        } else if (semantic) {
          score = 2;
          method = "composer-label";
        } else if (form && (associatedForm === form || scope === form) &&
                   node.getAttribute("type") === "submit") {
          score = 1;
          method = "compose-form-submit";
        }
        if (!score || score < priority) continue;
        if (score > priority) {
          best = [];
          priority = score;
        }
        best.push({ node, method });
      }
      if (best.length === 1) return best[0];
      if (best.length > 1) return null;
    }
    return null;
  }

  function isDisabled(el) {
    return el.hasAttribute("disabled") || el.matches(":disabled") ||
      el.getAttribute("aria-disabled") === "true" || getComputedStyle(el).pointerEvents === "none";
  }

  function enterIsDeclared(editor) {
    return String(editor.getAttribute("aria-keyshortcuts") || "").toLowerCase()
      .split(/\s+/).includes("enter");
  }

  function pressEnter(el) {
    el.focus();
    el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true,
    }));
  }

  function comparableDraft(value) {
    return String(value || "").replace(/[\s\u00a0]+/g, " ").trim();
  }

  /**
   * 「停止」按钮的 aria-label 随界面语言变化，用子串匹配。注意**不能**用 `\b`：
   * JS 的 `\b` 只认 ASCII 单词字符，`/^停止\b/` 在「停止」这种纯非 ASCII 文案上永不成立。
   */
  const STOP_LABEL_RE = /stop|cancel|停止|中止|终止|中断|정지|중지|やめる/i;

  /**
   * 生成中 composer 主操作位是 `aria-label="Stop"`（中文界面「停止」）的 `type=button`，
   * 空闲时该位置是 `aria-label="Send"` 的 `type=submit`。
   *
   * 只认 aria-label，**不要**按 class 结构兜底：`size-token-button-composer` 是主操作位的
   * 通用类，输入框为空时的「Start Voice」也带这个类，会被误判成「正在生成」而永久卡死。
   *
   * @returns {HTMLElement | null}
   */
  function findStopButton() {
    const legacy = lastVisible('[data-testid="stop-button"]');
    if (legacy) return legacy;

    const form = lastVisible("form[data-chatgpt-composer]");
    const scope = form || document;
    for (const btn of scope.querySelectorAll("button")) {
      if (!(btn instanceof HTMLElement) || !isVisible(btn)) continue;
      const label = (btn.getAttribute("aria-label") || "").trim();
      if (label && STOP_LABEL_RE.test(label)) return btn;
    }
    return null;
  }

  /**
   * 生成中：composer 的发送按钮被「停止」按钮取代（两者同一位置、同样式）。
   */
  function isGenerating() {
    return findStopButton() !== null;
  }

  /**
   * @returns {HTMLElement | null}
   */
  function findConversationRoot() {
    return (
      lastVisible("main") ||
      lastVisible('[role="presentation"]') ||
      document.body
    );
  }

  /**
   * 助手消息节点。2026 版移除了 `data-message-author-role`，改为在助手正文根节点上
   * 标 `data-markdown-text-style="assistant-message"`（用户消息是 user-message）。
   * 两个属性只会存在其一，故优先取旧版，避免将来同页并存时重复计数。
   *
   * @returns {HTMLElement[]}
   */
  function assistantMessageNodes() {
    const pick = (sel) =>
      /** @type {HTMLElement[]} */ (
        [...document.querySelectorAll(sel)].filter(
          (el) => el instanceof HTMLElement && isVisible(el)
        )
      );
    // 只算可见节点：刚新建对话时旧对话仍以 0×0 挂在 DOM 里，算进去会让
    // 「本轮是否已产出新回复」的基线从 0 变成 1，从而把旧答案当成本轮结果。
    const legacy = pick('[data-message-author-role="assistant"]');
    if (legacy.length) return legacy;
    return pick('[data-markdown-text-style="assistant-message"]');
  }

  /**
   * @returns {HTMLElement[]}
   */
  function collectAssistantRoots() {
    const nodes = assistantMessageNodes();
    if (nodes.length) {
      return [nodes[nodes.length - 1]];
    }
    return [];
  }

  /**
   * 已出现的助手消息条数（用于判断本轮是否已产出新回复）。
   */
  function countAssistantMessages() {
    return assistantMessageNodes().length;
  }

  function countUserMessages() {
    const legacy = [...document.querySelectorAll('[data-message-author-role="user"]')].filter(isVisible);
    if (legacy.length) return legacy.length;
    return [...document.querySelectorAll('[data-markdown-text-style="user-message"]')].filter(isVisible).length;
  }

  /**
   * 将最后一条助手消息滚入视口，避免虚拟列表/懒渲染导致 innerText 偏短。
   * @param {HTMLElement | null} assistantRoot
   */
  async function waitForPageReady() {
    await waitFor(
      () => document.readyState !== "loading", 10000, 100, "CHATGPT_PAGE_TIMEOUT",
      "等待元素超时：ChatGPT 页面尚未就绪。",
    );
    // DOM readiness is not SPA readiness; the editor wait below checks that separately.
  }

  /**
   * 消息滚动容器不再是 `main`（2026 版 `main` 本身不滚动），改为就近找可滚动的祖先。
   * @param {HTMLElement} el
   * @returns {HTMLElement | null}
   */
  function findScrollContainer(el) {
    let node = el.parentElement;
    while (node && node !== document.body) {
      const st = getComputedStyle(node);
      if (/(auto|scroll)/.test(st.overflowY) && node.scrollHeight > node.clientHeight + 4) {
        return node;
      }
      node = node.parentElement;
    }
    return lastVisible("main");
  }

  function scrollAssistantIntoView(assistantRoot) {
    if (!assistantRoot) return;
    try {
      assistantRoot.scrollIntoView({ block: "end", behavior: "instant" });
    } catch (_) {
      try {
        assistantRoot.scrollIntoView(false);
      } catch (_) {}
    }
    const scroller = findScrollContainer(assistantRoot);
    if (scroller) {
      try {
        scroller.scrollTop = scroller.scrollHeight;
      } catch (_) {}
    }
  }

  /**
   * 助手正文根节点：2026 版是 `[data-markdown-text-style="assistant-message"]`
   * （旧的 `div.markdown.prose` 已不存在）。同时把自身算进来，因为
   * collectAssistantRoots 返回的就是正文根节点本身。
   *
   * @param {HTMLElement | null} assistantRoot
   * @returns {HTMLElement[]}
   */
  function collectMarkdownRoots(assistantRoot) {
    if (!assistantRoot) return [];
    const sel =
      '[data-markdown-text-style="assistant-message"], div.markdown.prose, div.markdown, .markdown.prose';
    const found = /** @type {HTMLElement[]} */ ([]);
    if (assistantRoot.matches(sel)) found.push(assistantRoot);
    for (const el of assistantRoot.querySelectorAll(sel)) {
      found.push(/** @type {HTMLElement} */ (el));
    }
    return found.filter((el) => !found.some((other) => other !== el && other.contains(el)));
  }

  /**
   * 优先从正文根节点取字。勿只用 querySelector 取「第一个」markdown：
   * 带搜索/多段结构时首块常为 Short answer 摘要，会误判为全文并截断。
   * @param {HTMLElement | null} assistantRoot
   */
  function extractAssistantMessageText(assistantRoot) {
    if (!assistantRoot) return "";

    const mdFn = globalThis.aiAutoChatHtmlToMarkdown;
    const blocks = collectMarkdownRoots(assistantRoot);
    if (blocks.length > 0 && typeof mdFn === "function") {
      const merged = blocks
        .map((el) => mdFn(el))
        .filter(Boolean)
        .join("\n\n")
        .trim();
      if (merged.length > 40) return merged;
    }
    if (blocks.length > 0) {
      const merged = blocks
        .map((el) => (el.innerText || "").replace(/\s+\n/g, "\n").trim())
        .filter(Boolean)
        .join("\n\n")
        .trim();
      if (merged.length > 40) return merged;
    }

    const proseSelectors = [
      '[data-markdown-text-style="assistant-message"]',
      '[class*="markdown"]',
      ".prose",
      '[class*="prose"]',
      "article",
    ];
    let best = "";
    for (const sel of proseSelectors) {
      try {
        assistantRoot.querySelectorAll(sel).forEach((el) => {
          if (!(el instanceof HTMLElement)) return;
          const t = (el.innerText || "").replace(/\s+\n/g, "\n").trim();
          if (t.length > best.length) best = t;
        });
      } catch (_) {
        /* ignore invalid selector */
      }
    }
    if (best.length >= 120) return best;

    const clone = /** @type {HTMLElement} */ (assistantRoot.cloneNode(true));
    clone
      .querySelectorAll(
        [
          "button",
          '[role="button"]',
          "aside",
          "nav",
          '[data-testid="stop-button"]',
          '[data-testid="copy-button"]',
          '[class*="SearchResult"]',
          '[class*="search-result"]',
          '[class*="web-result"]',
          '[class*="citation-card"]',
          '[class*="shopping"]',
          '[class*="product"]',
        ].join(", ")
      )
      .forEach((n) => n.remove());
    const fallback = (clone.innerText || "").replace(/\s+\n/g, "\n").trim();
    return best.length > fallback.length ? best : fallback;
  }

  /**
   * @param {HTMLElement} root
   */
  function extractCitationsFrom(root) {
    /** @type {string[]} */
    const out = [];
    const seen = new Set();
    root.querySelectorAll('a[href^="http"]').forEach((a) => {
      const href = a.href;
      if (!href || seen.has(href)) return;
      seen.add(href);
      out.push(href);
    });
    return out;
  }

  /**
   * @param {number} baselineAssistantCount
   */
  function getAnswerSnapshot(baselineAssistantCount) {
    const root = /** @type {HTMLElement} */ (findConversationRoot());
    const nodes = collectAssistantRoots();
    const last =
      nodes.length > 0 ? /** @type {HTMLElement} */ (nodes[nodes.length - 1]) : null;
    scrollAssistantIntoView(last);
    const assistantCount = countAssistantMessages();
    const text = extractAssistantMessageText(last) || (root.innerText || "").trim();
    return {
      ok: true,
      generating: isGenerating(),
      assistantCount,
      baselineAssistantCount,
      text,
      pageUrl: location.href,
    };
  }

  /**
   * @param {number} baselineAssistantCount
   */
  function finalizeAnswer(baselineAssistantCount) {
    const root = /** @type {HTMLElement} */ (findConversationRoot());
    const nodes = collectAssistantRoots();
    const last =
      nodes.length > 0 ? /** @type {HTMLElement} */ (nodes[nodes.length - 1]) : root;
    scrollAssistantIntoView(last);
    const text = extractAssistantMessageText(last) || (last.innerText || "").trim();
    const citations = extractCitationsFrom(last || root);
    return {
      ok: true,
      answer: text,
      citations,
      pageUrl: location.href,
      baselineAssistantCount,
    };
  }

  /**
   * @param {string} _userQuestion
   * @param {number} baselineAssistantCount
   */
  async function waitForAnswerStable(baselineAssistantCount = 0) {
    const started = Date.now();
    let lastText = "";
    let stableSince = 0;

    while (Date.now() - started < 180000) {
      checkCancelled();
      const last = collectAssistantRoots().at(-1) ?? null;
      const text = countAssistantMessages() > baselineAssistantCount
        ? extractAssistantMessageText(last) : "";
      if (!text || isGenerating()) {
        stableSince = 0;
      } else if (text !== lastText || !stableSince) {
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= 5000) {
        scrollAssistantIntoView(last);
        const finalText = extractAssistantMessageText(last) || text;
        return { text: finalText, element: last };
      }
      lastText = text;
      await sleep(400);
    }

    throw new ChatGPTStageError("CHATGPT_ANSWER_TIMEOUT", "等待模型回复超时：未确认本轮新回复已完成");
  }

  /**
   * @param {{ question: string, newChat: boolean }} opts
   */
  async function runOneQuestion(opts, state) {
    return withQuestionLock(async () => {
      activeQuestion = state;
      try {
        trace("info", "runOneQuestion 开始", { newChat: opts.newChat });
        if (!isChatGPTPage()) throw new Error("不在 ChatGPT 页面");
        await waitForPageReady();
        if (isGenerating()) await waitForGenerationEnd();

        trace("info", "查找 ChatGPT 输入框");
        const editor = opts.newChat ? await startNewChat() : await waitForPromptEditor();
        if (getPromptText(editor).length > 0) {
          throw new ChatGPTStageError(
            "CHATGPT_DRAFT_PRESENT",
            "ChatGPT 输入框已有草稿，未覆盖。请手动打开一个空白聊天后重试。",
          );
        }

        const baselineAssistantCount = countAssistantMessages();
        const baselineUserCount = countUserMessages();
        checkCancelled();
        await setPromptText(editor, opts.question);
        await sleep(250);
        checkCancelled();
        if (getPromptText(editor).length === 0) {
          throw new ChatGPTStageError("CHATGPT_INPUT_NOT_SET", "未能写入 ChatGPT 输入框，未发送问题。");
        }

        // The plain send control can mount beside the form. A newly opened
        // page may briefly show an enabled shell before its UI is ready.
        const expected = comparableDraft(opts.question);
        let stableButton = null;
        let stableSince = 0;
        let everSawSendControl = false;
        const readyAction = () => {
          const nextEditor = findPromptEditor();
          if (!nextEditor?.isConnected || comparableDraft(getPromptText(nextEditor)) !== expected) {
            stableButton = null;
            return null;
          }
          const found = findSendButton(nextEditor);
          if (found) everSawSendControl = true;
          if (!found || isDisabled(found.node)) {
            stableButton = null;
            return null;
          }
          if (stableButton !== found.node) {
            stableButton = found.node;
            stableSince = Date.now();
          }
          return Date.now() - stableSince >= 850 ? found : null;
        };

        let send;
        try {
          send = await waitFor(readyAction, 14000, 150, "CHATGPT_SEND_NOT_READY",
            "找不到已就绪的 ChatGPT 发送按钮；问题未自动发送，请检查输入框。");
        } catch (error) {
          if (error?.code !== "CHATGPT_SEND_NOT_READY") throw error;
          const current = findPromptEditor();
          // A normal accessibility shortcut is a last resort only when the UI
          // explicitly exposes it, not a way to activate a disabled button.
          if (everSawSendControl || !current?.isConnected ||
              comparableDraft(getPromptText(current)) !== expected || !enterIsDeclared(current)) {
            throw error;
          }
          send = { node: current, method: "declared-enter-shortcut" };
        }

        checkCancelled();
        const current = findPromptEditor();
        if (!current?.isConnected || comparableDraft(getPromptText(current)) !== expected) {
          throw new ChatGPTStageError("CHATGPT_DRAFT_CHANGED", "ChatGPT 输入框内容已变化，未自动发送。");
        }
        if (!send.node.isConnected || (send.method !== "declared-enter-shortcut" && isDisabled(send.node))) {
          throw new ChatGPTStageError("CHATGPT_SEND_NOT_READY", "ChatGPT 发送按钮刚发生变化；未自动发送。");
        }
        trace("info", "尝试发送", { method: send.method });
        if (send.method === "declared-enter-shortcut") pressEnter(send.node);
        else send.node.click();

        // A DOM remount may clear the editor even if submission did not
        // happen. Only confirmed conversation activity counts as accepted.
        // Never issue another click after an ambiguous attempt.
        const committed = () => isGenerating() ||
          countAssistantMessages() > baselineAssistantCount ||
          countUserMessages() > baselineUserCount;
        try {
          await waitUntil(committed, 15000, 250);
        } catch (error) {
          if (error?.code === "CHATGPT_CANCELLED") throw error;
          throw new ChatGPTStageError(
            "CHATGPT_SUBMIT_UNCONFIRMED",
            "未确认 ChatGPT 已发送。为避免重复提问没有重发，请查看聊天页。",
          );
        }
        trace("info", "消息已提交", { generating: isGenerating() });

        if (opts.submitOnly) return { submitted: true, baselineAssistantCount, pageUrl: location.href };

        trace("info", "等待模型回复结束");
        const { text, element } = await waitForAnswerStable(baselineAssistantCount);
        trace("info", "采集完成", { answerLen: text.length });
        return { answer: text, citations: extractCitationsFrom(element), pageUrl: location.href };
      } finally {
        activeQuestion = null;
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "AI_AUTOCHAT_CANCEL_QUESTION") {
      if (activeQuestion) activeQuestion.cancelled = true;
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "CHATGPT_POLL_ANSWER") {
      const baseline = Number(msg.payload?.baselineAssistantCount ?? 0);
      sendResponse(getAnswerSnapshot(baseline));
      return false;
    }
    if (msg?.type === "CHATGPT_FINALIZE_ANSWER") {
      const baseline = Number(msg.payload?.baselineAssistantCount ?? 0);
      sendResponse(finalizeAnswer(baseline));
      return false;
    }
    if (msg?.type !== "CHATGPT_RUN_QUESTION") return false;

    trace("info", "收到 CHATGPT_RUN_QUESTION", { index: msg.payload?.index });

    const payload = msg.payload || {};
    (async () => {
      try {
        const out = await runOneQuestion({
          question: String(payload.question || ""),
          newChat: Boolean(payload.newChat),
          submitOnly: Boolean(payload.submitOnly),
        }, { cancelled: false });
        sendResponse({ ok: true, ...out });
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        const stack = e instanceof Error ? e.stack : "";
        const errorCode = e instanceof ChatGPTStageError ? e.code : null;
        if (errorCode !== "CHATGPT_CANCELLED") {
          trace("error", "runOneQuestion 异常", { message: errMsg, errorCode, stack });
        }
        sendResponse({ ok: false, error: errMsg, errorCode });
      }
    })();

    return true;
  });

  trace("info", "chatgpt.js 已注入");
})();
