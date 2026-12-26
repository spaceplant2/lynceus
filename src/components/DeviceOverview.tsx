import React, { useState } from 'react';
import { DeviceTelemetry } from '../types/power.ts';
import { MetricCard } from './MetricCard.tsx';
import { DeviceDiagnosticsModal } from './DeviceDiagnosticsModal.tsx';
import { useTheme } from '../context/ThemeContext.tsx';
import {
  Zap,
  Battery,
  BatteryCharging,
  Cpu,
  Server,
  Thermometer,
  Activity,
  AlertTriangle,
  Play,
  RotateCcw,
  Sliders,
  Check,
  Shield,
  Layers
} from 'lucide-react';

interface DeviceOverviewProps {
  telemetry: DeviceTelemetry[];
  onTriggerLabEvent: (deviceId: string, event: 'toggle_mains' | 'toggle_overload' | 'toggle_temp') => void;
  onNavigateToOutlets: (deviceId?: string) => void;
  onOpenInProbe?: (deviceId: string) => void;
  onRefreshTelemetry?: () => void;
}

function hasDeviceMetric(dev: DeviceTelemetry, key: string): boolean {
  if (dev.isSimulated) return true;
  if (!dev.hasLiveReading) return false;
  return Array.isArray(dev.supportedMetrics) && dev.supportedMetrics.includes(key);
}

