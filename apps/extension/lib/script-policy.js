// Agent tool calls only. Chrome host permissions and saved script grants are independent.
export const POLICY = "agentScriptPolicy";
export function domainPattern(input) {
  const raw = input.trim().toLowerCase();
  const wildcard = raw.startsWith("*.");
  const host = wildcard ? raw.slice(2) : raw;
  if (!host || host.length > 253 || host.split(".").some(label =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    (wildcard && (!host.includes(".") || /^\d+$/.test(host.split(".").at(-1))))) {
    throw Error("Enter a domain like example.com or *.example.com without a path or port.");
  }
  if (new URL("https://" + host).hostname !== host) throw Error("Use a full domain or IP address.");
  return raw;
}

export async function getPolicy() {
  const policy = (await chrome.storage.local.get(POLICY))[POLICY];
  return policy ?? { mode: "ask", allow: [], block: [] };
}

function matches(host, pattern) {
  return pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern;
}

export function decision(policy, frames) {
  const hosts = frames.map(frame => new URL(frame.url).hostname.replace(/\.$/, ""));
  if (hosts.some(host => policy.block.some(rule => matches(host, rule)))) return "block";
  if (policy.mode === "all" || (policy.mode === "sites" && hosts.length &&
      hosts.every(host => policy.allow.some(rule => matches(host, rule))))) return "allow";
  return "ask";
}
