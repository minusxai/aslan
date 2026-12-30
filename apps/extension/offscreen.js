/**
 * Aslan Chrome Extension — MV3 Offscreen Local Pipe Worker.
 *
 * Manages user-approved loopback WebSocket connections (`ws://127.0.0.1:*` / `ws://localhost:*`)
 * and optional `chrome.tabCapture` audio streaming (16 kHz mono Int16 PCM) while keeping
 * captured tab audio audible to the user. Zero site-specific or model-specific logic.
 */

import { validateLoopbackWsUrl } from "./lib/shim.js";

/** @type {Map<number, any>} */
const activePipes = new Map();

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function snapshotPipe(pipe) {
  return {
    active: true,
    tabId: pipe.tabId,
    tabTitle: pipe.tabTitle,
    tabUrl: pipe.tabUrl,
    wsUrl: pipe.wsUrl,
    captureAudio: pipe.captureAudio,
    includeMic: pipe.includeMic,
    wsState: pipe.wsState,
    startedAt: pipe.startedAt,
    framesSent: pipe.framesSent,
    bytesSent: pipe.bytesSent,
    messagesReceived: pipe.messagesReceived,
    micWarning: pipe.micWarning || "",
    lastError: pipe.lastError || "",
  };
}

function emitState(pipe) {
  chrome.runtime
    .sendMessage({
      type: "lp:bg:state",
      tabId: pipe.tabId,
      state: snapshotPipe(pipe),
    })
    .catch(() => {});
}

async function stopPipe(tabId, reason = "") {
  const pipe = activePipes.get(tabId);
  if (!pipe) return;
  activePipes.delete(tabId);

  if (pipe.statsTimer) {
    clearInterval(pipe.statsTimer);
    pipe.statsTimer = null;
  }

  try {
    if (pipe.ws && (pipe.ws.readyState === WebSocket.OPEN || pipe.ws.readyState === WebSocket.CONNECTING)) {
      pipe.ws.close(1000, reason || "stopped");
    }
  } catch {}

  try {
    if (pipe.workletNode) {
      pipe.workletNode.port.onmessage = null;
      pipe.workletNode.disconnect();
    }
  } catch {}

  for (const stream of [pipe.tabStream, pipe.micStream]) {
    if (!stream) continue;
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {}
    }
  }

  try {
    if (pipe.audioCtx && pipe.audioCtx.state !== "closed") {
      await pipe.audioCtx.close();
    }
  } catch {}

  chrome.runtime
    .sendMessage({
      type: "lp:bg:stopped",
      tabId,
      reason: reason || "",
    })
    .catch(() => {});
}

