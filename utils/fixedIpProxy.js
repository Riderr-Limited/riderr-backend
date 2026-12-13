import http from "http";
import https from "https";
import tls from "tls";

/**
 * Fixed outbound IP for Flutterwave transfers.
 *
 * Flutterwave only accepts API transfers from whitelisted IP addresses, and
 * Render sends traffic from a changing pool of addresses. A static-IP proxy
 * (QuotaGuard Static, Fixie, or your own server) gives one or two fixed IPs
 * to whitelist. Set FLW_PROXY_URL (or QUOTAGUARDSTATIC_URL / FIXIE_URL) to
 * the proxy's URL, e.g. http://user:pass@proxy-host:9293, and transfer calls
 * go through it. Nothing changes while it's unset.
 *
 * Uses a plain HTTP CONNECT tunnel, so TLS stays end-to-end between Riderr
 * and Flutterwave: the proxy never sees the secret key or the request body.
 */

export const proxyUrl = () =>
  (process.env.FLW_PROXY_URL || process.env.QUOTAGUARDSTATIC_URL || process.env.FIXIE_URL || "").trim();

class ConnectTunnelAgent extends https.Agent {
  constructor(url) {
    super({ keepAlive: false });
    const u = new URL(url);
    this.proxyHost = u.hostname;
    this.proxyPort = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    this.proxyTls = u.protocol === "https:";
    this.proxyAuth = u.username
      ? "Basic " + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")
      : null;
  }

  createConnection(options, callback) {
    const target = `${options.host}:${options.port || 443}`;
    const headers = { Host: target };
    if (this.proxyAuth) headers["Proxy-Authorization"] = this.proxyAuth;
    const req = (this.proxyTls ? https : http).request({
      host: this.proxyHost,
      port: this.proxyPort,
      method: "CONNECT",
      path: target,
      headers,
      timeout: 20000,
    });
    let done = false;
    const finish = (err, sock) => {
      if (done) return;
      done = true;
      callback(err, sock);
    };
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return finish(new Error(`Fixed-IP proxy refused the connection (HTTP ${res.statusCode})`));
      }
      const secure = tls.connect({ socket, servername: options.servername || options.host });
      secure.once("secureConnect", () => finish(null, secure));
      secure.once("error", (e) => finish(e));
    });
    req.once("timeout", () => req.destroy(new Error("Fixed-IP proxy timed out")));
    req.once("error", (e) => finish(new Error(`Fixed-IP proxy unreachable: ${e.message}`)));
    req.end();
  }
}

let cached = { url: null, agent: null };

/** axios options to route a request through the fixed-IP proxy ({} when none is set). */
export const fixedIpAxiosOptions = () => {
  const url = proxyUrl();
  if (!url) return {};
  if (cached.url !== url) cached = { url, agent: new ConnectTunnelAgent(url) };
  return { httpsAgent: cached.agent, proxy: false };
};

/** The public IP Flutterwave sees for transfer calls (through the proxy when set). */
export const outboundIp = async (axios) => {
  try {
    const r = await axios.get("https://api.ipify.org?format=json", { timeout: 15000, ...fixedIpAxiosOptions() });
    return r.data?.ip || null;
  } catch (e) {
    return { error: e.message };
  }
};

/** Which public IPs fresh connections leave from right now (Render rotates them). */
export const sampleOutboundIps = async (axios, tries = 6) => {
  const seen = new Set();
  for (let i = 0; i < tries; i++) {
    try {
      const r = await axios.get("https://api.ipify.org?format=json", {
        timeout: 10000,
        httpsAgent: new https.Agent({ keepAlive: false }),
      });
      if (r.data?.ip) seen.add(r.data.ip);
    } catch {
      /* ignore one failed lookup */
    }
  }
  return [...seen];
};
