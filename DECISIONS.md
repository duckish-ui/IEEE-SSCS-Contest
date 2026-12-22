# Design decisions

## 1. When we can't be sure, skip the dose and alert

- **Decision:** save "handled" to flash, then run the motor. After a crash, report the dose as interrupted and don't retry it.
- **Options:** save after dispensing (a crash repeats the dose); save before (a crash can lose it).
- **Why:** a motor and a flash write can't happen atomically, so exactly-once dispensing isn't possible. One side has to give. A person can fix a missed dose after an alert; nobody can take back a double one.
- **Cost:** some doses need a person. A power cut one second before the first pill still counts as interrupted.
- **At 10x:** no change. This is per device.

## 2. Dose ids come from the schedule and date, not the time

- **Decision:** the id is `scheduleId:YYYYMMDD`.
- **Options:** a random id per dose; an id that includes the time.
- **Why:** say the 8:00 dose is dispensed offline while a doctor moves it to 8:30. With the time in the id, 8:30 looks like a new dose and gets dispensed too. With this id it's the same dose, already handled.
- **Cost:** one schedule means one dose per day. Three times a day takes three schedules.
- **At 10x:** no change.

## 3. The device decides, the server plans

- **Decision:** the server sends the next 14 days of doses as exact UTC times. The device dispenses from that saved list.
- **Options:** the server sends "dispense now"; the device gets rules like "8 AM daily" and works out times itself.
- **Why:** "dispense now" fails when Wi-Fi does. Rules would put time zones and daylight saving on the microcontroller, where they're hard to test and update.
- **Cost:** an edit doesn't reach an offline device, so it may follow the old plan. The server detects that and raises an alert. After 14 days offline the device runs out of doses.
- **At 10x:** send the plan only when it changes.

## 4. Upload at least once, store once

- **Decision:** the device resends events until it gets a reply. The primary key `(device, install, seq)` drops repeats.
- **Options:** MQTT with QoS 2; a message queue; plain HTTP with idempotent writes.
- **Why:** if a reply is lost, the device can't know whether the server got the data. Resending is safe only when a repeat does nothing. HTTP needs no broker.
- **Cost:** checking in every minute uses more power and requests than an open connection. Fine for a device that's plugged in.
- **At 10x:** 10,000 devices is about 170 requests a second. Check in less often when idle before considering MQTT.

## 5. "Unconfirmed" is not "missed"

- **Decision:** a dose is missed only if the device synced after the window with nothing left to report. Otherwise it's unconfirmed.
- **Options:** call every silent dose missed.
- **Why:** a caregiver told "missed" might give the pill by hand. If the device had dispensed it offline, that's a double dose caused by our alert.
- **Cost:** one more state to explain.
- **At 10x:** no change.

## 6. Alerts are saved with the change that caused them, then sent

- **Decision:** the alert and its notification are written in the same transaction as the dose status. A separate step sends them and retries with backoff.
- **Options:** call the webhook directly while handling the request.
- **Why:** a direct call that fails or crashes loses the alert. Saved first, it survives.
- **Cost:** a crash between sending and recording can send an alert twice. Better than not at all.
- **At 10x:** several workers can already share the queue (`FOR UPDATE SKIP LOCKED`).

## 7. One lock per device

- **Decision:** syncs, schedule edits and the monitor lock the device's row first.
- **Options:** optimistic retries; serializable transactions.
- **Why:** an edit landing in the middle of a sync could send a plan that mixes old and new. A lock is the easiest version to reason about, and devices never wait on each other.
- **Cost:** two people editing the same dispenser wait a few milliseconds.
- **At 10x:** locks stay cheap, but the monitor checks devices one by one. Query only for devices with overdue doses.

## 8. Postgres and Express

- **Decision:** one Node service and one Postgres database.
- **Options:** Firebase; DynamoDB; separate services for alerts and sync.
- **Why:** the guarantees above rest on transactions, unique keys and row locks, which Postgres provides directly.
- **Cost:** a server to run. If it's down, alerts stop, though dispensing continues.
- **At 10x:** partition or archive the event log first.