export const DeviceOverview: React.FC<DeviceOverviewProps> = ({
  telemetry,
  onTriggerLabEvent,
  onNavigateToOutlets,
  onOpenInProbe,
  onRefreshTelemetry,
}) => {
  const { theme } = useTheme();
  const [diagDeviceId, setDiagDeviceId] = useState<string | null>(null);

  // Deduplicate telemetry by id to guarantee unique device rendering and accurate aggregates
  const uniqueDevices = Array.from(new Map(telemetry.map((d) => [d.id, d])).values());

  // Compute aggregate stats across devices (using only real/simulated available readings)
  const upsDevices = uniqueDevices.filter((d) => d.type === 'ups');
  const devicesWithPower = uniqueDevices.filter((d) => hasDeviceMetric(d, 'outputPowerWatts'));
  const devicesWithVolt = uniqueDevices.filter((d) => hasDeviceMetric(d, 'inputVoltage'));
  const upsWithRuntime = upsDevices.filter(
    (d) => hasDeviceMetric(d, 'runtimeRemainingMin') && d.runtimeRemainingMin !== undefined
  );

  const totalPowerWatts = devicesWithPower.reduce((sum, d) => sum + (d.outputPowerWatts || 0), 0);
  const totalPowerKw = devicesWithPower.length > 0 ? (totalPowerWatts / 1000).toFixed(2) : '--';

  const avgInputVolt = devicesWithVolt.length > 0
    ? (devicesWithVolt.reduce((sum, d) => sum + d.inputVoltage, 0) / devicesWithVolt.length).toFixed(1)
    : '--';

  const minBatteryRuntime = upsWithRuntime.length > 0
    ? Math.min(...upsWithRuntime.map((d) => d.runtimeRemainingMin ?? 999))
    : null;

  const totalOutlets = uniqueDevices.reduce((sum, d) => sum + (d.outlets?.length || 0), 0);
  const activeOutlets = uniqueDevices.reduce(
    (sum, d) => sum + (d.outlets || []).filter((o) => o.state === 'on').length,
    0
  );

  const activeDiagDevice = diagDeviceId
    ? uniqueDevices.find((d) => d.id === diagDeviceId) || null
    : null;

  return (
    <div className="space-y-6">
      {/* 1. Aggregate Power Strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <MetricCard
          label="Total Active Load"
          value={totalPowerKw}
          unit="kW"
          subtext={
            devicesWithPower.length > 0
              ? `${totalPowerWatts.toLocaleString()} Watts aggregate`
              : 'Awaiting live readings'
          }
          status={totalPowerWatts > 4500 ? 'warning' : 'normal'}
          icon={<Zap className="w-4 h-4" />}
        />
        <MetricCard
          label="Average Input Line"
          value={avgInputVolt}
          unit="VAC"
          subtext={
            devicesWithVolt.length > 0
              ? `${devicesWithVolt.length} reporting node${devicesWithVolt.length === 1 ? '' : 's'}`
              : 'No voltage OID reporting'
          }
          status={
            avgInputVolt !== '--' && (Number(avgInputVolt) < 110 || Number(avgInputVolt) > 126)
              ? 'warning'
              : 'normal'
          }
          icon={<Activity className="w-4 h-4" />}
        />
        <MetricCard
          label="Min Battery Runtime"
          value={minBatteryRuntime !== null && minBatteryRuntime < 999 ? minBatteryRuntime : '--'}
          unit="min"
          subtext={upsDevices.length > 0 ? `${upsDevices.length} UPS nodes active` : 'No UPS nodes'}
          status={minBatteryRuntime !== null && minBatteryRuntime < 15 ? 'critical' : 'normal'}
          icon={<Battery className="w-4 h-4" />}
        />
        <MetricCard
          label="Switched Outlets"
          value={`${activeOutlets} / ${totalOutlets}`}
          unit="Active"
          subtext={`${totalOutlets - activeOutlets} currently powered down`}
          status="normal"
          icon={<Layers className="w-4 h-4" />}
        />
      </div>

      {/* 2. Device Cards Header */}
      <div className="flex items-center justify-between border-b theme-border pb-3">
        <h2 className="text-base font-semibold theme-text-main tracking-tight">Monitored Infrastructure</h2>
      </div>

      {/* 3. Device Cards Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {uniqueDevices.map((dev) => {
          const isUPS = dev.type === 'ups';
          const isOffline = dev.state === 'offline';
          const isConnecting = dev.state === 'connecting';
          const isPartial = dev.pollStatus === 'partial';
          const isPingOnly = dev.pollStatus === 'ping_only';
          const isDown = dev.pollStatus === 'offline';
          const snmpOk = dev.snmpReachable ?? (dev.isOnline && !isConnecting);
          const pingState = dev.pingReachable; // true = pong, false = fail, null/undefined = skipped or unknown
          const hasLoad = hasDeviceMetric(dev, 'outputLoadPct');
          const hasPower = hasDeviceMetric(dev, 'outputPowerWatts');
          const hasVolt = hasDeviceMetric(dev, 'inputVoltage');
          const hasFreq = hasDeviceMetric(dev, 'inputFrequency');
          const hasAmps = hasDeviceMetric(dev, 'outputCurrentAmps');
          const hasBatt = hasDeviceMetric(dev, 'batteryPct');
          const hasTemp = hasDeviceMetric(dev, 'batteryTempCelsius');
          const isOverload = hasLoad && dev.outputLoadPct >= 80;
          const isOnBattery = dev.state === 'on_battery';

          const cardBorder = isDown
            ? 'border-rose-500/60 bg-rose-500/5'
            : isPingOnly
            ? 'border-amber-500/60 bg-amber-500/5'
            : isOnBattery
            ? 'border-amber-500/60 bg-amber-500/10'
            : isOverload
            ? 'border-rose-500/60 bg-rose-500/10'
            : 'theme-card border';

          const statusLabel = isPingOnly
            ? 'PING ONLY'
            : isDown || isOffline
            ? 'DOWN'
            : isConnecting
            ? 'CONNECTING'
            : isOnBattery
            ? 'ON BATTERY'
            : dev.state === 'overload'
            ? 'OVERLOAD'
            : dev.state === 'low_battery'
            ? 'LOW BATTERY'
            : isPartial
            ? 'DEGRADED'
            : 'UP';

          const statusColor =
            isDown || (isOffline && !isPingOnly) || dev.state === 'overload' || dev.state === 'low_battery'
              ? 'text-rose-500 dark:text-rose-400'
              : isPingOnly || isOnBattery || isPartial
              ? 'text-amber-500 dark:text-amber-400'
              : isConnecting
              ? 'theme-text-muted'
              : 'text-emerald-600 dark:text-emerald-400';

          const snmpDotClass = isConnecting
            ? 'bg-slate-400'
            : snmpOk
            ? 'bg-emerald-500'
            : 'bg-rose-500';

          const pingDotClass = isConnecting || pingState === null || pingState === undefined
            ? 'bg-slate-400/60'
            : pingState
            ? 'bg-emerald-500'
            : 'bg-rose-500';

          const pingTitle = isConnecting
            ? 'Ping: pending'
            : snmpOk && (pingState === null || pingState === undefined)
            ? 'Ping: skipped (SNMP responding)'
            : pingState === true
            ? `Ping: reachable${dev.pingLatencyMs !== undefined ? ` (${dev.pingLatencyMs}ms)` : ''}`
            : pingState === false
            ? `Ping: unreachable${dev.pingError ? ` (${dev.pingError})` : ''}`
            : `Ping: ${dev.pingError || 'unavailable'}`;

          return (
            <div
              key={dev.id}
              className={`rounded transition-all p-5 flex flex-col justify-between shadow-xs ${cardBorder}`}
            >
              <div>
                {/* Header Row */}
                <div className="flex items-start justify-between gap-3 mb-4">
                  <div className="flex items-start gap-3">
                    <div
                      className={`p-2 rounded ${
                        isUPS
                          ? `${theme.badgeBg} ${theme.accentText}`
                          : 'bg-indigo-500/10 text-indigo-500 dark:text-indigo-400'
                      }`}
                    >
                      {isUPS ? <Server className="w-5 h-5" /> : <Cpu className="w-5 h-5" />}
                    </div>
                    <div>
                      <h3 className="text-sm font-semibold theme-text-main tracking-tight">
                        {dev.name}
                      </h3>
                      <div className="text-xs theme-text-muted font-mono mt-0.5 flex flex-wrap items-center gap-2">
                        <span>{dev.host}:{dev.port}</span>
                        <span aria-hidden="true" className="theme-text-dim">·</span>
                        <span className="uppercase">{dev.type}</span>
                        <span aria-hidden="true" className="theme-text-dim">·</span>
                        <span>
                          {dev.isSimulated
                            ? 'Lab Simulator'
                            : dev.lastLatencyMs !== undefined && !isConnecting
                            ? `Physical SNMP (${dev.lastLatencyMs}ms)`
                            : 'Physical SNMP'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Status Indicator + SNMP/Ping Dots */}
                  <div className="text-right shrink-0">
                    <span className={`text-xs font-mono font-medium ${statusColor}`}>
                      {statusLabel}
                    </span>
                    <div className="flex items-center justify-end gap-2 mt-1 text-[10px] font-mono">
                      <span
                        className="inline-flex items-center gap-1 theme-text-muted"
                        title={
                          isConnecting
                            ? 'SNMP: pending'
                            : snmpOk
                            ? `SNMP: responding${dev.lastLatencyMs !== undefined ? ` (${dev.lastLatencyMs}ms)` : ''}`
                            : `SNMP: failed${dev.lastError ? ` (${dev.lastError})` : ''}`
                        }
                      >
                        <span className={`w-1.5 h-1.5 rounded-full ${snmpDotClass}`} />
                        <span>SNMP</span>
                      </span>
                      <span
                        className="inline-flex items-center gap-1 theme-text-muted"
                        title={pingTitle}
                      >
                        <span className={`w-1.5 h-1.5 rounded-full ${pingDotClass}`} />
                        <span>PING</span>
                      </span>
                    </div>
                    <p className="text-[10px] theme-text-dim font-mono mt-0.5">
                      Updated {new Date(dev.lastPolled).toLocaleTimeString()}
                    </p>
                  </div>
                </div>

                {/* Inline Error Hint for Down / Ping Only / Degraded */}
                {(isOffline || isPingOnly || isPartial) && dev.lastError && (
                  <div
                    className={`mb-3 px-2.5 py-1.5 rounded border text-[11px] font-mono flex items-center justify-between gap-2 ${
                      isPartial || isPingOnly
                        ? 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300'
                        : 'bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    <span className="truncate" title={dev.lastError}>
                      {isPartial && dev.diagnosticsSummary
                        ? `SNMP up · ${dev.diagnosticsSummary.okCount}/${dev.diagnosticsSummary.totalOidCount} OIDs OK · ${dev.lastError}`
                        : isPingOnly
                        ? `Ping OK${dev.pingLatencyMs !== undefined ? ` (${dev.pingLatencyMs}ms)` : ''} · SNMP error: ${dev.lastError}`
                        : `Last error: ${dev.lastError}`}
                    </span>
                    <button
                      onClick={() => setDiagDeviceId(dev.id)}
                      className="underline shrink-0 cursor-pointer hover:opacity-80"
                    >
                      Inspect
                    </button>
                  </div>
                )}

                {/* Primary Metrics Gauges / Progress */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 my-4">
                  {/* Metric 1: Output Load */}
                  <div className="p-2.5 rounded theme-card-subtle border theme-border">
                    <span className="text-[10px] theme-text-dim font-medium uppercase tracking-wider block">
                      Output Load
                    </span>
                    <span className="text-lg font-bold font-mono theme-text-main tabular-nums">
                      {hasLoad ? `${dev.outputLoadPct}%` : '--'}
                    </span>
                    <div className="w-full bg-slate-200 dark:bg-slate-800 h-1 rounded mt-1.5 overflow-hidden">
                      <div
                        className="h-full transition-all duration-500"
                        style={{
                          width: hasLoad ? `${Math.min(100, dev.outputLoadPct)}%` : '0%',
                          backgroundColor:
                            dev.outputLoadPct > 90
                              ? '#ef4444'
                              : dev.outputLoadPct > 75
                              ? '#f59e0b'
                              : theme.chartPrimary,
                        }}
                      />
                    </div>
                    <span className="text-[10px] theme-text-muted font-mono mt-1 block">
                      {hasPower ? `${dev.outputPowerWatts} W` : '--'}
                    </span>
                  </div>

                  {/* Metric 2: Input Voltage */}
                  <div className="p-2.5 rounded theme-card-subtle border theme-border">
                    <span className="text-[10px] theme-text-dim font-medium uppercase tracking-wider block">
                      Input Line
                    </span>
                    <span className="text-lg font-bold font-mono theme-text-main tabular-nums">
                      {hasVolt ? (
                        <>
                          {dev.inputVoltage}
                          <span className="text-xs theme-text-muted font-normal ml-0.5">V</span>
                        </>
                      ) : (
                        '--'
                      )}
                    </span>
                    <div className="w-full bg-slate-200 dark:bg-slate-800 h-1 rounded mt-1.5 overflow-hidden">
                      <div
                        className="h-full transition-all duration-500"
                        style={{
                          width: hasVolt ? `${Math.min(100, (dev.inputVoltage / 130) * 100)}%` : '0%',
                          backgroundColor:
                            dev.inputVoltage === 0
                              ? '#ef4444'
                              : dev.inputVoltage < 110
                              ? '#f59e0b'
                              : '#10b981',
                        }}
                      />
                    </div>
                    <span className="text-[10px] theme-text-muted font-mono mt-1 block">
                      {hasFreq ? `${dev.inputFrequency} Hz` : dev.isSimulated ? `${dev.inputFrequency} Hz` : '--'}
                    </span>
                  </div>

                  {/* Metric 3: Current Draw */}
                  <div className="p-2.5 rounded theme-card-subtle border theme-border">
                    <span className="text-[10px] theme-text-dim font-medium uppercase tracking-wider block">
                      Current Draw
                    </span>
                    <span className="text-lg font-bold font-mono theme-text-main tabular-nums">
                      {hasAmps ? (
                        <>
                          {dev.outputCurrentAmps}
                          <span className="text-xs theme-text-muted font-normal ml-0.5">A</span>
                        </>
                      ) : (
                        '--'
                      )}
                    </span>
                    <div className="w-full bg-slate-200 dark:bg-slate-800 h-1 rounded mt-1.5 overflow-hidden">
                      <div
                        className="h-full bg-indigo-500 transition-all duration-500"
                        style={{
                          width: hasAmps
                            ? `${Math.min(100, (dev.outputCurrentAmps / (dev.ratedAmps || 16)) * 100)}%`
                            : '0%',
                        }}
                      />
                    </div>
                    <span className="text-[10px] theme-text-muted font-mono mt-1 block">
                      Rated: {dev.ratedAmps || 16}A Max
                    </span>
                  </div>

                  {/* Metric 4: Battery or Temperature */}
                  <div className="p-2.5 rounded theme-card-subtle border theme-border">
                    <span className="text-[10px] theme-text-dim font-medium uppercase tracking-wider block">
                      {isUPS ? 'Battery State' : 'Internal Sensor'}
                    </span>
                    <span className="text-lg font-bold font-mono theme-text-main tabular-nums">
                      {isUPS
                        ? hasBatt && dev.batteryPct !== undefined
                          ? `${dev.batteryPct}%`
                          : '--'
                        : hasTemp && dev.batteryTempCelsius !== undefined
                        ? `${dev.batteryTempCelsius}°C`
                        : dev.isSimulated
                        ? `${dev.batteryTempCelsius || 24}°C`
                        : '--'}
                    </span>
                    <div className="w-full bg-slate-200 dark:bg-slate-800 h-1 rounded mt-1.5 overflow-hidden">
                      <div
                        className="h-full transition-all duration-500"
                        style={{
                          width: isUPS
                            ? hasBatt && dev.batteryPct !== undefined
                              ? `${dev.batteryPct}%`
                              : '0%'
                            : hasTemp || dev.isSimulated
                            ? '70%'
                            : '0%',
                          backgroundColor: isUPS
                            ? dev.batteryPct && dev.batteryPct < 20
                              ? '#ef4444'
                              : dev.batteryPct && dev.batteryPct < 50
                              ? '#f59e0b'
                              : '#10b981'
                            : theme.chartPrimary,
                        }}
                      />
                    </div>
                    <span className="text-[10px] theme-text-muted font-mono mt-1 block">
                      {isUPS
                        ? `${dev.runtimeRemainingMin ?? '--'}m runtime`
                        : `${dev.outlets.length} Outlets`}
                    </span>
                  </div>
                </div>

                {/* Switched Outlets Strip (if device has outlets) */}
                {dev.outlets.length > 0 && (
                  <div className="border-t theme-border pt-3">
                    <div className="flex items-center justify-between text-xs mb-2">
                      <span className="theme-text-muted font-medium">
                        Switched Outlets ({dev.outlets.filter((o) => o.state === 'on').length}/{dev.outlets.length} Powered)
                      </span>
                      <button
                        onClick={() => onNavigateToOutlets(dev.id)}
                        className={`font-medium transition-colors cursor-pointer ${theme.accentText} hover:opacity-80`}
                      >
                        Manage Outlets →
                      </button>
                    </div>

                    <div className="grid grid-cols-4 sm:grid-cols-8 gap-1.5">
                      {dev.outlets.map((o) => (
                        <div
                          key={o.index}
                          title={`${o.name} (${o.equipment || 'Unassigned'}) - ${o.state.toUpperCase()}`}
                          className={`p-1 rounded text-center font-mono text-[11px] border cursor-pointer transition-colors ${
                            o.state === 'on'
                              ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20'
                              : o.state === 'rebooting'
                              ? 'bg-amber-500/10 border-amber-500/40 text-amber-700 dark:text-amber-300 animate-pulse'
                              : 'bg-slate-100 dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-400 dark:text-slate-500'
                          }`}
                          onClick={() => onNavigateToOutlets(dev.id)}
                        >
                          <div className="text-[9px] theme-text-dim">#{o.index}</div>
                          <div className="font-bold">{o.state === 'on' ? 'ON' : o.state === 'rebooting' ? 'CYC' : 'OFF'}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Footer with Diagnostics & Lab Simulation Triggers */}
              <div className="border-t theme-border pt-3 mt-4 flex flex-wrap items-center justify-between gap-2 text-xs">
                <button
                  onClick={() => setDiagDeviceId(dev.id)}
                  title="Inspect SNMP connection status, latency, last error, and per-OID responses"
                  className="px-2 py-1 rounded font-mono text-[11px] border theme-border theme-card theme-text-muted hover:theme-text-main hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex items-center gap-1.5 cursor-pointer"
                >
                  <Activity className="w-3 h-3" style={{ color: theme.previewHex }} />
                  <span>Diagnostics</span>
                </button>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => onTriggerLabEvent(dev.id, 'toggle_mains')}
                    title="Simulate loss of line voltage to test alarm triggers"
                    className={`px-2 py-1 rounded font-mono text-[11px] border transition-colors cursor-pointer ${
                      isOnBattery
                        ? 'bg-amber-500/20 border-amber-500/50 text-amber-700 dark:text-amber-200'
                        : 'theme-card border theme-border theme-text-muted hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {isOnBattery ? 'Restore Line VAC' : 'Simulate Outage'}
                  </button>
                  <button
                    onClick={() => onTriggerLabEvent(dev.id, 'toggle_overload')}
                    title="Simulate load exceeding 95% to test overload breaker warning"
                    className={`px-2 py-1 rounded font-mono text-[11px] border transition-colors cursor-pointer ${
                      isOverload
                        ? 'bg-rose-500/20 border-rose-500/50 text-rose-700 dark:text-rose-200'
                        : 'theme-card border theme-border theme-text-muted hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {isOverload ? 'Normalize Load' : 'Test Overload'}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {activeDiagDevice && (
        <DeviceDiagnosticsModal
          device={activeDiagDevice}
          onClose={() => setDiagDeviceId(null)}
          onOpenInProbe={onOpenInProbe}
          onDiagnosticUpdated={onRefreshTelemetry}
        />
      )}
    </div>
  );
};
