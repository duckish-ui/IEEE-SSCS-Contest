# PillPoint

[![CI](https://github.com/duckish-ui/IEEE-SSCS-Contest/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/duckish-ui/IEEE-SSCS-Contest/actions/workflows/ci.yml)

A pill dispenser for people with dementia, and the backend that keeps its schedule and dose history correct when Wi-Fi or power drops.

3rd of 250+ teams, IEEE SSCS Arduino Contest. [Video](https://www.youtube.com/watch?v=Mfo9XYn5cXk)

| Folder | What it is |
|---|---|
| `IEEE SSCS Arduino.ino` | The original contest firmware, unchanged |
| `server/` | API, alerts and dashboard: Node, Express, TypeScript, Postgres |
| `server/sim/` | Fault-injection simulator |
| `firmware/` | Connected ESP32 firmware |

## How it works

```mermaid
flowchart LR
  D[ESP32 dispenser<br/>saved plan + event queue] -- "events, every minute" --> A[API]
  A -- "next 14 days of doses" --> D
  A <--> P[(Postgres)]
  M[Monitor, every 30 s] <--> P
  M -- "missed, jammed, offline" --> W[Webhook]
  U[Dashboard: doctor, patient, caregiver] <--> A
```

- **Offline first.** The dispenser holds 14 days of doses and works without internet. Events queue on the device until the server confirms them.
- **Never twice.** A dose is saved as handled *before* the motor moves. A crash can cost a dose, which raises an alert, but can't repeat one.
- **Retries are harmless.** Each event has a unique key, so an upload repeated after a lost reply is ignored.
- **"Missed" and "don't know" are different.** If the dispenser was in contact and never dispensed, the dose is *missed*. If it's offline, the dose is *unconfirmed*, and the alert clears if a late report shows it was taken.

The reasoning and trade-offs are in [DECISIONS.md](DECISIONS.md).

## Run it

Needs Node 22. No database or Docker required:

```sh
cd server
npm install
npm run dev     # http://localhost:3000, with a throwaway database
npm test
npm run sim     # add -- --naive to see the failure it prevents
```

To keep your data, run `docker compose up --build` from the repo root.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection |
| `ALERT_WEBHOOK_URL` | Slack or Discord webhook for alerts. Without it, alerts go to the log and the dashboard |
| `SECURE_COOKIES` | Set to `1` behind HTTPS |
| `POSTGRES_PASSWORD` | Used by docker compose. Change it for anything but local use |

## Connect a dispenser

1. Add a dispenser in the dashboard and copy its token.
2. Copy `firmware/include/config.example.h` to `config.h` and fill it in.
3. With [PlatformIO](https://platformio.org): `cd firmware && pio run -t upload`

## Tests

| Command | Folder | What it checks |
|---|---|---|
| `npm run typecheck` | `server/` | TypeScript types |
| `npm test` | `server/` | Server tests, on a real Postgres |
| `npm run sim` | `server/` | Dosing under injected power cuts and network outages |
| `pio test -e native` | `firmware/` | C++ dose logic, on your computer (no ESP32 needed; requires a C++ compiler) |

CI runs all of these on every pull request and every push to `main`, then compiles the ESP32 firmware and builds the server's Docker image.

## Simulator results

200 simulated dispensers over 3 virtual days (seeds 11-14, 50 devices each), using the real API and a real Postgres. The simulator injected 786 power cuts (115 of them mid-dose), 1,429 network outages, 4,681 lost replies and 328 schedule edits. It keeps its own record of every motor run and compares that with the database.

| 2,400 doses due | This design | Control: handled doses kept only in RAM |
|---|---|---|
| Dispensed twice | **0** | 94 |
| Failed or missed with no alert | **0** | 12 |
| Device events lost | **0** | 0 |

These faults are far more frequent than in real life. Under them 2,204 doses were dispensed, and the other 196 were missed, jammed or interrupted, each with an alert. The simulated device is a TypeScript copy of the firmware's dose logic. The C++ version has its own tests.

Reproduce one seed with `npm run sim -- --devices 50 --days 3 --seed 11`.

## Status and limits

- The connected firmware compiles and its dose logic is tested, but **it has not been run on the physical dispenser yet**. The ~99% accuracy over 500 runs was measured with the contest firmware.
- The ESP32 has no battery-backed clock. After a power cut it won't dispense until it gets the time over Wi-Fi. A DS3231 clock module would fix that.
- "Dispensed" means the sensor counted the pills, not that someone took them.
- This is a student project, not a certified medical device.
