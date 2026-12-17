const bodyOpen = '<!doctype html><meta charset="utf-8"><title>Offline AI fixture</title><style>body{font:16px sans-serif;margin:30px} textArea,[contenteditable]{display:block;width:380px;height:55px;border:1px solid} main{display:block;} article,model-response,message-content{display:block} button{min-width:40px}</style>';
const script = (fn, data) => "<script>(" + fn.toString() + ")(" + JSON.stringify(data) + ");</script>";

export function chatFixture(opts = {}) {
  const selected = { delay: 0, stop: false, cold: false, draft: "", ariaSend: false, bindDelay: 0, ...opts };
  return bodyOpen + '<header><button type="button">Instant</button><span id="state">fixture</span></header><main></main>' +
    script((opts) => {
      const main = document.querySelector("main");
      window.fixture = { platform: "chatgpt", mode: "Instant", submits: [], newChats: 0, focusAttempts: 0, enterEvents: 0, sendClicks: 0, preHydrationClicks: 0 };
      const addEditor = () => {
        if (opts.cold) return;
        main.innerHTML = opts.ariaSend
          ? '<div id="turns"></div><div data-chatgpt-composer><form><div role="textbox" class="ProseMirror" contenteditable="true"></div></form><button id="visible-blue-arrow" type="button" aria-label="发送提示" disabled style="color:blue">⬆</button><button type="button" aria-label="开始语音模式">麦克风</button></div>'
          : '<div id="turns"></div><form data-chatgpt-composer><div role="textbox" class="ProseMirror" contenteditable="true"></div><button type="submit" aria-label="Send" disabled>Send</button></form>';
        const box = main.querySelector('[role="textbox"]');
        box.textContent = opts.draft || "";
        const send = main.querySelector('button');
        let handlerReady = !opts.bindDelay;
        let readyTimer;
        box.addEventListener("focus", () => { window.fixture.focusAttempts++; });
        box.addEventListener("keydown", (e) => { if (e.key === "Enter") window.fixture.enterEvents++; });
        box.addEventListener("input", () => {
          const value = box.textContent.trim();
          send.disabled = !value;
          if (value && !handlerReady && !readyTimer) readyTimer = setTimeout(() => { handlerReady = true; }, opts.bindDelay);
        });
        send.addEventListener("click", () => window.fixture.sendClicks++);
        const submit = (e) => {
          e.preventDefault();
          if (!handlerReady) { window.fixture.preHydrationClicks++; return; }
          const q = box.textContent.trim();
          if (!q) return;
          window.fixture.submits.push(q);
          box.textContent = "";
          send.disabled = true;
          history.pushState({}, "", "/c/offline-fixture-" + window.fixture.submits.length);
          const turn = document.createElement("article");
          const user = document.createElement("p");
          user.dataset.markdownTextStyle = "user-message";
          user.textContent = q;
          turn.append(user);
          const thinking = document.createElement("button");
          thinking.type = "button";
          thinking.setAttribute("aria-label", "Stop generating");
          thinking.dataset.testid = "stop-button";
          thinking.textContent = "Stop";
          main.querySelector("form").append(thinking);
          main.querySelector("#turns").append(turn);
          if (!document.querySelector("#newChat")) {
            const b = document.createElement("button");
            b.id = "newChat";
            b.title = "新建聊天";
            b.textContent = "+";
            b.onclick = () => {
              window.fixture.newChats++;
              document.querySelector("#newChat").remove();
              setTimeout(() => {
                history.pushState({}, "", "/");
                opts.draft = "";
                addEditor();
              }, 80);
            };
            document.querySelector("header").append(b);
          }
          if (opts.stop || q.includes("hold-open")) return;
          setTimeout(() => {
            const answer = document.createElement("div");
            answer.dataset.markdownTextStyle = "assistant-message";
            if (q.includes("short-answer")) answer.textContent = "OK";
            else answer.textContent = "Fixture answer only for " + q + ", with a reproducible controlled source.";
            if (!q.includes("short-answer")) {
              const link = document.createElement("a");
              link.href = "https://fixture.invalid/chatgpt-source";
              link.textContent = "Fixture citation";
              answer.append(link);
            }
            turn.append(answer);
            thinking.remove();
          }, 150);
        };
        if (opts.ariaSend) send.addEventListener("click", submit);
        else main.querySelector('form').addEventListener('submit', submit);
      };
      setTimeout(addEditor, opts.delay);
    }, selected);
}

