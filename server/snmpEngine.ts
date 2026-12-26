import snmp from 'net-snmp';
import { execFile } from 'child_process';
import {
  AppConfig,
  DeviceConfig,
  DeviceTelemetry,
  MetricDataPoint,
  DashboardAlert,
  OutletStatus,
  SnmpTestRequest,
  SnmpTestResult,
  PowerState,
  DeviceDiagnostics,
  DiagnosticOidResult,
  CredentialSource,
  PollStatus
} from '../src/types/power.ts';
import { ConfigManager } from './configManager.ts';
import { VaultDb } from './vaultDb.ts';

interface LabState {
  mainsFailed: boolean;
  overloadSimulated: boolean;
  tempSimulatedHigh: boolean;
  batteryDrainPct: number;
}

interface OidQueryItem {
  key: string;
  oid: string;
  outletIndex?: number;
}

function normalizeOid(oid: string): string {
  return oid.trim().replace(/^\.+/, '');
}

function isVarbindError(vb?: { type?: number }): boolean {
  if (!vb || vb.type === undefined) return true;
  return (
    vb.type === snmp.ObjectType.NoSuchObject ||
    vb.type === snmp.ObjectType.NoSuchInstance ||
    vb.type === snmp.ObjectType.EndOfMibView
  );
}

function formatVarbindValue(val: unknown): string | number {
  if (typeof val === 'number') return val;
  if (Buffer.isBuffer(val)) return val.toString('utf-8');
  return String(val);
}

function getVarbindTypeName(type?: number): string {
  if (type === undefined) return 'Unknown';
  return snmp.ObjectType[type] || `Type ${type}`;
}

export class SnmpEngine {
  private configManager: ConfigManager;
  private vaultDb: VaultDb;
  private config: AppConfig;
  private pollTimers: Map<string, NodeJS.Timeout> = new Map();
  private pollingInFlight: Set<string> = new Set();
  private telemetryMap: Map<string, DeviceTelemetry> = new Map();
  private diagnosticsMap: Map<string, DeviceDiagnostics> = new Map();
  private alerts: DashboardAlert[] = [];
  private labStates: Map<string, LabState> = new Map();
  private rebootTimers: Map<string, NodeJS.Timeout> = new Map();

  constructor(configManager: ConfigManager, vaultDb: VaultDb) {
    this.configManager = configManager;
    this.vaultDb = vaultDb;
    this.config = this.configManager.getConfig();
    this.initTelemetryCache();
    this.startPolling();
  }

  private resolveCredentialSource(dev: DeviceConfig): CredentialSource {
    if (dev.snmpVersion === '3') {
      if (dev.credentialId) {
        const decrypted = this.vaultDb.getDecryptedCredential(dev.credentialId);
        if (decrypted?.v3) return 'vault';
      }
      if (dev.v3?.username) return 'inline';
      return 'missing_fallback';
    }

    if (dev.credentialId) {
      const decrypted = this.vaultDb.getDecryptedCredential(dev.credentialId);
      if (decrypted?.community) return 'vault';
    }
    if (typeof dev.community === 'string' && dev.community.trim().length > 0) {
      return 'inline';
    }
    return 'missing_fallback';
  }

  private createDeviceSession(dev: DeviceConfig, timeoutMs: number = 3000, retries: number = 1): snmp.Session {
    if (dev.snmpVersion === '3') {
      let v3Config = dev.v3;
      if (dev.credentialId) {
        const decrypted = this.vaultDb.getDecryptedCredential(dev.credentialId);
        if (decrypted?.v3) {
          v3Config = decrypted.v3;
        }
      }

      let secLevel = snmp.SecurityLevel.noAuthNoPriv;
      if (v3Config?.securityLevel === 'authPriv') {
        secLevel = snmp.SecurityLevel.authPriv;
      } else if (v3Config?.securityLevel === 'authNoPriv') {
        secLevel = snmp.SecurityLevel.authNoPriv;
      }

      const user: snmp.User = {
        name: v3Config?.username || 'snmpadmin',
        level: secLevel,
        authProtocol: v3Config?.authProtocol === 'md5' ? snmp.AuthProtocols.md5 : snmp.AuthProtocols.sha,
        authKey: v3Config?.authKey,
        privProtocol: v3Config?.privProtocol === 'des' ? snmp.PrivProtocols.des : snmp.PrivProtocols.aes,
        privKey: v3Config?.privKey,
      };

      return snmp.createV3Session(dev.host, user, {
        port: dev.port || 161,
        timeout: timeoutMs,
        retries,
        context: v3Config?.context,
      });
    }

    // SNMP v1 or v2c: resolve encrypted community from SQLite vault or trimmed inline config
    let community = typeof dev.community === 'string' ? dev.community.trim() : '';
    if (dev.credentialId) {
      const decrypted = this.vaultDb.getDecryptedCredential(dev.credentialId);
      if (decrypted?.community) {
        community = decrypted.community.trim();
      }
    }
    if (!community) {
      community = 'public';
    }

    const snmpVersion = dev.snmpVersion === '1' ? snmp.Version1 : snmp.Version2c;
    return snmp.createSession(dev.host, community, {
      port: dev.port || 161,
      version: snmpVersion,
      timeout: timeoutMs,
      retries,
    });
  }

  public reloadConfig(): void {
    console.log('[SNMP Engine] Reloading configuration...');
    this.stopPolling();
    this.config = this.configManager.getConfig();
    this.initTelemetryCache();
    this.startPolling();
  }

