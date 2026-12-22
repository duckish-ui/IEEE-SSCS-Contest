CREATE TABLE IF NOT EXISTS users (
  id            int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id    int NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id             int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name           text NOT NULL,
  timezone       text NOT NULL,
  token_hash     text NOT NULL UNIQUE,
  install_id     text,          -- changes when the device's storage is wiped
  firmware       text,
  last_seen_at   timestamptz,   -- any successful sync
  synced_through timestamptz,   -- last sync that left nothing queued on the device
  created_at     timestamptz NOT NULL
);

-- Roles are per device: a doctor on one dispenser has no access to another.
CREATE TABLE IF NOT EXISTS device_members (
  device_id int NOT NULL REFERENCES devices ON DELETE CASCADE,
  user_id   int NOT NULL REFERENCES users ON DELETE CASCADE,
  role      text NOT NULL CHECK (role IN ('doctor', 'patient', 'caregiver')),
  PRIMARY KEY (device_id, user_id)
);

CREATE TABLE IF NOT EXISTS schedules (
  id            int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id     int NOT NULL REFERENCES devices ON DELETE CASCADE,
  minute_of_day int NOT NULL CHECK (minute_of_day BETWEEN 0 AND 1439),
  pills         int[] NOT NULL CHECK (cardinality(pills) = 4),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL
);

-- One row per schedule per local day. The id is derived from (schedule, date),
-- NOT from the time, so moving 8:00 to 8:30 cannot create a second dose today.
CREATE TABLE IF NOT EXISTS doses (
  id           text PRIMARY KEY,
  schedule_id  int NOT NULL REFERENCES schedules ON DELETE CASCADE,
  device_id    int NOT NULL REFERENCES devices ON DELETE CASCADE,
  local_date   date NOT NULL,
  due_at       timestamptz NOT NULL,
  pills        int[] NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending','dispensing','dispensed','jammed','interrupted','missed','unconfirmed','cancelled')),
  started_at   timestamptz,
  finished_at  timestamptz,
  actual_pills int[],
  withheld     boolean NOT NULL DEFAULT false,
  UNIQUE (schedule_id, local_date)
);
CREATE INDEX IF NOT EXISTS doses_device_due ON doses (device_id, due_at);
CREATE INDEX IF NOT EXISTS doses_open ON doses (device_id, due_at)
  WHERE status IN ('pending', 'dispensing', 'unconfirmed');

-- Append-only log. The primary key is what makes retried uploads harmless.
CREATE TABLE IF NOT EXISTS device_events (
  device_id   int NOT NULL REFERENCES devices ON DELETE CASCADE,
  install_id  text NOT NULL,
  seq         int NOT NULL,
  type        text NOT NULL,
  dose_id     text,
  pills       int[],
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (device_id, install_id, seq)
);

CREATE TABLE IF NOT EXISTS alerts (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id   int NOT NULL REFERENCES devices ON DELETE CASCADE,
  dose_id     text REFERENCES doses ON DELETE CASCADE,
  kind        text NOT NULL,
  dedupe_key  text NOT NULL UNIQUE,
  message     text NOT NULL,
  created_at  timestamptz NOT NULL,
  resolved_at timestamptz,
  acked_at    timestamptz,
  acked_by    int REFERENCES users ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS alerts_device ON alerts (device_id, created_at DESC);

-- Outbox: written in the same transaction as the alert, delivered separately.
CREATE TABLE IF NOT EXISTS notifications (
  alert_id        int PRIMARY KEY REFERENCES alerts ON DELETE CASCADE,
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  sent_at         timestamptz,
  last_error      text
);
CREATE INDEX IF NOT EXISTS notifications_due ON notifications (next_attempt_at) WHERE sent_at IS NULL;