export function geminiFixture(opts = {}) {
  return bodyOpen + '<nav><a id="newChat" href="/app">New chat</a></nav><main><div id="turns"></div><rich-textarea><textarea role="textbox"></textarea></rich-textarea><button type="button" aria-label="Send message">Send</button></main>' +
    script((opts) => {
      const box = document.querySelector("textarea");
      const send = document.querySelector("button");
      const turns = document.querySelector("#turns");
      window.fixture = { platform: "gemini", submits: [], newChats: 0 };
      document.querySelector("a").onclick = (e) => {
        e.preventDefault();
        window.fixture.newChats++;
        turns.textContent = "";
        box.value = "";
        history.replaceState({}, "", "/app");
      };
      send.onclick = () => {
        if (send.getAttribute("aria-label").startsWith("Stop")) return;
        const q = box.value;
        if (!q.trim()) return;
        box.value = "";
        window.fixture.submits.push(q);
        history.replaceState({}, "", "/app/fixture");
        if (opts.noAnswer || q.includes("no-reply")) return;
        send.textContent = "Stop";
        send.setAttribute("aria-label", "Stop response");
        setTimeout(() => {
          const response = document.createElement("model-response");
          const c = document.createElement("message-content");
          c.textContent = q.includes("short-answer") ? "OK" : "Gemini fixture answer with citation for " + q + ".";
          if (!q.includes("short-answer")) {
            const a = document.createElement("a");
            a.href = "https://fixture.invalid/gemini-source";
            a.textContent = "Fixture citation";
            c.append(a);
          }
          response.append(c);
          turns.append(response);
          send.textContent = "Send";
          send.setAttribute("aria-label", "Send message");
        }, 180);
      };
    }, opts);
}

export function perplexityFixture(opts = {}) {
  return bodyOpen + '<main><div id="turns"></div><div><textarea id="ask-input" role="textbox"></textarea><button type="button" aria-label="Attach">Attach</button><button type="button" aria-label="Submit">Send</button></div></main>' +
    script((opts) => {
      const box = document.querySelector("textarea");
      const send = document.querySelector('[aria-label="Submit"]');
      window.fixture = { platform: "perplexity", submits: [] };
      send.onclick = () => {
        if (send.getAttribute("aria-label").startsWith("Stop")) return;
        const q = box.value;
        if (!q.trim()) return;
        box.value = "";
        window.fixture.submits.push(q);
        history.replaceState({}, "", "/search/local-fixture");
        if (opts.noAnswer || q.includes("no-reply")) return;
        send.textContent = "Stop";
        send.setAttribute("aria-label", "Stop response");
        setTimeout(() => {
          const response = document.createElement("div");
          response.className = "prose";
          response.textContent = q.includes("short-answer") ? "OK" : "Perplexity fixture answer containing a controlled source for " + q + ".";
          if (!q.includes("short-answer")) {
            const link = document.createElement("a");
            link.href = "https://fixture.invalid/perplexity-source";
            link.textContent = "Fixture citation";
            response.append(link);
          }
          document.querySelector("#turns").append(response);
          send.textContent = "Send";
          send.setAttribute("aria-label", "Submit");
        }, 180);
      };
    }, opts);
}

export function googleFixture(mode) {
  const prose = "This is a sufficiently long offline answer for the Google feature, with a controlled citation and clearly recognizable answer content more than eighty characters.";
  if (mode === "aimode") return bodyOpen + '<main id="center_col"><div class="wDa0n notranslate">' + prose + '</div><h2>1 site</h2><a href="https://fixture.invalid/google-mode-source">Fixture Source</a></main>';
  return bodyOpen + '<main id="center_col"><section class="YzCcne"><h2>AI Overview</h2><div class="Y3BBE">' + prose + '</div><a href="https://fixture.invalid/google-overview-source">Fixture Source</a></section></main>';
}
