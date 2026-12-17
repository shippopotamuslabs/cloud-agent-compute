// OTLP/HTTP JSON telemetry export to Grafana Cloud (ENC-1035).
// Hand-rolled with global fetch: zero runtime dependencies.
// Failures are swallowed: telemetry never breaks the daemon.
export type TelemetryAttrs = Record<string, string>;
export type FetchFn = (url: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number }>;
const BOUNDS = [10,50,100,250,500,1000,2500,5000,10000,30000,60000,120000,300000,600000];
const MAX_LOGS = 1000;
const MAX_SERIES = 500; // distinct series bound: overflow folds into {overflow:"true"}

function keyOf(name: string, attrs: TelemetryAttrs): string {
  return name + "|" + Object.entries(attrs).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join(",");
}
function attrList(attrs: TelemetryAttrs) {
  return Object.entries(attrs).sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>({key, value:{stringValue:v}}));
}

interface Hist { count: number; sum: number; buckets: number[]; attrs: TelemetryAttrs; name: string }

export class Telemetry {
  readonly enabled: boolean;
  private endpoint: string;
  private username?: string;
  private password?: string;
  private serviceVersion: string;
  private fetchFn: FetchFn;
  private startedAtMs = Date.now();
  private startedNano: string;
  private counters = new Map<string, {name:string; attrs:TelemetryAttrs; value:number}>();
  private histograms = new Map<string, Hist>();
  private seriesKeys = new Set<string>();
  private logs: {severity:string; body:string; attrs:TelemetryAttrs; timeMs:number}[] = [];
  logDrops = 0;
  private exportsSuccess = 0;
  private exportsFailure = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: {endpoint?: string; username?: string; password?: string; serviceVersion: string; fetchFn?: FetchFn}) {
    this.endpoint = (opts.endpoint ?? "").replace(/\/$/, "");
    this.enabled = this.endpoint !== "";
    this.username = opts.username;
    this.password = opts.password;
    this.serviceVersion = opts.serviceVersion;
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init as RequestInit) as unknown as Promise<{ok:boolean;status:number}>);
    this.startedNano = String(BigInt(this.startedAtMs) * 1_000_000n);
  }

  private resolveKey(name: string, attrs: TelemetryAttrs): {key:string; attrs:TelemetryAttrs} {
    const key = keyOf(name, attrs);
    if (this.seriesKeys.has(key)) return {key, attrs};
    if (this.seriesKeys.size >= MAX_SERIES) {
      const oAttrs = {overflow:"true"};
      const oKey = keyOf(name, oAttrs);
      this.seriesKeys.add(oKey);
      return {key:oKey, attrs:oAttrs};
    }
    this.seriesKeys.add(key);
    return {key, attrs};
  }

  counter(name: string, attrs: TelemetryAttrs = {}, delta = 1): void {
    if (!this.enabled) return;
    const {key, attrs:a} = this.resolveKey(name, attrs);
    const cur = this.counters.get(key) ?? {name, attrs:a, value:0};
    cur.value += delta;
    this.counters.set(key, cur);
  }
  histogram(name: string, valueMs: number, attrs: TelemetryAttrs = {}): void {
    if (!this.enabled) return;
    const {key, attrs:a} = this.resolveKey(name, attrs);
    const cur = this.histograms.get(key) ?? {name, attrs:a, count:0, sum:0, buckets:new Array(BOUNDS.length+1).fill(0)};
    cur.count += 1; cur.sum += valueMs;
    let idx = BOUNDS.findIndex(b => valueMs <= b);
    if (idx === -1) idx = BOUNDS.length;
    cur.buckets[idx] += 1;
    this.histograms.set(key, cur);
  }
  log(severity: "INFO"|"WARN"|"ERROR", body: string, attrs: TelemetryAttrs = {}): void {
    if (!this.enabled) return;
    if (this.logs.length >= MAX_LOGS) { this.logs.shift(); this.logDrops++; }
    this.logs.push({severity, body, attrs, timeMs: Date.now()});
  }

  private resource() {
    return {attributes:[
      {key:"service.name", value:{stringValue:"cac-daemon"}},
      {key:"service.version", value:{stringValue:this.serviceVersion}},
    ]};
  }
  private metricsPayload(nowMs: number) {
    const nowNano = String(BigInt(nowMs)*1_000_000n);
    const metrics: unknown[] = [];
    // group counters by name
    const byName = new Map<string, {name:string; attrs:TelemetryAttrs; value:number}[]>();
    for (const c of this.counters.values()) { const arr = byName.get(c.name) ?? []; arr.push(c); byName.set(c.name, arr); }
    // cac_telemetry_exports_total is recorded via counter() in flush(),
    // so it already reflects prior flushes in byName.
    for (const [name, arr] of byName) {
      metrics.push({name, sum:{aggregationTemporality:2, isMonotonic:true, dataPoints: arr.map(c=>({attributes:attrList(c.attrs), startTimeUnixNano:this.startedNano, timeUnixNano:nowNano, asDouble:c.value}))}});
    }
    const hByName = new Map<string, Hist[]>();
    for (const h of this.histograms.values()) { const arr = hByName.get(h.name) ?? []; arr.push(h); hByName.set(h.name, arr); }
    for (const [name, arr] of hByName) {
      metrics.push({name, histogram:{aggregationTemporality:2, dataPoints: arr.map(h=>({attributes:attrList(h.attrs), startTimeUnixNano:this.startedNano, timeUnixNano:nowNano, count:String(h.count), sum:h.sum, bucketCounts:h.buckets.map(String), explicitBounds:BOUNDS}))}});
    }
    metrics.push({name:"cac_uptime_seconds", gauge:{dataPoints:[{attributes:[], startTimeUnixNano:this.startedNano, timeUnixNano:nowNano, asDouble:(nowMs-this.startedAtMs)/1000}]}});
    return {resourceMetrics:[{resource:this.resource(), scopeMetrics:[{scope:{name:"cac-daemon"}, metrics}]}]};
  }
  private logsPayload(records: {severity:string; body:string; attrs:TelemetryAttrs; timeMs:number}[]) {
    return {resourceLogs:[{resource:this.resource(), scopeLogs:[{scope:{name:"cac-daemon"}, logRecords: records.map(l=>({timeUnixNano:String(BigInt(l.timeMs)*1_000_000n), severityText:l.severity, body:{stringValue:l.body}, attributes:attrList(l.attrs)}))}]}]};
  }

  async flush(): Promise<void> {
    if (!this.enabled) return;
    const nowMs = Date.now();
    const headers: Record<string,string> = {"Content-Type":"application/json"};
    if (this.username && this.password) headers.Authorization = "Basic " + Buffer.from(`${this.username}:${this.password}`).toString("base64");
    const post = async (path: string, payload: unknown): Promise<boolean> => {
      const ctrl = new AbortController();
      const t = setTimeout(()=>ctrl.abort(), 5000);
      try {
        const res = await this.fetchFn(`${this.endpoint}${path}`, {method:"POST", headers, body:JSON.stringify(payload), signal:ctrl.signal});
        return res.ok;
      } catch { return false; } finally { clearTimeout(t); }
    };
    // Copy the buffer before any await: records logged while a POST is
    // in flight belong to the next flush, and only the serialized
    // records are cleared (by identity, so a drop-oldest shift during
    // the flight cannot misalign the clear).
    const logsSnapshot = [...this.logs];
    const okM = await post("/v1/metrics", this.metricsPayload(nowMs));
    let okL = true;
    if (logsSnapshot.length) okL = await post("/v1/logs", this.logsPayload(logsSnapshot));
    if (okM && okL) {
      this.exportsSuccess++;
      // record after payload built so it appears on next flush
      this.counter("cac_telemetry_exports_total", {result:"success"});
      if (logsSnapshot.length) {
        const sent = new Set(logsSnapshot);
        this.logs = this.logs.filter((l) => !sent.has(l));
      }
    } else {
      this.exportsFailure++;
      this.counter("cac_telemetry_exports_total", {result:"failure"});
    }
  }
  start(intervalMs: number): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(()=>{ void this.flush(); }, intervalMs);
    this.timer.unref?.();
  }
  async stop(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    await this.flush();
  }
}
export const noopTelemetry = new Telemetry({serviceVersion:"0.0.0"});
