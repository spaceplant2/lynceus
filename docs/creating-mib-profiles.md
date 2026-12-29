# Creating a Custom MIB Profile

This guide walks through inspecting a vendor `.mib` file, verifying which OIDs a real UPS or PDU actually returns, and adding a reusable profile to Lynceus in `config/profiles.yaml`.

---

## 1. Choose a MIB Inspection Tool

### Browser-Based (Quick Lookup)
* **[Toolster MIB Viewer](https://toolster.net/mib_viewer)** — Useful for uploading a `.mib` file quickly and browsing its tree structure, descriptions, and numeric OIDs without installing anything locally.

### Locally Installed (Recommended for Live Verification)
Local tools let you parse the `.mib` file **and** test those exact OIDs directly against your hardware over the LAN:

* **Net-SNMP CLI (`snmpwalk`, `snmpget`, `snmptranslate`)** — Best all-around option on Linux, macOS, and WSL.
  * **Debian / Ubuntu:**
    ```bash
    sudo apt install snmp snmp-mibs-downloader
    ```
  * **RHEL / Fedora:**
    ```bash
    sudo dnf install net-snmp-utils
    ```
  * **macOS (Homebrew):**
    ```bash
    brew install net-snmp
    ```
  * **Alpine:**
    ```bash
    apk add net-snmp-tools
    ```
* **iReasoning MIB Browser** (Windows / macOS / Linux GUI) — Load vendor MIBs, browse the tree visually, run `GET`/`WALK`, and test `SET` values (free Personal Edition available).
* **ManageEngine MIB Browser** (Windows / Linux GUI) — Similar graphical MIB tree explorer with live SNMP v1/v2c/v3 querying.

---

## 2. Install or Reference the Vendor MIB File

Keep the vendor `.mib` file in a local folder (for example, `~/mibs/`) so `net-snmp` can load it without changing system defaults:

```bash
# Example: check a single symbol's numeric OID and description
snmptranslate -M +~/mibs -m +PowerNet-MIB -On -Td PowerNet-MIB::rPDULoadStatusLoad
```

Flags:
* `-M +~/mibs` adds your MIB directory to the search path.
* `-m +PowerNet-MIB` loads the vendor MIB module name (found on the `DEFINITIONS ::= BEGIN` line at the top of the `.mib` file).
* `-On` prints the numeric OID (Lynceus uses numeric OIDs without a leading dot).
* `-Td` prints the full definition, data type, scaling notes, and enum values.

> **Tip:** If a vendor MIB imports standard MIBs that aren't installed yet (like `SNMPv2-SMI` or `RFC1213-MIB`), either install `snmp-mibs-downloader` or place the missing dependency files in the same `~/mibs` folder.

---

## 3. Walk the Live Device

Vendor MIB files cover *every* model in a product family, so many OIDs listed in the file will return `NoSuchName`, `noSuchObject`, or `noSuchInstance` on a specific unit or older firmware. Always verify against the real hardware.

First confirm basic SNMP reachability:

```bash
# SNMP v2c
snmpget -v2c -c <community> <host> 1.3.6.1.2.1.1.1.0 1.3.6.1.2.1.1.3.0

# SNMP v1 (older devices)
snmpget -v1 -c <community> <host> 1.3.6.1.2.1.1.1.0 1.3.6.1.2.1.1.3.0
```

Then walk the vendor's enterprise subtree to see what the device actually exposes:

```bash
# Translate names using your loaded MIB file
snmpwalk -v2c -c <community> -M +~/mibs -m +PowerNet-MIB <host> PowerNet-MIB::rPDU

# Walk by numeric OID if no MIB file is loaded
snmpwalk -v2c -c <community> -On <host> 1.3.6.1.4.1.318.1.1.12
```

What to look for:
* **Scalar values** end in `.0` (for example, `1.3.6.1.4.1.318.1.1.12.1.15.0`).
* **Table values** end in an instance/row index such as `.1` for phase/bank 1 or `.1`–`.8` for outlets 1–8.
* **Data types & units:** Watch for strings (names/models) vs integers/gauges, and check whether values are scaled (for example, `150` meaning `15.0 A`, or `600` meaning `60.0 Hz`).

---

## 4. Supported Profile Keys in Lynceus

Add your profile under `profiles:` in `config/profiles.yaml`. All keys under `oids:` are optional—**omit any key your device does not support** rather than pointing it at an unrelated OID.

| Key | Purpose | Format / Notes |
| --- | --- | --- |
| `batteryCapacityPct` | UPS battery charge | Percentage (`0–100`) |
| `batteryRuntimeMinutes` | UPS estimated runtime | Minutes, or APC Timeticks (`1/100 s`, auto-converted if `> 500`) |
| `batteryTempCelsius` | Battery or internal temp | Degrees Celsius |
| `batteryVoltage` | UPS battery bus voltage | Volts |
| `inputVoltage` | Utility / line voltage | VAC (`500–5000` auto-scaled by `÷10`; `0 V` on PDUs treated as unconfigured) |
| `inputFrequency` | Input line frequency | Hz (`400–700` auto-scaled by `÷10`) |
| `outputLoadPct` | Percent load | Percentage (`0–100`); auto-derived if omitted when current/power and rating are known |
| `outputVoltage` | Output voltage | VAC |
| `outputPowerWatts` | UPS active output power | Watts |
| `outputCurrentAmps` | UPS output current | Amps |
| `totalCurrentAmps` | PDU total/phase current | Amps (or `0.1 A` tenths on PDUs) |
| `totalPowerWatts` | PDU total active power | Watts; auto-derived from current × voltage if omitted |
| `statusState` | Operational source/status | Vendor status enum |
| `outletStatusBaseOid` | **Base OID** for outlet state | **No trailing outlet index** (Lynceus appends `.<index>`) |
| `outletControlBaseOid` | **Base OID** for outlet `SET` | **No trailing outlet index** (Lynceus appends `.<index>`) |

Formatting rules:
* Use numeric OIDs **without** a leading dot (e.g., `"1.3.6.1.4.1.318.1.1.12.2.3.1.1.2.1"`).
* Keep `outletStatusBaseOid` and `outletControlBaseOid` at the column base (for example, `...12.3.5.1.1.4`, **not** `...12.3.5.1.1.4.1`).
* Outlet state enums currently map `1` → `ON`, `2` → `OFF`, `3` → `REBOOTING`.
* Set `deviceType` to either `ups` or `pdu`.

---

## 5. Add the Profile and Assign It to a Device

### Example `config/profiles.yaml` Entry

```yaml
  - id: my-vendor-pdu
    name: "Vendor Model Switched PDU"
    deviceType: pdu
    oids:
      totalCurrentAmps: "1.3.6.1.4.1.318.1.1.12.2.3.1.1.2.1"   # rPDULoadStatusLoad (0.1A)
      inputVoltage: "1.3.6.1.4.1.318.1.1.12.1.15.0"            # rPDUIdentDeviceLinetoLineVoltage (VAC)
      outletStatusBaseOid: "1.3.6.1.4.1.318.1.1.12.3.5.1.1.4"  # rPDUOutletStatusOutletState
      outletControlBaseOid: "1.3.6.1.4.1.318.1.1.12.3.3.1.1.4" # rPDUOutletControlOutletCommand
```

### Example `config/devices.yaml` Reference

```yaml
  - id: rack-pdu-01
    name: "Rack PDU 01"
    type: pdu
    host: "192.168.10.20"
    port: 161
    snmpVersion: "2c"
    community: "private"
    pollIntervalSec: 3
    profile: my-vendor-pdu
    ratedAmps: 15
    nominalVoltage: 120
    outlets:
      - index: 1
        name: "Core Switch"
```

You can edit both files directly on disk or from the **Config** tab in Lynceus. Saving from the **Config** tab hot-reloads the SNMP poller automatically.

---

## 6. Verify Inside Lynceus

1. Open the **Tools** tab, pick your device in **Load from Configured Device**, and click **Test All Device OIDs** (or click **Diagnostics** on its **Overview** card and run **Run Live Diagnostic Check**).
2. Confirm:
   * **SNMP Liveness** (`sysDescr.0` / `sysUpTime.0`) succeeds.
   * Each configured OID shows `OK` with the expected ASN.1 type, raw value, and mapped value.
3. Check the card status on **Overview**:
   * **UP** — SNMP responds and every configured OID succeeded.
   * **DEGRADED** — SNMP responds, but at least one profile OID failed (remove or replace any OID returning `NoSuchName` / `noSuchObject`).
   * **PING ONLY** — Host answers ICMP ping, but SNMP failed (check community string, SNMP version, ACLs, or UDP port `161`).
   * **DOWN** — Neither SNMP nor ICMP ping responded.

---

## 7. Quick Troubleshooting Notes

* **Everything returns `NoSuchName`:** Verify you aren't mixing SNMP trees (for example, APC legacy MasterSwitch `...318.1.1.4.*` vs `rPDU` `...318.1.1.12.*` vs `rPDU2` `...318.1.1.26.*`), and confirm whether scalars need a trailing `.0`.
* **SNMP v1 vs v2c:** In SNMP v1, a single missing OID in a multi-OID `GET` fails the entire packet with `NoSuchName`. Lynceus falls back to querying OIDs individually, and checking **Diagnostics** will pinpoint exactly which OIDs failed.
* **Wrong scale (10× too high or low):** Double-check the `.mib` file's `DESCRIPTION` block (e.g., tenths of amps vs whole amps, or `0.1 Hz` vs `Hz`).
* **Outlet switching fails:** Read-only community strings can read outlet states, but `SET` requires a read-write community string or SNMPv3 write permissions on the device.