async function startPipe(msg) {
  const tabId = Number(msg.tabId);
  if (!Number.isFinite(tabId)) {
    throw new Error("Invalid tabId.");
  }

  const check = validateLoopbackWsUrl(msg.wsUrl);
  if (!check.ok) {
    throw new Error(check.error);
  }
  const wsUrl = check.url;

  if (activePipes.has(tabId)) {
    await stopPipe(tabId, "restarting");
  }

  const captureAudio = msg.captureAudio !== false;
  const includeMic = Boolean(msg.includeMic);

  const pipe = {
    tabId,
    tabTitle: String(msg.tabTitle || ""),
    tabUrl: String(msg.tabUrl || ""),
    wsUrl,
    captureAudio,
    includeMic,
    wsState: "connecting",
    startedAt: new Date().toISOString(),
    framesSent: 0,
    bytesSent: 0,
    messagesReceived: 0,
    micWarning: "",
    lastError: "",
    ws: null,
    tabStream: null,
    micStream: null,
    audioCtx: null,
    workletNode: null,
    statsTimer: null,
  };

  activePipes.set(tabId, pipe);

  try {
    if (captureAudio) {
      const streamId = String(msg.streamId || "");
      if (!streamId) {
        throw new Error("Missing tab capture streamId.");
      }

      const tabStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: streamId,
          },
        },
        video: false,
      });
      pipe.tabStream = tabStream;

      const audioCtx = new AudioContext();
      pipe.audioCtx = audioCtx;
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }

      // Keep captured tab audio audible to the user (Chrome mutes captured tabs otherwise).
      const tabSource = audioCtx.createMediaStreamSource(tabStream);
      tabSource.connect(audioCtx.destination);

      await audioCtx.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));
      const workletNode = new AudioWorkletNode(audioCtx, "aslan-pcm16-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
      });
      pipe.workletNode = workletNode;

      // Silent sink so Chrome continuously pumps the AudioWorklet graph.
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      workletNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);

      tabSource.connect(workletNode);

      if (includeMic) {
        try {
          const micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          pipe.micStream = micStream;
          const micSource = audioCtx.createMediaStreamSource(micStream);
          micSource.connect(workletNode);
        } catch (err) {
          pipe.micWarning = `Mic unavailable (${err?.message || err}); streaming tab audio only.`;
        }
      }

      workletNode.port.onmessage = (ev) => {
        const buf = ev.data;
        if (!(buf instanceof ArrayBuffer)) return;
        if (pipe.ws && pipe.ws.readyState === WebSocket.OPEN) {
          try {
            pipe.ws.send(buf);
            pipe.framesSent += 1;
            pipe.bytesSent += buf.byteLength;
          } catch {
            // Handled by WebSocket onerror/onclose.
          }
        }
      };

      for (const track of tabStream.getTracks()) {
        track.addEventListener("ended", () => {
          if (activePipes.get(tabId) === pipe) {
            stopPipe(tabId, "tab_audio_ended").catch(() => {});
          }
        });
      }
    }

    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    pipe.ws = ws;

    await new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Timed out connecting to ${wsUrl}`));
        }
      }, 6000);

      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        pipe.wsState = "connected";
        try {
          ws.send(
            JSON.stringify({
              type: "hello",
              protocol: "aslan-local-pipe-v1",
              tabId: pipe.tabId,
              tabUrl: pipe.tabUrl,
              tabTitle: pipe.tabTitle,
              captureAudio: pipe.captureAudio,
              includeMic: Boolean(pipe.micStream),
              sampleRate: 16000,
              channels: 1,
              encoding: "pcm_s16le",
            }),
          );
        } catch {}
        emitState(pipe);
        resolve();
      });

      ws.addEventListener("error", () => {
        pipe.lastError = `WebSocket error on ${wsUrl}`;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`Cannot connect to ${wsUrl}`));
        } else {
          pipe.wsState = "error";
          emitState(pipe);
        }
      });

      ws.addEventListener("close", (ev) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`WebSocket closed (${ev.code}) before opening`));
          return;
        }
        if (activePipes.get(tabId) === pipe) {
          stopPipe(tabId, ev.reason || `ws_closed_${ev.code}`).catch(() => {});
        }
      });

      ws.addEventListener("message", (ev) => {
        if (activePipes.get(tabId) !== pipe) return;
        pipe.messagesReceived += 1;

        if (typeof ev.data === "string") {
          let parsed = null;
          let encoding = "text";
          try {
            parsed = JSON.parse(ev.data);
            encoding = "json";
          } catch {
            parsed = { type: "text", text: ev.data };
          }
          chrome.runtime
            .sendMessage({
              type: "lp:bg:message",
              tabId,
              data: parsed,
              meta: { encoding, byteLength: ev.data.length, wsUrl: pipe.wsUrl, ts: Date.now() },
            })
            .catch(() => {});
          return;
        }

        if (ev.data instanceof ArrayBuffer) {
          const dataBase64 = arrayBufferToBase64(ev.data);
          chrome.runtime
            .sendMessage({
              type: "lp:bg:message",
              tabId,
              data: { type: "binary", dataBase64, byteLength: ev.data.byteLength },
              meta: { encoding: "binary", byteLength: ev.data.byteLength, wsUrl: pipe.wsUrl, ts: Date.now() },
            })
            .catch(() => {});
        }
      });
    });

    pipe.statsTimer = setInterval(() => {
      if (activePipes.get(tabId) === pipe) {
        emitState(pipe);
      }
    }, 1000);

    return snapshotPipe(pipe);
  } catch (err) {
    await stopPipe(tabId, String(err?.message || err));
    throw err;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("lp:offscreen:")) {
    return false;
  }

  (async () => {
    try {
      switch (msg.type) {
        case "lp:offscreen:start": {
          const state = await startPipe(msg);
          sendResponse({ ok: true, state });
          return;
        }
        case "lp:offscreen:stop": {
          await stopPipe(Number(msg.tabId), msg.reason || "user_stopped");
          sendResponse({ ok: true });
          return;
        }
        case "lp:offscreen:send": {
          const pipe = activePipes.get(Number(msg.tabId));
          if (!pipe || !pipe.ws || pipe.ws.readyState !== WebSocket.OPEN) {
            sendResponse({ ok: false, error: "Local pipe is not connected for this tab." });
            return;
          }
          const outbound = typeof msg.data === "string" ? msg.data : JSON.stringify(msg.data);
          pipe.ws.send(outbound);
          sendResponse({ ok: true });
          return;
        }
        case "lp:offscreen:list": {
          const pipes = Array.from(activePipes.values()).map(snapshotPipe);
          sendResponse({ ok: true, pipes });
          return;
        }
        default:
          sendResponse({ ok: false, error: `Unknown offscreen message: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true;
});