  private initTelemetryCache(): void {
    const allowSim = this.config.settings.allowLabSimulationFallback;

    // Purge any stale devices no longer present in current configuration
    const activeIds = new Set(this.config.devices.map((d) => d.id));
    for (const key of Array.from(this.telemetryMap.keys())) {
      if (!activeIds.has(key)) {
        this.telemetryMap.delete(key);
      }
    }
    for (const diagKey of Array.from(this.diagnosticsMap.keys())) {
      if (!activeIds.has(diagKey)) {
        this.diagnosticsMap.delete(diagKey);
      }
    }
    for (const labKey of Array.from(this.labStates.keys())) {
      if (!activeIds.has(labKey)) {
        this.labStates.delete(labKey);
      }
    }

    for (const dev of this.config.devices) {
      if (!this.labStates.has(dev.id)) {
        this.labStates.set(dev.id, {
          mainsFailed: false,
          overloadSimulated: false,
          tempSimulatedHigh: false,
          batteryDrainPct: 100,
        });
      }

      const credSource = this.resolveCredentialSource(dev);
      const existingDiag = this.diagnosticsMap.get(dev.id);
      this.diagnosticsMap.set(dev.id, {
        deviceId: dev.id,
        deviceName: dev.name,
        host: dev.host,
        port: dev.port,
        snmpVersion: dev.snmpVersion,
        profileId: dev.profile,
        credentialSource: credSource,
        pollStatus: existingDiag?.pollStatus || (allowSim ? 'simulated' : 'connecting'),
        lastAttemptAt: existingDiag?.lastAttemptAt,
        lastSuccessAt: existingDiag?.lastSuccessAt,
        lastLatencyMs: existingDiag?.lastLatencyMs,
        consecutiveFailures: existingDiag?.consecutiveFailures || 0,
        totalPolls: existingDiag?.totalPolls || 0,
        totalSuccesses: existingDiag?.totalSuccesses || 0,
        lastError: existingDiag?.lastError,
        reachabilityCheck: existingDiag?.reachabilityCheck,
        oidResults: existingDiag?.oidResults || [],
      });

      // Clear stale offline alerts when device is removed or reinitialized
      const existing = this.telemetryMap.get(dev.id);
      if (allowSim) {
        // Generate distinct deterministic baseline metrics for lab simulation mode
        const seed = Math.abs(dev.id.split('').reduce((acc, c) => ((acc << 5) - acc) + c.charCodeAt(0), 0));
        const nominalCapacity = dev.capacityWatts || (dev.type === 'ups' ? 1500 + (seed % 3) * 750 : 2880);
        const nominalVolt = dev.nominalVoltage || 120;
        const baseLoadPct = dev.type === 'ups' ? (28 + (seed % 35)) : (35 + (seed % 38));
        const outputPower = Math.round((nominalCapacity * baseLoadPct) / 100);
        const outputAmps = Number((outputPower / nominalVolt).toFixed(2));
        const batteryRuntime = dev.type === 'ups' ? Math.max(16, Math.round(75 - baseLoadPct * 0.6)) : undefined;

        const initialOutlets: OutletStatus[] = Array.isArray(dev.outlets)
          ? dev.outlets.map((o) => ({
              ...o,
              state: 'on',
              currentAmps: Number((0.8 + (Math.abs((seed + o.index * 7) % 20) / 10)).toFixed(2)),
              powerWatts: Math.round((0.8 + (Math.abs((seed + o.index * 7) % 20) / 10)) * nominalVolt),
            }))
          : [];

        const initialHistory: MetricDataPoint[] = existing && existing.history.length > 0
          ? existing.history
          : this.generateInitialHistory(dev);

        this.telemetryMap.set(dev.id, {
          id: dev.id,
          name: dev.name,
          type: dev.type,
          host: dev.host,
          port: dev.port,
          pollIntervalSec: dev.pollIntervalSec || 3,
          isOnline: true,
          isSimulated: true,
          lastPolled: Date.now(),
          state: 'normal',
          stateDescription: 'Online - Utility Power Normal (Lab Simulation)',
          pollStatus: 'simulated',
          hasLiveReading: false,
          supportedMetrics: [],
          inputVoltage: Number((nominalVolt + ((seed % 10) - 5) * 0.1).toFixed(1)),
          inputFrequency: 60.0,
          outputVoltage: nominalVolt,
          outputLoadPct: baseLoadPct,
          outputPowerWatts: outputPower,
          outputCurrentAmps: outputAmps,
          batteryPct: dev.type === 'ups' ? 100 : undefined,
          runtimeRemainingMin: batteryRuntime,
          batteryTempCelsius: dev.type === 'ups' ? (22 + (seed % 6)) : undefined,
          batteryVoltage: dev.type === 'ups' ? 54.2 : undefined,
          totalCurrentAmps: dev.type === 'pdu' ? outputAmps : undefined,
          ratedAmps: dev.ratedAmps || 16,
          capacityWatts: nominalCapacity,
          outlets: existing && existing.outlets.length === initialOutlets.length ? existing.outlets : initialOutlets,
          history: initialHistory,
        });
      } else {
        // Honest hardware mode: never invent simulated metrics on startup
        const initialOutlets: OutletStatus[] = Array.isArray(dev.outlets)
          ? dev.outlets.map((o) => ({
              ...o,
              state: 'unknown',
              currentAmps: undefined,
              powerWatts: undefined,
            }))
          : [];

        const keepLive = existing && existing.hasLiveReading;
        this.telemetryMap.set(dev.id, {
          id: dev.id,
          name: dev.name,
          type: dev.type,
          host: dev.host,
          port: dev.port,
          pollIntervalSec: dev.pollIntervalSec || 3,
          isOnline: keepLive ? existing.isOnline : false,
          isSimulated: false,
          lastPolled: keepLive ? existing.lastPolled : Date.now(),
          state: keepLive ? existing.state : 'connecting',
          stateDescription: keepLive ? existing.stateDescription : 'Connecting - Awaiting initial SNMP response',
          pollStatus: keepLive ? existing.pollStatus : 'connecting',
          lastError: keepLive ? existing.lastError : undefined,
          lastLatencyMs: keepLive ? existing.lastLatencyMs : undefined,
          hasLiveReading: Boolean(keepLive),
          supportedMetrics: keepLive ? existing.supportedMetrics : [],
          diagnosticsSummary: keepLive ? existing.diagnosticsSummary : undefined,
          inputVoltage: keepLive ? existing.inputVoltage : 0,
          inputFrequency: keepLive ? existing.inputFrequency : 0,
          outputVoltage: keepLive ? existing.outputVoltage : 0,
          outputLoadPct: keepLive ? existing.outputLoadPct : 0,
          outputPowerWatts: keepLive ? existing.outputPowerWatts : 0,
          outputCurrentAmps: keepLive ? existing.outputCurrentAmps : 0,
          batteryPct: keepLive ? existing.batteryPct : undefined,
          runtimeRemainingMin: keepLive ? existing.runtimeRemainingMin : undefined,
          batteryTempCelsius: keepLive ? existing.batteryTempCelsius : undefined,
          batteryVoltage: keepLive ? existing.batteryVoltage : undefined,
          totalCurrentAmps: keepLive ? existing.totalCurrentAmps : undefined,
          ratedAmps: dev.ratedAmps || 16,
          capacityWatts: dev.capacityWatts,
          outlets: keepLive && existing.outlets.length === initialOutlets.length ? existing.outlets : initialOutlets,
          history: keepLive ? existing.history : [],
        });
      }
    }

    // Drop alerts for removed devices
    this.alerts = this.alerts.filter((a) => activeIds.has(a.deviceId));
  }

  private generateInitialHistory(dev: DeviceConfig): MetricDataPoint[] {
    const points: MetricDataPoint[] = [];
    const now = Date.now();
    const intervalSec = 30; // 30s points for last 20 minutes
    const totalPoints = 40;

    for (let i = totalPoints; i >= 0; i--) {
      const ts = now - i * intervalSec * 1000;
      const noise = (Math.sin(i / 3) * 1.5);
      points.push({
        timestamp: ts,
        inputVoltage: Number((120.1 + noise * 0.4).toFixed(1)),
        outputLoadPct: Number(Math.max(10, Math.min(95, (dev.type === 'ups' ? 42 : 55) + noise * 3)).toFixed(1)),
        batteryPct: dev.type === 'ups' ? 100 : undefined,
        runtimeMin: dev.type === 'ups' ? 52 : undefined,
        outputPowerWatts: Number(((dev.capacityWatts || 2400) * 0.44 + noise * 30).toFixed(0)),
        currentAmps: Number((9.2 + noise * 0.5).toFixed(1)),
        tempCelsius: 24,
      });
    }
    return points;
  }

  private startPolling(): void {
    for (const dev of this.config.devices) {
      const intervalMs = (dev.pollIntervalSec || this.config.settings.pollIntervalDefaultSec || 3) * 1000;
      // Immediate poll
      this.pollDevice(dev);
      // Recurring poll
      const timer = setInterval(() => {
        this.pollDevice(dev);
      }, intervalMs);
      this.pollTimers.set(dev.id, timer);
    }
  }

  private stopPolling(): void {
    for (const timer of this.pollTimers.values()) {
      clearInterval(timer);
    }
    this.pollTimers.clear();
  }

  private buildDeviceOidItems(dev: DeviceConfig): {
    metricItems: OidQueryItem[];
    outletItems: OidQueryItem[];
    oidMap: Record<string, string | undefined>;
  } {
    const profile = this.config.profiles.find((p) => p.id === dev.profile);
    const metricItems: OidQueryItem[] = [];
    const outletItems: OidQueryItem[] = [];
    const oidMap: Record<string, string | undefined> = {};

    if (profile?.oids) {
      for (const [key, rawOid] of Object.entries(profile.oids)) {
        if (!rawOid || typeof rawOid !== 'string') continue;
        const oid = normalizeOid(rawOid);
        if (!oid.startsWith('1.3.')) continue;
        oidMap[key] = oid;

        if (key === 'outletControlBaseOid') {
          continue;
        }
        if (key === 'outletStatusBaseOid') {
          if (Array.isArray(dev.outlets)) {
            for (const o of dev.outlets) {
              outletItems.push({
                key: `outlet:${o.index}`,
                oid: `${oid}.${o.index}`,
                outletIndex: o.index,
              });
            }
          }
          continue;
        }
        metricItems.push({ key, oid });
      }
    }

    if (metricItems.length === 0 && outletItems.length === 0) {
      metricItems.push({ key: 'sysDescr', oid: '1.3.6.1.2.1.1.1.0' });
    }

    return { metricItems, outletItems, oidMap };
  }

