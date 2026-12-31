// Optional voice input for the Meet example. Only the demo's microphone button starts it.
window.createDemoSpeech = function ({ onCaption, onState }) {
  let active;
  function stop() {
    if (!active) return;
    const previous = active;
    active = null;
    previous.abort();
    onState("off", "");
  }
  function start() {
    if (active || document.hidden) return;
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      onState("error", "Voice input isn’t available here. Try typing instead.");
      return;
    }
    try {
      const session = new Recognition();
      active = session;
      session.lang = "en-US";
      session.continuous = true;
      session.interimResults = true;
      session.onstart = () => {
        if (active === session) onState("listening", "");
      };
      session.onresult = event => {
        for (let i = event.resultIndex; i < event.results.length && active === session; i++) {
          const result = event.results[i];
          onCaption(result[0].transcript.trim(), result.isFinal);
        }
      };
      session.onerror = event => {
        if (active !== session) return;
        active = null;
        const denied = ["not-allowed", "service-not-allowed"].includes(event.error);
        onState("error", denied ? "Microphone access is off. Try typing instead." :
          "Couldn’t hear you. Try again or type a message.");
      };
      session.onend = () => {
        if (active !== session) return;
        active = null;
        onState("off", "");
      };
      onState("starting", "");
      session.start();
    } catch {
      active = null;
      onState("error", "Couldn’t start voice input. Try typing instead.");
    }
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  window.addEventListener("pagehide", stop);
  window.addEventListener("hashchange", stop);
  return { start, stop };
};
