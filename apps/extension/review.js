// No script source travels in a URL, storage record or page-controlled markup.
const id = location.hash.slice(1);
const el = name => document.getElementById(name);
const editor = el("code");
const run = el("run");
const send = (type, code) => chrome.runtime.sendMessage({type, id, code});
let timer;
function expire() {
  clearInterval(timer);
  editor.disabled = run.disabled = true;
  el("timer").textContent = "This request is no longer active.";
  el("reject").textContent = "Close";
}
el("reject").onclick = () => send("review:reject").finally(() => window.close());
run.onclick = async event => {
  if (!event.isTrusted || run.disabled) return;
  clearInterval(timer);
  run.disabled = editor.disabled = true;
  if (!(await send("review:run", editor.value).catch(() => null))?.ok) expire();
};
send("review:get").then(data => {
  if (!data?.ok) return expire();
  el("scope").textContent = `Tab ${data.tabId} · ${data.allFrames ? "All permitted frames (" + data.urls.length + ")" : "Top frame only"}`;
  el("urls").textContent = data.urls.join("\n");
  el("world").textContent = data.world === "MAIN"
    ? "MAIN · Shares the page’s JavaScript environment."
    : "USER_SCRIPT · Separate JavaScript environment with access to page content.";
  editor.value = data.code;
  editor.disabled = false;
  function tick() {
    const seconds = Math.ceil((data.deadline - Date.now()) / 1000);
    if (seconds <= 0) return expire();
    el("timer").textContent = `Expires in ${seconds}s`;
    run.disabled = !editor.value.trim();
  }
  editor.oninput = tick;
  timer = setInterval(tick, 1000);
  tick();
}).catch(expire);