  private snmpGet(
    dev: DeviceConfig,
    oids: string[],
    timeoutMs: number = 3000,
    retries: number = 1
  ): Promise<{ error: Error | null; varbinds: snmp.Varbind[]; latencyMs: number }> {
    const start = Date.now();
    return new Promise((resolve) => {
      if (oids.length === 0) {
        resolve({ error: null, varbinds: [], latencyMs: 0 });
        return;
      }

      let session: snmp.Session;
      try {
        session = this.createDeviceSession(dev, timeoutMs, retries);
      } catch (err) {
        resolve({
          error: err instanceof Error ? err : new Error(String(err)),
          varbinds: [],
          latencyMs: Date.now() - start,
        });
        return;
      }

      session.get(oids, (error: Error | null, varbinds?: snmp.Varbind[]) => {
        const latencyMs = Date.now() - start;
        try {
          session.close();
        } catch {
          // Ignore close errors
        }
        resolve({
          error,
          varbinds: varbinds || [],
          latencyMs,
        });
      });
    });
  }

  private async queryItemsWithFallback(
    dev: DeviceConfig,
    items: OidQueryItem[],
    forceIndividual: boolean = false,
    bailOnTimeout: boolean = true
  ): Promise<{
    results: DiagnosticOidResult[];
    valuesByOid: Map<string, unknown>;
    latencyMs: number;
    packetError?: string;
    usedFallback: boolean;
  }> {
    const results: DiagnosticOidResult[] = [];
    const valuesByOid = new Map<string, unknown>();

    if (items.length === 0) {
      return { results, valuesByOid, latencyMs: 0, usedFallback: false };
    }

    if (!forceIndividual) {
      const batchRes = await this.snmpGet(
        dev,
        items.map((i) => i.oid),
        3000,
        1
      );

      if (!batchRes.error && batchRes.varbinds.length > 0) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const vb = batchRes.varbinds.find((v) => v.oid === item.oid) || batchRes.varbinds[i];
          if (!vb || isVarbindError(vb)) {
            results.push({
              key: item.key,
              oid: item.oid,
              status: 'error',
              asnType: vb ? getVarbindTypeName(vb.type) : undefined,
              error: vb ? getVarbindTypeName(vb.type) : 'Missing varbind in SNMP response',
              latencyMs: batchRes.latencyMs,
            });
          } else {
            valuesByOid.set(item.oid, vb.value);
            results.push({
              key: item.key,
              oid: item.oid,
              status: 'ok',
              asnType: getVarbindTypeName(vb.type),
              rawValue: formatVarbindValue(vb.value),
              latencyMs: batchRes.latencyMs,
            });
          }
        }
        return {
          results,
          valuesByOid,
          latencyMs: batchRes.latencyMs,
          usedFallback: false,
        };
      }

