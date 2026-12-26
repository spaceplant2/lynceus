import React, { useEffect, useState, useCallback } from 'react';
import { DeviceDiagnostics, DeviceTelemetry } from '../types/power.ts';
import { useTheme } from '../context/ThemeContext.tsx';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  RefreshCw,
  X,
  Terminal,
  Clock
} from 'lucide-react';

interface DeviceDiagnosticsModalProps {
  device: DeviceTelemetry;
  onClose: () => void;
  onOpenInProbe?: (deviceId: string) => void;
  onDiagnosticUpdated?: () => void;
}

const credentialSourceLabel: Record<string, string> = {
  inline: 'Inline config (YAML)',
  vault: 'Encrypted Vault ID',
  missing_fallback: 'Missing (defaulted to public)',
};

export const DeviceDiagnosticsModal: React.FC<DeviceDiagnosticsModalProps> = ({
  device,
  onClose,
  onOpenInProbe,
  onDiagnosticUpdated,
}) => {
  const { theme } = useTheme();
  const [diag, setDiag] = useState<DeviceDiagnostics | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    setIsLoading(true);
    setFetchError(null);
    try {
      const res = await fetch(`/api/diagnostics/${encodeURIComponent(device.id)}`);
      const data = await res.json();
      if (res.ok && data.diagnostics) {
        setDiag(data.diagnostics);
      } else {
        setFetchError(data.error || 'Could not load device diagnostics.');
      }
    } catch (err: unknown) {
      setFetchError((err as Error).message || 'Network request failed.');
    } finally {
      setIsLoading(false);
    }
  }, [device.id]);

  useEffect(() => {
    loadSnapshot();
  }, [loadSnapshot]);

  const handleRunLiveCheck = async () => {
    setIsRunning(true);
    setFetchError(null);
    try {
      const res = await fetch(`/api/diagnostics/${encodeURIComponent(device.id)}/run`, {
        method: 'POST',
      });
      const data = await res.json();
      if (res.ok && data.diagnostics) {
        setDiag(data.diagnostics);
        if (onDiagnosticUpdated) onDiagnosticUpdated();
      } else {
        setFetchError(data.error || 'Live diagnostic check failed.');
      }
    } catch (err: unknown) {
      setFetchError((err as Error).message || 'Network request failed.');
    } finally {
      setIsRunning(false);
    }
  };

  const okCount = diag ? diag.oidResults.filter((r) => r.status === 'ok').length : 0;
  const totalOids = diag ? diag.oidResults.length : 0;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl max-h-[88vh] flex flex-col theme-card border theme-border rounded-lg shadow-2xl theme-text-main overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b theme-border theme-card-subtle flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className={`p-2 rounded ${theme.badgeBg} ${theme.accentText}`}>
              <Activity className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold theme-text-main tracking-tight">
                SNMP Diagnostics — {device.name}
              </h3>
              <div className="text-[11px] font-mono theme-text-muted mt-0.5 flex flex-wrap items-center gap-2">
                <span>{device.host}:{device.port}</span>
                <span aria-hidden="true" className="theme-text-dim">·</span>
                <span className="uppercase">{device.type}</span>
                {diag && (
                  <>
                    <span aria-hidden="true" className="theme-text-dim">·</span>
                    <span>SNMP v{diag.snmpVersion}</span>
                    <span aria-hidden="true" className="theme-text-dim">·</span>
                    <span>Profile: {diag.profileId}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <button
            onClick={onClose}
            aria-label="Close diagnostics"
            className="p-1.5 rounded border theme-border theme-text-muted hover:theme-text-main hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          {fetchError && (
            <div className="p-3 rounded border border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-200 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0" />
              <span>{fetchError}</span>
            </div>
          )}

          {isLoading ? (
            <div className="py-10 flex flex-col items-center justify-center theme-text-dim font-mono space-y-2">
              <RefreshCw className="w-5 h-5 animate-spin" style={{ color: theme.previewHex }} />
              <span>Loading SNMP diagnostics snapshot...</span>
            </div>
          ) : diag ? (
            <>
              {/* Connection Summary Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 rounded theme-card-subtle border theme-border">
                  <span className="text-[10px] uppercase tracking-wider theme-text-dim block">
                    Poll Status
                  </span>
                  <span
                    className={`text-sm font-mono font-bold uppercase ${
                      diag.pollStatus === 'online'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : diag.pollStatus === 'partial' || diag.pollStatus === 'ping_only'
                        ? 'text-amber-600 dark:text-amber-400'
                        : diag.pollStatus === 'offline'
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'theme-text-muted'
                    }`}
                  >
                    {diag.pollStatus === 'online'
                      ? 'UP'
                      : diag.pollStatus === 'partial'
                      ? 'DEGRADED'
                      : diag.pollStatus === 'ping_only'
                      ? 'PING ONLY'
                      : diag.pollStatus === 'offline'
                      ? 'DOWN'
                      : diag.pollStatus}
                  </span>
                  <span className="text-[10px] font-mono theme-text-muted block mt-0.5">
                    {totalOids > 0 ? `${okCount}/${totalOids} OIDs OK` : 'No OIDs yet'}
                  </span>
                </div>

                <div className="p-3 rounded theme-card-subtle border theme-border">
                  <span className="text-[10px] uppercase tracking-wider theme-text-dim block">
                    Credential Source
                  </span>
                  <span
                    className={`text-[11px] font-mono font-semibold block mt-0.5 ${
                      diag.credentialSource === 'missing_fallback'
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'theme-text-main'
                    }`}
                  >
                    {credentialSourceLabel[diag.credentialSource] || diag.credentialSource}
                  </span>
                  <span className="text-[10px] theme-text-dim block mt-0.5">
                    Secrets never exposed
                  </span>
                </div>

                <div className="p-3 rounded theme-card-subtle border theme-border">
                  <span className="text-[10px] uppercase tracking-wider theme-text-dim block">
                    Latency & Health
                  </span>
                  <span className="text-sm font-mono font-bold theme-text-main tabular-nums">
                    {diag.lastLatencyMs !== undefined ? `${diag.lastLatencyMs} ms` : '--'}
                  </span>
                  <span className="text-[10px] font-mono theme-text-muted block mt-0.5">
                    {diag.totalSuccesses}/{diag.totalPolls} polls OK
                  </span>
                </div>

                <div className="p-3 rounded theme-card-subtle border theme-border">
                  <span className="text-[10px] uppercase tracking-wider theme-text-dim block">
                    Last Attempt
                  </span>
                  <span className="text-[11px] font-mono font-semibold theme-text-main block mt-0.5">
                    {diag.lastAttemptAt
                      ? new Date(diag.lastAttemptAt).toLocaleTimeString()
                      : '--'}
                  </span>
                  <span className="text-[10px] font-mono theme-text-muted block mt-0.5">
                    {diag.consecutiveFailures > 0
                      ? `${diag.consecutiveFailures} consecutive fails`
                      : diag.lastSuccessAt
                      ? `OK ${new Date(diag.lastSuccessAt).toLocaleTimeString()}`
                      : 'Awaiting poll'}
                  </span>
                </div>
              </div>

              {/* Last Error Banner */}
              {diag.lastError && (
                <div
                  className={`p-3 rounded border font-mono text-[11px] flex items-start gap-2 ${
                    diag.pollStatus === 'partial' || diag.pollStatus === 'ping_only'
                      ? 'bg-amber-500/10 border-amber-500/40 text-amber-800 dark:text-amber-200'
                      : 'bg-rose-500/10 border-rose-500/40 text-rose-800 dark:text-rose-200'
                  }`}
                >
                  <AlertTriangle
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      diag.pollStatus === 'partial' || diag.pollStatus === 'ping_only'
                        ? 'text-amber-500'
                        : 'text-rose-500'
                    }`}
                  />
                  <div>
                    <span className="font-semibold block">
                      {diag.pollStatus === 'partial'
                        ? 'SNMP Up — One or More Profile OIDs Failed'
                        : diag.pollStatus === 'ping_only'
                        ? 'Host Responds to Ping — SNMP Failed'
                        : 'Last SNMP Error'}
                    </span>
                    <span className="break-all">{diag.lastError}</span>
                  </div>
                </div>
              )}

              {/* Reachability Check (Generic MIB-II + ICMP Ping Fallback) */}
              {(diag.reachabilityCheck || diag.pingCheck) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 font-mono text-[11px]">
                  {diag.reachabilityCheck && (
                    <div className="p-3 rounded border theme-border theme-card-subtle space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold theme-text-main flex items-center gap-1.5">
                          {diag.reachabilityCheck.ok ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                          )}
                          <span>SNMP Liveness ({diag.reachabilityCheck.oid})</span>
                        </span>
                        <span className="text-[10px] theme-text-dim shrink-0">
                          {diag.reachabilityCheck.latencyMs !== undefined
                            ? `${diag.reachabilityCheck.latencyMs} ms`
                            : ''}
                        </span>
                      </div>
                      {diag.reachabilityCheck.ok ? (
                        <p className="theme-text-muted break-all">{String(diag.reachabilityCheck.value ?? '')}</p>
                      ) : (
                        <p className="text-rose-600 dark:text-rose-400 break-all">
                          {diag.reachabilityCheck.error || 'Unreachable'}
                        </p>
                      )}
                    </div>
                  )}

                  {diag.pingCheck && (
                    <div className="p-3 rounded border theme-border theme-card-subtle space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold theme-text-main flex items-center gap-1.5">
                          {diag.pingCheck.skipped ? (
                            <Clock className="w-3.5 h-3.5 theme-text-dim shrink-0" />
                          ) : diag.pingCheck.ok ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                          )}
                          <span>ICMP Ping Fallback</span>
                        </span>
                        <span className="text-[10px] theme-text-dim shrink-0">
                          {!diag.pingCheck.skipped && diag.pingCheck.latencyMs !== undefined
                            ? `${diag.pingCheck.latencyMs} ms`
                            : ''}
                        </span>
                      </div>
                      {diag.pingCheck.skipped ? (
                        <p className="theme-text-dim break-all">
                          {diag.pingCheck.error || 'Skipped (SNMP responding)'}
                        </p>
                      ) : diag.pingCheck.ok ? (
                        <p className="text-emerald-600 dark:text-emerald-400">
                          Host responded to ICMP ping
                        </p>
                      ) : (
                        <p className="text-rose-600 dark:text-rose-400 break-all">
                          {diag.pingCheck.error || 'No ICMP response'}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Per-OID Result Table */}
              <div className="border theme-border rounded overflow-hidden">
                <div className="px-4 py-2 theme-card-subtle border-b theme-border flex items-center justify-between">
                  <span className="font-semibold theme-text-main">Per-OID Poll Results</span>
                  <span className="text-[11px] font-mono theme-text-dim">
                    {totalOids} configured OID{totalOids === 1 ? '' : 's'}
                  </span>
                </div>

                {diag.oidResults.length === 0 ? (
                  <div className="p-6 text-center theme-text-dim font-mono text-[11px]">
                    No poll results captured yet. Click &quot;Run Live Diagnostic Check&quot; below to test each OID individually.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-[11px] font-mono">
                      <thead>
                        <tr className="border-b theme-border theme-card-subtle theme-text-dim uppercase text-[10px]">
                          <th className="py-2 px-3">Key</th>
                          <th className="py-2 px-3">OID</th>
                          <th className="py-2 px-3">Status</th>
                          <th className="py-2 px-3">Type</th>
                          <th className="py-2 px-3">Raw Value / Error</th>
                          <th className="py-2 px-3 text-right">Mapped</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y theme-border">
                        {diag.oidResults.map((row) => (
                          <tr key={`${row.key}-${row.oid}`} className="hover:bg-slate-100/50 dark:hover:bg-slate-800/30">
                            <td className="py-2 px-3 theme-text-main font-medium whitespace-nowrap">
                              {row.key}
                            </td>
                            <td className="py-2 px-3 theme-text-muted whitespace-nowrap">
                              {row.oid}
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {row.status === 'ok' ? (
                                <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                  OK
                                </span>
                              ) : row.status === 'skipped' ? (
                                <span className="theme-text-dim font-medium flex items-center gap-1">
                                  <Clock className="w-3 h-3" />
                                  SKIP
                                </span>
                              ) : (
                                <span className="text-rose-600 dark:text-rose-400 font-semibold">
                                  ERR
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-amber-600 dark:text-amber-300 whitespace-nowrap">
                              {row.asnType || '--'}
                            </td>
                            <td className="py-2 px-3 break-all">
                              {row.status === 'ok' ? (
                                <span className="theme-text-main">
                                  {row.rawValue !== undefined ? String(row.rawValue) : '--'}
                                </span>
                              ) : (
                                <span className={row.status === 'skipped' ? 'theme-text-dim' : 'text-rose-600 dark:text-rose-400'}>
                                  {row.error || 'Error'}
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right theme-text-main whitespace-nowrap">
                              {row.mappedValue !== undefined ? String(row.mappedValue) : '--'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3 border-t theme-border theme-card-subtle flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {onOpenInProbe && (
              <button
                onClick={() => {
                  onOpenInProbe(device.id);
                  onClose();
                }}
                className="px-3 py-1.5 text-xs font-medium rounded border theme-border theme-card theme-text-muted hover:theme-text-main hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex items-center gap-1.5 cursor-pointer"
              >
                <Terminal className="w-3.5 h-3.5" style={{ color: theme.previewHex }} />
                <span>Open in Probe</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium rounded border theme-border hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Close
            </button>
            <button
              disabled={isRunning}
              onClick={handleRunLiveCheck}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded transition-colors flex items-center gap-1.5 cursor-pointer ${theme.primaryButtonClass} ${
                isRunning ? 'opacity-60 cursor-not-allowed' : ''
              }`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRunning ? 'animate-spin' : ''}`} />
              <span>{isRunning ? 'Running Check...' : 'Run Live Diagnostic Check'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
