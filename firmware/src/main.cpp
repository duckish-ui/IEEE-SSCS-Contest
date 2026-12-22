// PillPoint connected firmware (ESP32). Dispenses from a saved plan, so it keeps working
// without internet, and reports what happened whenever the server is reachable.
// Pins, servo speeds and pill detection come from the contest firmware.

#include <Arduino.h>
#include <ESP32Servo.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_random.h>
#include <time.h>

#include "config.h"
#include "dose_engine.h"

static const int TRIG_PIN = 22, ECHO_PIN = 23;
static const int SERVO_PINS[4] = {19, 18, 14, 27};
static const int STOP_PWM = 93, FEED_PWM = 85;
static const float EMPTY_MIN_CM = 2.295f, EMPTY_MAX_CM = 2.313f;  // reading with no pill in front
static const uint32_t PILL_COOLDOWN_MS = 250, JAM_MS = 10000, SYNC_MS = 60000;
static const char* STATE = "/state.json";
static const char* STATE_NEW = "/state.new";

static Servo servos[4];

// Write a new file, then swap it in, so a power cut leaves either the old state or the new one.
static bool saveState(const std::string& json) {
  File f = LittleFS.open(STATE_NEW, "w");
  if (!f) return false;
  size_t n = f.write(reinterpret_cast<const uint8_t*>(json.data()), json.size());
  f.close();
  return n == json.size() && LittleFS.rename(STATE_NEW, STATE);
}

static DoseEngine engine(saveState);

static int64_t now() { return static_cast<int64_t>(time(nullptr)); }
// The ESP32 forgets the time when it loses power. Until NTP answers, nothing is dispensed.
static bool clockKnown() { return now() > 1700000000; }

static bool pillInFront() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  long us = pulseIn(ECHO_PIN, HIGH, 30000);
  if (us == 0) return false;  // no echo is a sensor fault, not a pill
  float cm = us * 0.034f / 2.0f;
  return cm < EMPTY_MIN_CM || cm > EMPTY_MAX_CM;
}

// Feeds one slot. Gives up after JAM_MS without a pill, so an empty slot can't hang the device.
static int feed(int slot, int want) {
  int got = 0;
  uint32_t last = millis();
  while (got < want && millis() - last < JAM_MS) {
    servos[slot].write(FEED_PWM);
    if (pillInFront() && (got == 0 || millis() - last >= PILL_COOLDOWN_MS)) {
      got++;
      last = millis();
      servos[slot].write(STOP_PWM);
      delay(300);
    }
    delay(7);
  }
  servos[slot].write(STOP_PWM);
  return got;
}

static void dispense(const Dose& d) {
  if (!engine.begin(d, now())) {
    Serial.println("could not save state; restarting instead of dispensing");
    delay(5000);
    ESP.restart();
  }
  int got[4] = {0, 0, 0, 0};
  bool jammed = false;
  for (int i = 0; i < 4; i++) {
    if (d.pills[i] == 0) continue;
    got[i] = feed(i, d.pills[i]);
    jammed |= got[i] < d.pills[i];
  }
  engine.finish(d, now(), got, jammed);
  Serial.printf("dose %s: %s\n", d.id.c_str(), jammed ? "JAMMED" : "done");
}

static bool syncNow() {
  static WiFiClient plain;
  static WiFiClientSecure secure;
  HTTPClient http;
  String url = String(SERVER_URL) + "/device/v1/sync";
  bool ok;
  if (url.startsWith("https://")) {
    secure.setCACert(SERVER_ROOT_CA);
    ok = http.begin(secure, url);
  } else {
    ok = http.begin(plain, url);
  }
  if (!ok) return false;
  http.setConnectTimeout(5000);
  http.setTimeout(8000);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Authorization", "Bearer " DEVICE_TOKEN);
  int code = http.POST(String(engine.syncBody("2.0.0").c_str()));
  bool applied = code == 200 && engine.applyReply(http.getString().c_str());
  http.end();
  if (!applied) Serial.printf("sync failed (%d); will retry\n", code);
  return applied;
}

void setup() {
  Serial.begin(115200);
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  for (int i = 0; i < 4; i++) {
    servos[i].setPeriodHertz(50);
    servos[i].attach(SERVO_PINS[i], 500, 2500);
    servos[i].write(STOP_PWM);
  }

  WiFi.mode(WIFI_STA);  // the radio must be on before esp_random() is truly random
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_NAME, WIFI_PASSWORD);
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");  // UTC: the server handles time zones

  if (!LittleFS.begin(true)) Serial.println("storage failed; doses will be refused");
  std::string saved;
  if (File f = LittleFS.open(STATE, "r")) {
    saved = f.readString().c_str();
    f.close();
  }
  char install[24];
  snprintf(install, sizeof install, "esp-%08lx%08lx", (unsigned long)esp_random(), (unsigned long)esp_random());
  engine.load(saved, install);
}

void loop() {
  static uint32_t lastSync = 0;
  static bool synced = false;

  if (clockKnown()) {
    engine.clockReady(now());
    Dose d;
    if (engine.next(now(), d)) {
      dispense(d);
      lastSync = millis() - SYNC_MS;  // report it right away
    }
    if (WiFi.status() == WL_CONNECTED && (!synced || millis() - lastSync >= SYNC_MS)) {
      lastSync = millis();
      synced = syncNow() || synced;
      if (!synced) delay(5000);
    }
  }
  delay(200);
}