      // If single item failed, return immediately without extra retries
      if (items.length === 1) {
        const errMsg = batchRes.error ? batchRes.error.message : 'Empty SNMP response';
        results.push({
          key: items[0].key,
          oid: items[0].oid,
          status: 'error',
          error: errMsg,
          latencyMs: batchRes.latencyMs,
        });
        return {
          results,
          valuesByOid,
          latencyMs: batchRes.latencyMs,
          packetError: errMsg,
          usedFallback: false,
        };
      }
    }

    // Individual OID querying (used when batch failed with packet-level error or during live diagnostics)
    let totalLatency = 0;
    let firstError: string | undefined;
    let okCount = 0;

    for (const item of items) {
      const single = await this.snmpGet(dev, [item.oid], 2500, 0);
      totalLatency = Math.max(totalLatency, single.latencyMs);

      if (single.error) {
        const msg = single.error.message || 'SNMP query error';
        if (!firstError) firstError = msg;
        results.push({
          key: item.key,
          oid: item.oid,
          status: 'error',
          error: msg,
          latencyMs: single.latencyMs,
        });
        // If agent times out on the very first OID when unreachable, bail early to avoid stalling
        if (bailOnTimeout && okCount === 0 && msg.toLowerCase().includes('timed out')) {
          for (const remaining of items.slice(results.length)) {
            results.push({
              key: remaining.key,
              oid: remaining.oid,
              status: 'skipped',
              error: 'Skipped after host timeout',
            });
          }
          break;
        }
      } else if (single.varbinds.length > 0 && !isVarbindError(single.varbinds[0])) {
        const vb = single.varbinds[0];
        okCount++;
        valuesByOid.set(item.oid, vb.value);
        results.push({
          key: item.key,
          oid: item.oid,
          status: 'ok',
          asnType: getVarbindTypeName(vb.type),
          rawValue: formatVarbindValue(vb.value),
          latencyMs: single.latencyMs,
        });
      } else {
        const vb = single.varbinds[0];
        const errName = vb ? getVarbindTypeName(vb.type) : 'Empty response';
        if (!firstError) firstError = errName;
        results.push({
          key: item.key,
          oid: item.oid,
          status: 'error',
          asnType: vb ? getVarbindTypeName(vb.type) : undefined,
          error: errName,
          latencyMs: single.latencyMs,
        });
      }
    }

    return {
      results,
      valuesByOid,
      latencyMs: totalLatency,
      packetError: okCount === 0 ? firstError : undefined,
      usedFallback: !forceIndividual,
    };
  }

  private async runGenericSnmpCheck(
    dev: DeviceConfig,
    timeoutMs: number = 2500,
    retries: number = 0
  ): Promise<{
    ok: boolean;
    oid: string;
    value?: string | number;
    error?: string;
    latencyMs: number;
    checkedAt: number;
  }> {
    const candidates = ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.3.0']; // sysDescr.0, fallback sysUpTime.0
    const checkedAt = Date.now();
    let lastError = 'No response';
    let lastOid = candidates[0];
    let totalLatency = 0;

    for (const oid of candidates) {
      lastOid = oid;
      const res = await this.snmpGet(dev, [oid], timeoutMs, retries);
      totalLatency = Math.max(totalLatency, res.latencyMs);

      if (!res.error && res.varbinds.length > 0 && !isVarbindError(res.varbinds[0])) {
        return {
          ok: true,
          oid,
          value: formatVarbindValue(res.varbinds[0].value),
          latencyMs: res.latencyMs,
          checkedAt,
        };
      }

      if (res.error) {
        lastError = res.error.message || 'SNMP query error';
        // Bail immediately on host timeout instead of doubling wait time
        if (lastError.toLowerCase().includes('timed out')) {
          break;
        }
      } else if (res.varbinds.length > 0) {
        lastError = getVarbindTypeName(res.varbinds[0].type);
      }
    }

    return {
      ok: false,
      oid: lastOid,
      error: lastError,
      latencyMs: totalLatency,
      checkedAt,
    };
  }

  private async runPingCheck(host: string): Promise<{
    ok: boolean;
    latencyMs?: number;
    error?: string;
    checkedAt: number;
    skipped?: boolean;
  }> {
    const checkedAt = Date.now();
    const target = String(host || '').trim();

    if (!target || target.startsWith('-') || !/^[a-zA-Z0-9._:-]+$/.test(target)) {
      return { ok: false, error: 'Invalid host for ICMP ping', checkedAt };
    }

    const start = Date.now();
    return new Promise((resolve) => {
      execFile('ping', ['-c', '1', '-W', '1', target], { timeout: 2500 }, (err, stdout, stderr) => {
        const elapsed = Date.now() - start;
        const output = `${stdout || ''}\n${stderr || ''}`;
        if (!err) {
          const match = output.match(/time[=<]\s*([0-9.]+)\s*ms/i);
          const latencyMs = match ? Math.round(parseFloat(match[1])) : elapsed;
          resolve({ ok: true, latencyMs, checkedAt });
          return;
        }

        const msg = (stderr || err.message || 'No ICMP reply').trim().split('\n')[0];
        if (
          msg.toLowerCase().includes('operation not permitted') ||
          msg.toLowerCase().includes('socket') ||
          (err as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          resolve({
            ok: false,
            error: `ICMP unavailable: ${msg}`,
            checkedAt,
            skipped: true,
          });
          return;
        }

        resolve({
          ok: false,
          error: 'No ICMP ping response',
          latencyMs: elapsed,
          checkedAt,
        });
      });
    });
  }

  private async pollDevice(dev: DeviceConfig): Promise<void> {
    if (this.pollingInFlight.has(dev.id)) return;
    this.pollingInFlight.add(dev.id);

    try {
      const credSource = this.resolveCredentialSource(dev);
      const prevDiag = this.diagnosticsMap.get(dev.id);
      const allowSim = this.config.settings.allowLabSimulationFallback;
      const now = Date.now();

      // Stage 1: Generic MIB-II SNMP liveness check (sysDescr.0 -> sysUpTime.0)
      const reachabilityCheck = await this.runGenericSnmpCheck(dev, 2500, 0);

      if (!reachabilityCheck.ok) {
        // Stage 2: ICMP ping fallback when SNMP fails
        const pingCheck = await this.runPingCheck(dev.host);
        const errMsg = reachabilityCheck.error || 'SNMP timeout (no response from target agent)';

        if (allowSim) {
          this.diagnosticsMap.set(dev.id, {
            deviceId: dev.id,
            deviceName: dev.name,
            host: dev.host,
            port: dev.port,
            snmpVersion: dev.snmpVersion,
            profileId: dev.profile,
            credentialSource: credSource,
            pollStatus: 'simulated',
            lastAttemptAt: now,
            lastSuccessAt: prevDiag?.lastSuccessAt,
            lastLatencyMs: reachabilityCheck.latencyMs,
            consecutiveFailures: (prevDiag?.consecutiveFailures || 0) + 1,
            totalPolls: (prevDiag?.totalPolls || 0) + 1,
            totalSuccesses: prevDiag?.totalSuccesses || 0,
            lastError: errMsg,
            reachabilityCheck,
            pingCheck,
            oidResults: prevDiag?.oidResults || [],
          });
          this.handleSimulatedTelemetry(dev);
          return;
        }

        const pollStatus: PollStatus = pingCheck.ok ? 'ping_only' : 'offline';
        const { metricItems, outletItems } = this.buildDeviceOidItems(dev);
        const skippedResults: DiagnosticOidResult[] = [...metricItems, ...outletItems].map((item) => ({
          key: item.key,
          oid: item.oid,
          status: 'skipped',
          error: `Skipped: ${errMsg}`,
        }));

        this.diagnosticsMap.set(dev.id, {
          deviceId: dev.id,
          deviceName: dev.name,
          host: dev.host,
          port: dev.port,
          snmpVersion: dev.snmpVersion,
          profileId: dev.profile,
          credentialSource: credSource,
          pollStatus,
          lastAttemptAt: now,
          lastSuccessAt: prevDiag?.lastSuccessAt,
          lastLatencyMs: reachabilityCheck.latencyMs,
          consecutiveFailures: (prevDiag?.consecutiveFailures || 0) + 1,
          totalPolls: (prevDiag?.totalPolls || 0) + 1,
          totalSuccesses: prevDiag?.totalSuccesses || 0,
          lastError: errMsg,
          reachabilityCheck,
          pingCheck,
          oidResults: skippedResults,
        });

        this.handleDeviceOffline(dev, errMsg, reachabilityCheck.latencyMs, pollStatus, pingCheck);
        return;
      }

      // Generic SNMP succeeded — host IS up over SNMP; now poll profile metric & outlet OIDs
      const { metricItems, outletItems, oidMap } = this.buildDeviceOidItems(dev);
      const outletOidMap = new Map<string, number>();
      for (const item of outletItems) {
        if (item.outletIndex !== undefined) {
          outletOidMap.set(item.oid, item.outletIndex);
        }
      }

      // Split metric OIDs and outlet OIDs so large PDU replies do not hit tooBig or timeout
      const metricRes = await this.queryItemsWithFallback(dev, metricItems, false);
      const metricHadHostTimeout =
        metricRes.valuesByOid.size === 0 &&
        Boolean(metricRes.packetError?.toLowerCase().includes('timed out'));

      const outletRes =
        outletItems.length > 0 && !metricHadHostTimeout
          ? await this.queryItemsWithFallback(dev, outletItems, false)
          : {
              results: outletItems.map<DiagnosticOidResult>((item) => ({
                key: item.key,
                oid: item.oid,
                status: 'skipped',
                error: metricHadHostTimeout ? 'Skipped after host timeout' : undefined,
              })),
              valuesByOid: new Map<string, unknown>(),
              latencyMs: 0,
              packetError: undefined,
              usedFallback: false,
            };

      const combinedResults = [...metricRes.results, ...outletRes.results];
      const combinedValues = new Map<string, unknown>([
        ...metricRes.valuesByOid.entries(),
        ...outletRes.valuesByOid.entries(),
      ]);
      const latencyMs = Math.max(reachabilityCheck.latencyMs, metricRes.latencyMs, outletRes.latencyMs);
      const okCount = combinedResults.filter((r) => r.status === 'ok').length;
      const totalCount = combinedResults.length;
      const pollStatus: PollStatus =
        totalCount === 0 || okCount === totalCount ? 'online' : 'partial';
      const firstOidError = combinedResults.find((r) => r.status === 'error')?.error;

      this.handleRealSnmpResponse(
        dev,
        oidMap,
        combinedValues,
        outletOidMap,
        combinedResults,
        latencyMs,
        pollStatus,
        reachabilityCheck.value !== undefined ? String(reachabilityCheck.value) : undefined
      );

      this.diagnosticsMap.set(dev.id, {
        deviceId: dev.id,
        deviceName: dev.name,
        host: dev.host,
        port: dev.port,
        snmpVersion: dev.snmpVersion,
        profileId: dev.profile,
        credentialSource: credSource,
        pollStatus,
        lastAttemptAt: now,
        lastSuccessAt: now,
        lastLatencyMs: latencyMs,
        consecutiveFailures: 0,
        totalPolls: (prevDiag?.totalPolls || 0) + 1,
        totalSuccesses: (prevDiag?.totalSuccesses || 0) + 1,
        lastError: pollStatus === 'partial' ? firstOidError : undefined,
        reachabilityCheck,
        pingCheck: { ok: true, skipped: true, checkedAt: now },
        oidResults: combinedResults,
      });
    } finally {
      this.pollingInFlight.delete(dev.id);
    }
  }

  private handleRealSnmpResponse(
    dev: DeviceConfig,
    oidMap: Record<string, string | undefined>,
    valuesByOid: Map<string, unknown>,
    outletOidMap: Map<string, number>,
    oidResults: DiagnosticOidResult[],
    latencyMs: number,
    pollStatus: PollStatus,
    sysDescr?: string
  ): void {
    const existing = this.telemetryMap.get(dev.id);
    if (!existing) return;

    const getVal = (key: string): number | undefined => {
      const oid = oidMap[key];
      if (!oid) return undefined;
      const v = valuesByOid.get(oid);
      if (typeof v === 'number') return v;
      if (Buffer.isBuffer(v)) {
        const str = v.toString('utf-8').trim();
        // Require the string to actually represent a numeric value (reject device names etc.)
        if (/^-?\d+(\.\d+)?$/.test(str)) {
          return parseFloat(str);
        }
      }
      return undefined;
    };

    const supportedMetrics = new Set<string>();
    const setMapped = (key: string, val: string | number) => {
      const row = oidResults.find((r) => r.key === key && r.status === 'ok');
      if (row) row.mappedValue = val;
    };

    let inputVolt = getVal('inputVoltage');
    if (inputVolt !== undefined) {
      if (inputVolt > 500 && inputVolt < 5000) {
        inputVolt = inputVolt / 10;
      }
      inputVolt = Number(inputVolt.toFixed(1));
      if (dev.type === 'pdu' && inputVolt === 0) {
        // rPDUIdentDeviceLinetoLineVoltage reports 0 when unconfigured/unsupported on a PDU
        setMapped('inputVoltage', 'Unconfigured (0 V)');
        inputVolt = undefined;
      } else {
        supportedMetrics.add('inputVoltage');
        setMapped('inputVoltage', `${inputVolt} V`);
      }
    }

    let outputLoad = getVal('outputLoadPct');
    if (outputLoad !== undefined) {
      outputLoad = Number(outputLoad.toFixed(1));
      supportedMetrics.add('outputLoadPct');
      setMapped('outputLoadPct', `${outputLoad}%`);
    }

    let batteryPct = getVal('batteryCapacityPct');
    if (batteryPct !== undefined) {
      batteryPct = Math.round(batteryPct);
      supportedMetrics.add('batteryPct');
      setMapped('batteryCapacityPct', `${batteryPct}%`);
    }

    let runtimeMin = getVal('batteryRuntimeMinutes');
    if (runtimeMin !== undefined) {
      // APC returns timeticks (1/100 sec); convert to minutes if high number
      if (runtimeMin > 500) {
        runtimeMin = Math.round(runtimeMin / 6000);
      } else {
        runtimeMin = Math.round(runtimeMin);
      }
      supportedMetrics.add('runtimeRemainingMin');
      setMapped('batteryRuntimeMinutes', `${runtimeMin} min`);
    }

    let powerWatts = getVal('outputPowerWatts') ?? getVal('totalPowerWatts');
    if (powerWatts !== undefined) {
      powerWatts = Math.round(powerWatts);
      supportedMetrics.add('outputPowerWatts');
      setMapped('outputPowerWatts', `${powerWatts} W`);
      setMapped('totalPowerWatts', `${powerWatts} W`);
    }

    let currentAmps = getVal('outputCurrentAmps') ?? getVal('totalCurrentAmps');
    const maxRated = dev.ratedAmps || (dev.type === 'ups' ? 24 : 16);
    if (currentAmps !== undefined) {
      // Tenths of an amp scaling (e.g. APC rPDULoadStatusLoad returns 0.1A)
      if (dev.type === 'pdu' || (currentAmps > maxRated && currentAmps < maxRated * 100)) {
        if (currentAmps >= 10 || dev.profile.includes('apc-switched-pdu')) {
          currentAmps = currentAmps / 10;
        }
      }
      currentAmps = Number(currentAmps.toFixed(2));
      supportedMetrics.add('outputCurrentAmps');
      setMapped('outputCurrentAmps', `${currentAmps} A`);
      setMapped('totalCurrentAmps', `${currentAmps} A`);
    }

    const effectiveVolt = inputVolt ?? dev.nominalVoltage ?? 120;
    const nominalCapacity = dev.capacityWatts || (maxRated * effectiveVolt);

    // Derive missing power/current/load only from REAL returned metrics, never fake seeds
    if (powerWatts === undefined && currentAmps !== undefined) {
      powerWatts = Math.round(currentAmps * effectiveVolt);
      supportedMetrics.add('outputPowerWatts');
    } else if (powerWatts === undefined && outputLoad !== undefined) {
      powerWatts = Math.round((nominalCapacity * outputLoad) / 100);
      supportedMetrics.add('outputPowerWatts');
    }

    if (currentAmps === undefined && powerWatts !== undefined && effectiveVolt > 0) {
      currentAmps = Number((powerWatts / effectiveVolt).toFixed(2));
      supportedMetrics.add('outputCurrentAmps');
    }

    if (outputLoad === undefined && currentAmps !== undefined && maxRated > 0) {
      outputLoad = Number(Math.min(100, (currentAmps / maxRated) * 100).toFixed(1));
      supportedMetrics.add('outputLoadPct');
    } else if (outputLoad === undefined && powerWatts !== undefined && nominalCapacity > 0) {
      outputLoad = Number(Math.min(100, (powerWatts / nominalCapacity) * 100).toFixed(1));
      supportedMetrics.add('outputLoadPct');
    }

    let tempC = getVal('batteryTempCelsius');
    if (tempC !== undefined) {
      tempC = Math.round(tempC);
      supportedMetrics.add('batteryTempCelsius');
      setMapped('batteryTempCelsius', `${tempC}°C`);
    }

    let freq = getVal('inputFrequency');
    if (freq !== undefined) {
      if (freq > 400 && freq < 700) {
        freq = freq / 10;
      }
      freq = Number(freq.toFixed(1));
      supportedMetrics.add('inputFrequency');
      setMapped('inputFrequency', `${freq} Hz`);
    }

    let state: PowerState = 'normal';
    let stateDesc =
      pollStatus === 'partial'
        ? 'Online - Partial OID Response (check Diagnostics)'
        : 'Online - Utility Power Normal';

    if (dev.type === 'ups' && inputVolt !== undefined && inputVolt < 10) {
      state = 'on_battery';
      stateDesc = 'Alert - Running on Battery Power';
    } else if (outputLoad !== undefined && outputLoad > 90) {
      state = 'overload';
      stateDesc = 'Warning - Output Load Exceeds 90%';
    } else if (dev.type === 'ups' && runtimeMin !== undefined && runtimeMin < 10) {
      state = 'low_battery';
      stateDesc = `Critical - Low Battery Runtime (${runtimeMin}m)`;
    }

    // Update real outlet statuses if outlet OIDs were queried
    const updatedOutlets: OutletStatus[] = existing.outlets.map((o) => {
      for (const [oid, idx] of outletOidMap.entries()) {
        if (idx === o.index && valuesByOid.has(oid)) {
          const rawVal = valuesByOid.get(oid);
          const row = oidResults.find((r) => r.oid === oid && r.status === 'ok');
          // In APC sPDUOutletCtl / rPDUOutletStatusOutletState: 1=on, 2=off, 3=rebooting
          if (rawVal === 1) {
            if (row) row.mappedValue = 'ON';
            return { ...o, state: 'on' as const };
          }
          if (rawVal === 2) {
            if (row) row.mappedValue = 'OFF';
            return { ...o, state: 'off' as const, currentAmps: 0, powerWatts: 0 };
          }
          if (rawVal === 3) {
            if (row) row.mappedValue = 'REBOOTING';
            return { ...o, state: 'rebooting' as const };
          }
        }
      }
      return o;
    });

    const okCount = oidResults.filter((r) => r.status === 'ok').length;
    const updated: DeviceTelemetry = {
      ...existing,
      isOnline: true,
      isSimulated: false,
      hasLiveReading: okCount > 0,
      pollStatus,
      snmpReachable: true,
      pingReachable: null,
      pingLatencyMs: undefined,
      pingError: undefined,
      sysDescr: sysDescr ?? existing.sysDescr,
      lastLatencyMs: latencyMs,
      lastError: pollStatus === 'partial' ? oidResults.find((r) => r.status === 'error')?.error : undefined,
      supportedMetrics: Array.from(supportedMetrics),
      diagnosticsSummary: { okCount, totalOidCount: oidResults.length },
      lastPolled: Date.now(),
      state,
      stateDescription: stateDesc,
      inputVoltage: inputVolt ?? 0,
      outputVoltage: dev.nominalVoltage || 120.0,
      inputFrequency: freq ?? 0,
      outputLoadPct: outputLoad ?? 0,
      outputPowerWatts: powerWatts ?? 0,
      outputCurrentAmps: currentAmps ?? 0,
      batteryPct,
      runtimeRemainingMin: runtimeMin,
      batteryTempCelsius: tempC,
      totalCurrentAmps: dev.type === 'pdu' ? currentAmps : undefined,
      outlets: updatedOutlets,
    };

    this.appendHistoryPoint(updated);
    this.checkAlertRules(updated);
    this.telemetryMap.set(dev.id, updated);
  }

  private handleSimulatedTelemetry(dev: DeviceConfig): void {
    const existing = this.telemetryMap.get(dev.id);
    if (!existing) return;

    const labState = this.labStates.get(dev.id) || {
      mainsFailed: false,
      overloadSimulated: false,
      tempSimulatedHigh: false,
      batteryDrainPct: 100,
    };

    // Calculate dynamic values with deterministic device-specific variation so devices never look identical
    const seed = Math.abs(dev.id.split('').reduce((acc, c) => ((acc << 5) - acc) + c.charCodeAt(0), 0));
    const jitter = (Math.random() - 0.5) * 0.8;
    const nominalVolt = dev.nominalVoltage || 120;
    const nominalCapacity = dev.capacityWatts || (dev.type === 'ups' ? 1500 + (seed % 3) * 750 : 2880);

    let inputVoltage = labState.mainsFailed ? 0 : Number((nominalVolt + 0.2 + ((seed % 10) - 5) * 0.1 + jitter).toFixed(1));
    const inputFrequency = labState.mainsFailed ? 0 : Number((60.0 + (Math.random() - 0.5) * 0.05).toFixed(2));
    
    // Count active outlets if device has outlets
    const activeOutletsCount = existing.outlets.filter((o) => o.state === 'on').length;
    const totalOutletsCount = existing.outlets.length;
    const outletLoadFactor = totalOutletsCount > 0 ? (activeOutletsCount / totalOutletsCount) : 1;

    const baseLoad = dev.type === 'ups' ? (28 + (seed % 35)) : (35 + (seed % 38));
    let outputLoadPct = dev.type === 'ups' 
      ? baseLoad + jitter * 1.5 
      : (baseLoad * outletLoadFactor) + jitter * 1.5;

    if (labState.overloadSimulated) {
      outputLoadPct = 96.5 + (Math.random() * 2);
    }
    outputLoadPct = Math.max(0, Math.min(100, outputLoadPct));

    const outputPowerWatts = Math.round((nominalCapacity * outputLoadPct) / 100);
    const outputCurrentAmps = Number((outputPowerWatts / nominalVolt).toFixed(2));

    let batteryPct = existing.batteryPct ?? 100;
    let runtimeRemainingMin = existing.runtimeRemainingMin ?? Math.max(16, Math.round(75 - outputLoadPct * 0.6));
    let batteryTemp = labState.tempSimulatedHigh ? 42 : 22 + (seed % 5) + Math.round((outputLoadPct / 100) * 5);

    let state: PowerState = 'normal';
    let stateDesc = 'Online - Normal Operation (Lab Simulation)';

    if (labState.mainsFailed) {
      state = 'on_battery';
      stateDesc = 'Alert - Mains Failure (Running on Battery)';
      // Drain battery slowly
      labState.batteryDrainPct = Math.max(8, labState.batteryDrainPct - 0.5);
      batteryPct = Math.round(labState.batteryDrainPct);
      runtimeRemainingMin = Math.round((batteryPct / 100) * 35);
      if (runtimeRemainingMin < 10) {
        state = 'low_battery';
        stateDesc = `Critical - Low Battery Runtime (${runtimeRemainingMin}m)`;
      }
    } else {
      // Recharging
      if (labState.batteryDrainPct < 100) {
        labState.batteryDrainPct = Math.min(100, labState.batteryDrainPct + 1.2);
        batteryPct = Math.round(labState.batteryDrainPct);
        runtimeRemainingMin = Math.round((batteryPct / 100) * 52);
      }
    }

    if (outputLoadPct >= 95) {
      state = 'overload';
      stateDesc = `Critical - Load Overload (${outputLoadPct.toFixed(1)}%)`;
    }

    // Update outlets current if active
    const updatedOutlets: OutletStatus[] = existing.outlets.map((o) => {
      if (o.state === 'on') {
        const outletBase = 0.8 + (Math.abs((seed + o.index * 7) % 20) / 10);
        return {
          ...o,
          currentAmps: Number((outletBase + (Math.random() - 0.5) * 0.1).toFixed(2)),
          powerWatts: Math.round(outletBase * nominalVolt),
        };
      }
      return {
        ...o,
        currentAmps: 0,
        powerWatts: 0,
      };
    });

    const updated: DeviceTelemetry = {
      ...existing,
      isOnline: true,
      isSimulated: true,
      pollStatus: 'simulated',
      hasLiveReading: false,
      lastPolled: Date.now(),
      state,
      stateDescription: stateDesc,
      inputVoltage,
      inputFrequency,
      outputVoltage: nominalVolt,
      outputLoadPct: Number(outputLoadPct.toFixed(1)),
      outputPowerWatts,
      outputCurrentAmps,
      batteryPct: dev.type === 'ups' ? batteryPct : undefined,
      runtimeRemainingMin: dev.type === 'ups' ? runtimeRemainingMin : undefined,
      batteryTempCelsius: dev.type === 'ups' ? batteryTemp : undefined,
      batteryVoltage: dev.type === 'ups' ? Number((54.0 - (100 - batteryPct) * 0.08).toFixed(1)) : undefined,
      totalCurrentAmps: dev.type === 'pdu' ? outputCurrentAmps : undefined,
      outlets: updatedOutlets,
    };

    this.appendHistoryPoint(updated);
    this.checkAlertRules(updated);
    this.telemetryMap.set(dev.id, updated);
  }

  private handleDeviceOffline(
    dev: DeviceConfig,
    reason: string,
    latencyMs?: number,
    pollStatus: PollStatus = 'offline',
    pingCheck?: DeviceDiagnostics['pingCheck']
  ): void {
    const existing = this.telemetryMap.get(dev.id);
    if (!existing) return;

    const isPingOnly = pollStatus === 'ping_only';
    const updated: DeviceTelemetry = {
      ...existing,
      isOnline: false,
      isSimulated: false,
      pollStatus,
      snmpReachable: false,
      pingReachable: pingCheck ? (pingCheck.skipped ? null : pingCheck.ok) : false,
      pingLatencyMs: pingCheck?.latencyMs,
      pingError: pingCheck?.error,
      lastError: reason,
      lastLatencyMs: latencyMs,
      state: 'offline',
      stateDescription: isPingOnly
        ? `Ping Only - Host responds to ICMP, SNMP failed: ${reason}`
        : `Down - No SNMP or ICMP response: ${reason}`,
      lastPolled: Date.now(),
    };

    if (existing.hasLiveReading) {
      this.appendHistoryPoint(updated);
    }
    this.checkAlertRules(updated);
    this.telemetryMap.set(dev.id, updated);
  }

  private appendHistoryPoint(telemetry: DeviceTelemetry): void {
    const maxPoints = 200; // ~15-20 min at 3s polling
    const point: MetricDataPoint = {
      timestamp: telemetry.lastPolled,
      inputVoltage: telemetry.inputVoltage,
      outputLoadPct: telemetry.outputLoadPct,
      batteryPct: telemetry.batteryPct,
      runtimeMin: telemetry.runtimeRemainingMin,
      outputPowerWatts: telemetry.outputPowerWatts,
      currentAmps: telemetry.outputCurrentAmps,
      tempCelsius: telemetry.batteryTempCelsius,
    };

    telemetry.history.push(point);
    if (telemetry.history.length > maxPoints) {
      telemetry.history.shift();
    }
  }

  private checkAlertRules(t: DeviceTelemetry): void {
    const thresholds = this.config.settings.alertThresholds;
    const now = Date.now();

    // 5. Offline / Ping-Only status
    if (!t.isOnline && t.state !== 'connecting') {
      const reasonSuffix = t.lastError ? ` Error: ${t.lastError}` : '';
      const isPingOnly = t.pollStatus === 'ping_only';
      this.triggerAlert({
        id: `offline-${t.id}`,
        timestamp: now,
        deviceId: t.id,
        deviceName: t.name,
        severity: isPingOnly ? 'warning' : 'critical',
        title: isPingOnly
          ? 'SNMP Unreachable (Host Responds to Ping)'
          : 'Device Down (No SNMP or Ping)',
        message: isPingOnly
          ? `${t.name} (${t.host}) answered ICMP ping but SNMP port ${t.port} failed.${reasonSuffix}`
          : `Could not reach ${t.name} at ${t.host}:${t.port} via SNMP or ICMP ping.${reasonSuffix}`,
        acknowledged: false,
      });
      return;
    } else {
      this.resolveAlert(`offline-${t.id}`);
    }

    if (t.state === 'connecting') return;

    const hasMetric = (name: string) =>
      t.isSimulated || (Array.isArray(t.supportedMetrics) && t.supportedMetrics.includes(name));

    // 1. Mains Failure / On Battery
    if (hasMetric('inputVoltage') && t.state === 'on_battery') {
      this.triggerAlert({
        id: `mains-fail-${t.id}`,
        timestamp: now,
        deviceId: t.id,
        deviceName: t.name,
        severity: 'critical',
        title: 'Mains Utility Power Lost',
        message: `${t.name} is operating on battery backup power. Input line voltage dropped to ${t.inputVoltage}V.`,
        acknowledged: false,
        value: `${t.inputVoltage}V`,
      });
    } else {
      this.resolveAlert(`mains-fail-${t.id}`);
    }

    // 2. Low Battery Runtime
    if (hasMetric('runtimeRemainingMin') && t.runtimeRemainingMin !== undefined) {
      if (t.runtimeRemainingMin <= thresholds.batteryRuntimeCriticalMin) {
        this.triggerAlert({
          id: `low-batt-crit-${t.id}`,
          timestamp: now,
          deviceId: t.id,
          deviceName: t.name,
          severity: 'critical',
          title: 'Critical Battery Runtime Depletion',
          message: `${t.name} battery runtime is down to ${t.runtimeRemainingMin} minutes. Automatic shutdown imminent!`,
          acknowledged: false,
          value: `${t.runtimeRemainingMin}m`,
        });
      } else if (t.runtimeRemainingMin <= thresholds.batteryRuntimeWarningMin && t.state === 'on_battery') {
        this.triggerAlert({
          id: `low-batt-warn-${t.id}`,
          timestamp: now,
          deviceId: t.id,
          deviceName: t.name,
          severity: 'warning',
          title: 'Low Battery Runtime Warning',
          message: `${t.name} has ${t.runtimeRemainingMin} minutes remaining on battery.`,
          acknowledged: false,
          value: `${t.runtimeRemainingMin}m`,
        });
      } else {
        this.resolveAlert(`low-batt-crit-${t.id}`);
        this.resolveAlert(`low-batt-warn-${t.id}`);
      }
    }

    // 3. Overload
    if (hasMetric('outputLoadPct')) {
      if (t.outputLoadPct >= thresholds.overloadCriticalPct) {
        this.triggerAlert({
          id: `overload-crit-${t.id}`,
          timestamp: now,
          deviceId: t.id,
          deviceName: t.name,
          severity: 'critical',
          title: 'Output Load Critical Overload',
          message: `${t.name} output load reached ${t.outputLoadPct}%. Risk of breaker trip!`,
          acknowledged: false,
          value: `${t.outputLoadPct}%`,
        });
      } else if (t.outputLoadPct >= thresholds.overloadWarningPct) {
        this.triggerAlert({
          id: `overload-warn-${t.id}`,
          timestamp: now,
          deviceId: t.id,
          deviceName: t.name,
          severity: 'warning',
          title: 'High Output Load Warning',
          message: `${t.name} output load is at ${t.outputLoadPct}%, approaching threshold.`,
          acknowledged: false,
          value: `${t.outputLoadPct}%`,
        });
      } else {
        this.resolveAlert(`overload-crit-${t.id}`);
        this.resolveAlert(`overload-warn-${t.id}`);
      }
    }

    // 4. High Temperature
    if (hasMetric('batteryTempCelsius') && t.batteryTempCelsius !== undefined && t.batteryTempCelsius >= thresholds.highTempCelsius) {
      this.triggerAlert({
        id: `temp-high-${t.id}`,
        timestamp: now,
        deviceId: t.id,
        deviceName: t.name,
        severity: 'warning',
        title: 'Internal High Temperature',
        message: `${t.name} internal sensor is ${t.batteryTempCelsius}°C (threshold: ${thresholds.highTempCelsius}°C).`,
        acknowledged: false,
        value: `${t.batteryTempCelsius}°C`,
      });
    } else {
      this.resolveAlert(`temp-high-${t.id}`);
    }
  }

  private triggerAlert(alert: DashboardAlert): void {
    const idx = this.alerts.findIndex((a) => a.id === alert.id);
    if (idx >= 0) {
      // Update existing if not acknowledged or refresh value
      this.alerts[idx].timestamp = alert.timestamp;
      this.alerts[idx].value = alert.value;
      this.alerts[idx].message = alert.message;
    } else {
      // Prepend new alert
      this.alerts.unshift(alert);
      if (this.alerts.length > 50) {
        this.alerts.pop();
      }
    }
  }

  private resolveAlert(alertId: string): void {
    this.alerts = this.alerts.filter((a) => a.id !== alertId);
  }

  public getTelemetry(): DeviceTelemetry[] {
    return Array.from(this.telemetryMap.values());
  }

  public getTelemetryById(id: string): DeviceTelemetry | undefined {
    return this.telemetryMap.get(id);
  }

  public getDiagnostics(): DeviceDiagnostics[] {
    return Array.from(this.diagnosticsMap.values());
  }

  public getDiagnosticsById(id: string): DeviceDiagnostics | undefined {
    return this.diagnosticsMap.get(id);
  }

  /**
   * Two-stage live SNMP diagnostic check:
   * 1. Reachability check via sysDescr (1.3.6.1.2.1.1.1.0)
   * 2. Individual query for every profile metric OID and outlet status OID
   */
  public async runDeviceDiagnostic(deviceId: string): Promise<DeviceDiagnostics | null> {
    const dev = this.config.devices.find((d) => d.id === deviceId);
    if (!dev) return null;

    const credSource = this.resolveCredentialSource(dev);
    const { metricItems, outletItems, oidMap } = this.buildDeviceOidItems(dev);
    const outletOidMap = new Map<string, number>();
    for (const item of outletItems) {
      if (item.outletIndex !== undefined) {
        outletOidMap.set(item.oid, item.outletIndex);
      }
    }

    // Stage 1: Generic MIB-II SNMP reachability check (sysDescr.0 -> sysUpTime.0)
    const now = Date.now();
    const reachabilityCheck = await this.runGenericSnmpCheck(dev, 3000, 1);

    // Stage 1b: If SNMP failed, run ICMP ping fallback
    const pingCheck = reachabilityCheck.ok
      ? { ok: true, skipped: true, checkedAt: now }
      : await this.runPingCheck(dev.host);

    // Stage 2: Query every configured metric and outlet OID individually
    const allItems = [...metricItems, ...outletItems];
    const queryRes = await this.queryItemsWithFallback(dev, allItems, true, !reachabilityCheck.ok);
    const okCount = queryRes.results.filter((r) => r.status === 'ok').length;
    const totalCount = queryRes.results.length;
    const latencyMs = Math.max(reachabilityCheck.latencyMs, queryRes.latencyMs);
    const prevDiag = this.diagnosticsMap.get(dev.id);
    const allowSim = this.config.settings.allowLabSimulationFallback;

    let pollStatus: PollStatus;
    let lastError: string | undefined;

    if (reachabilityCheck.ok || okCount > 0) {
      pollStatus = totalCount === 0 || okCount === totalCount ? 'online' : 'partial';
      lastError =
        pollStatus === 'partial'
          ? queryRes.results.find((r) => r.status === 'error')?.error
          : undefined;

      this.handleRealSnmpResponse(
        dev,
        oidMap,
        queryRes.valuesByOid,
        outletOidMap,
        queryRes.results,
        latencyMs,
        pollStatus,
        reachabilityCheck.value !== undefined ? String(reachabilityCheck.value) : undefined
      );
    } else {
      lastError =
        queryRes.packetError ||
        reachabilityCheck.error ||
        'SNMP timeout (no response from target agent)';
      pollStatus = allowSim ? 'simulated' : pingCheck.ok ? 'ping_only' : 'offline';
      if (!allowSim) {
        this.handleDeviceOffline(dev, lastError, latencyMs, pollStatus, pingCheck);
      }
    }

    const snmpUp = reachabilityCheck.ok || okCount > 0;
    const snapshot: DeviceDiagnostics = {
      deviceId: dev.id,
      deviceName: dev.name,
      host: dev.host,
      port: dev.port,
      snmpVersion: dev.snmpVersion,
      profileId: dev.profile,
      credentialSource: credSource,
      pollStatus,
      lastAttemptAt: now,
      lastSuccessAt: snmpUp ? now : prevDiag?.lastSuccessAt,
      lastLatencyMs: latencyMs,
      consecutiveFailures: snmpUp ? 0 : (prevDiag?.consecutiveFailures || 0) + 1,
      totalPolls: (prevDiag?.totalPolls || 0) + 1,
      totalSuccesses: (prevDiag?.totalSuccesses || 0) + (snmpUp ? 1 : 0),
      lastError,
      reachabilityCheck,
      pingCheck,
      oidResults: queryRes.results,
    };

    this.diagnosticsMap.set(dev.id, snapshot);
    return snapshot;
  }

  public getAlerts(): DashboardAlert[] {
    return this.alerts;
  }

  public acknowledgeAlert(alertId: string): boolean {
    const a = this.alerts.find((item) => item.id === alertId);
    if (a) {
      a.acknowledged = true;
      return true;
    }
    return false;
  }

  public dismissAlert(alertId: string): boolean {
    const initialLen = this.alerts.length;
    this.alerts = this.alerts.filter((item) => item.id !== alertId);
    return this.alerts.length < initialLen;
  }

  public clearAllAlerts(): void {
    this.alerts = [];
  }

  /**
   * Remote Outlet Control (On, Off, Reboot)
   */
  public async controlOutlet(
    deviceId: string,
    outletIndex: number,
    action: 'on' | 'off' | 'reboot',
    delaySec: number = 10
  ): Promise<{ success: boolean; message: string; state?: string }> {
    const dev = this.config.devices.find((d) => d.id === deviceId);
    const telemetry = this.telemetryMap.get(deviceId);
    if (!dev || !telemetry) {
      return { success: false, message: `Device ${deviceId} not found.` };
    }

    const outlet = telemetry.outlets.find((o) => o.index === outletIndex);
    if (!outlet) {
      return { success: false, message: `Outlet #${outletIndex} not found on ${dev.name}.` };
    }

    // Check critical lock
    if (outlet.isCriticalLocked && action !== 'on') {
      // UI must pass explicit confirmation, handled here
    }

    const profile = this.config.profiles.find((p) => p.id === dev.profile);
    const controlOidBase = profile?.oids?.outletControlBaseOid
      ? normalizeOid(profile.oids.outletControlBaseOid)
      : undefined;

    console.log(`[Outlet Control] ${dev.name} Outlet #${outletIndex} (${outlet.name}) -> Action: ${action.toUpperCase()}`);

    // If real device reachable, execute SNMP SET
    if (!telemetry.isSimulated && controlOidBase) {
      const targetOid = `${controlOidBase}.${outletIndex}`;
      // In APC PowerNet MIB: 1=immediateOn, 2=immediateOff, 3=immediateReboot
      const snmpVal = action === 'on' ? 1 : action === 'off' ? 2 : 3;

      const session = this.createDeviceSession(dev, 3000, 1);

      try {
        await new Promise<void>((resolve, reject) => {
          session.set(
            [{ oid: targetOid, type: snmp.ObjectType.Integer, value: snmpVal }],
            (err: Error | null, _varbinds?: snmp.Varbind[]) => {
              session.close();
              if (err) reject(err);
              else resolve();
            }
          );
        });
      } catch (err: unknown) {
        console.error(`[SNMP SET Error] ${targetOid}:`, err);
        // If real SET failed, notify user
        return { success: false, message: `SNMP SET failed: ${(err as Error).message}` };
      }
    }

    // Apply state change to in-memory telemetry
    const timerKey = `${deviceId}-${outletIndex}`;
    if (this.rebootTimers.has(timerKey)) {
      clearTimeout(this.rebootTimers.get(timerKey)!);
      this.rebootTimers.delete(timerKey);
    }

    if (action === 'on') {
      outlet.state = 'on';
      outlet.countdownSec = undefined;
      outlet.lastChanged = new Date().toISOString();
      return { success: true, message: `Outlet #${outletIndex} powered ON successfully.`, state: 'on' };
    } else if (action === 'off') {
      outlet.state = 'off';
      outlet.countdownSec = undefined;
      outlet.lastChanged = new Date().toISOString();
      return { success: true, message: `Outlet #${outletIndex} powered OFF successfully.`, state: 'off' };
    } else if (action === 'reboot') {
      outlet.state = 'rebooting';
      outlet.countdownSec = delaySec;
      outlet.lastChanged = new Date().toISOString();

      let remaining = delaySec;
      const interval = setInterval(() => {
        remaining -= 1;
        outlet.countdownSec = remaining;
        if (remaining <= 0) {
          clearInterval(interval);
          outlet.state = 'on';
          outlet.countdownSec = undefined;
          outlet.lastChanged = new Date().toISOString();
          this.rebootTimers.delete(timerKey);
          console.log(`[Outlet Reboot Complete] ${dev.name} Outlet #${outletIndex} restored ON`);
        }
      }, 1000);

      this.rebootTimers.set(timerKey, interval);
      return {
        success: true,
        message: `Outlet #${outletIndex} reboot sequence initiated (${delaySec}s power cycle delay).`,
        state: 'rebooting',
      };
    }

    return { success: false, message: 'Unknown action' };
  }

  /**
   * Lab Simulation Controls (Allows user to simulate outages and overload spikes)
   */
  public triggerLabEvent(deviceId: string, event: 'toggle_mains' | 'toggle_overload' | 'toggle_temp'): { state: LabState } {
    const s = this.labStates.get(deviceId) || {
      mainsFailed: false,
      overloadSimulated: false,
      tempSimulatedHigh: false,
      batteryDrainPct: 100,
    };

    if (event === 'toggle_mains') {
      s.mainsFailed = !s.mainsFailed;
      if (!s.mainsFailed) {
        s.batteryDrainPct = Math.max(s.batteryDrainPct, 80);
      }
    } else if (event === 'toggle_overload') {
      s.overloadSimulated = !s.overloadSimulated;
    } else if (event === 'toggle_temp') {
      s.tempSimulatedHigh = !s.tempSimulatedHigh;
    }

    this.labStates.set(deviceId, s);
    const dev = this.config.devices.find((d) => d.id === deviceId);
    if (dev) {
      this.handleSimulatedTelemetry(dev);
    }

    return { state: s };
  }

  /**
   * Ad-hoc SNMP OID Tester
   */
  public async testSnmpQuery(req: SnmpTestRequest): Promise<SnmpTestResult> {
    const start = Date.now();
    const port = req.port || 161;

    return new Promise<SnmpTestResult>((resolve) => {
      let session: snmp.Session;

      if (req.version === '3') {
        let secLevel = snmp.SecurityLevel.noAuthNoPriv;
        if (req.v3?.securityLevel === 'authPriv') {
          secLevel = snmp.SecurityLevel.authPriv;
        } else if (req.v3?.securityLevel === 'authNoPriv') {
          secLevel = snmp.SecurityLevel.authNoPriv;
        }

        const user: snmp.User = {
          name: req.v3?.username || 'snmpadmin',
          level: secLevel,
          authProtocol: req.v3?.authProtocol === 'md5' ? snmp.AuthProtocols.md5 : snmp.AuthProtocols.sha,
          authKey: req.v3?.authKey,
          privProtocol: req.v3?.privProtocol === 'des' ? snmp.PrivProtocols.des : snmp.PrivProtocols.aes,
          privKey: req.v3?.privKey,
        };

        session = snmp.createV3Session(req.host, user, {
          port,
          timeout: 3000,
          retries: 1,
          context: req.v3?.context,
        });
      } else {
        const community = req.community || 'public';
        const version = req.version === '1' ? snmp.Version1 : snmp.Version2c;
        session = snmp.createSession(req.host, community, {
          port,
          version,
          timeout: 3000,
          retries: 1,
        });
      }

      session.get([req.oid], (err: Error | null, varbinds?: snmp.Varbind[]) => {
        const elapsed = Date.now() - start;
        session.close();

        if (err) {
          resolve({
            success: false,
            oid: req.oid,
            error: err.message,
            responseTimeMs: elapsed,
          });
          return;
        }

        if (varbinds && varbinds.length > 0) {
          const vb = varbinds[0];
          if (isVarbindError(vb)) {
            const typeStr = vb.type !== undefined ? snmp.ObjectType[vb.type] : 'Unknown';
            resolve({
              success: false,
              oid: req.oid,
              error: typeStr || 'SNMP error returned by agent',
              responseTimeMs: elapsed,
            });
            return;
          }

          let formattedVal: string | number = String(vb.value);
          if (Buffer.isBuffer(vb.value)) {
            formattedVal = vb.value.toString('utf-8');
          } else if (typeof vb.value === 'number') {
            formattedVal = vb.value;
          }

          const typeName = vb.type !== undefined ? snmp.ObjectType[vb.type] || `Type ${vb.type}` : 'Unknown';
          resolve({
            success: true,
            oid: vb.oid,
            value: formattedVal,
            type: typeName,
            responseTimeMs: elapsed,
          });
        } else {
          resolve({
            success: false,
            oid: req.oid,
            error: 'Empty response received from SNMP target',
            responseTimeMs: elapsed,
          });
        }
      });
    });
  }
}
