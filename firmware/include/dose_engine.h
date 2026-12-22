#pragma once
// Decides what to dispense and what to report. No Arduino code, so it is tested on a computer.
// server/sim/device.ts mirrors this logic; keep the two in step.
//
// Rule: a dose is saved as "handled" BEFORE the motor moves. A crash can therefore cost
// a dose (and raises an alert), but can never cause a second one.

#include <ArduinoJson.h>
#include <stdint.h>
#include <algorithm>
#include <functional>
#include <string>
#include <vector>

struct Dose {
  std::string id;
  int64_t due = 0;
  int pills[4] = {0, 0, 0, 0};
};

class DoseEngine {
 public:
  using Save = std::function<bool(const std::string&)>;
  explicit DoseEngine(Save save) : save_(save) {}

  // Loads saved state. Returns false (and starts fresh) if there is none or it is unreadable.
  bool load(const std::string& json, const std::string& newInstallId) {
    if (!json.empty() && deserializeJson(s_, json) == DeserializationError::Ok && s_["install"].is<const char*>()) return true;
    s_.clear();
    s_["install"] = newInstallId;
    s_["seq"] = 0;
    s_["grace"] = 1800;
    s_["plan"].to<JsonArray>();
    s_["events"].to<JsonArray>();
    s_["handled"].to<JsonArray>();
    persist();
    return false;
  }

  // Call once the time is known. Reports a dose that a power cut left half finished.
  void clockReady(int64_t now) {
    if (clockReady_) return;
    clockReady_ = true;
    const char* started = s_["started"];
    if (!started) return;
    log("dose_interrupted", now, started, nullptr);
    s_.remove("started");
    persist();
  }

  // The dose to dispense now. Doses past the grace window are skipped and reported.
  bool next(int64_t now, Dose& out) {
    if (!clockReady_) return false;
    bool changed = false, found = false;
    for (JsonObject d : s_["plan"].as<JsonArray>()) {
      if (d["due"].as<int64_t>() > now) break;
      const char* id = d["id"];
      if (isHandled(id)) continue;
      if (now < d["due"].as<int64_t>() + s_["grace"].as<int64_t>()) {
        out.id = id;
        out.due = d["due"];
        for (int i = 0; i < 4; i++) out.pills[i] = d["pills"][i];
        found = true;
        break;
      }
      s_["handled"].add(std::string(id));
      log("dose_skipped", now, id, nullptr);
      changed = true;
    }
    if (changed) persist();
    return found;
  }

  // Returns false if the state could not be saved. The caller must then NOT dispense.
  bool begin(const Dose& d, int64_t now) {
    s_["handled"].add(d.id);
    s_["started"] = d.id;
    log("dose_started", now, d.id.c_str(), d.pills);
    return persist();
  }

  void finish(const Dose& d, int64_t now, const int dispensed[4], bool jammed) {
    s_.remove("started");
    log(jammed ? "dose_jammed" : "dose_completed", now, d.id.c_str(), dispensed);
    persist();
  }

  std::string syncBody(const char* firmware) {
    JsonDocument body;
    body["installId"] = s_["install"];
    body["firmware"] = firmware;
    JsonArray out = body["events"].to<JsonArray>();
    for (JsonObject e : s_["events"].as<JsonArray>()) {
      if (out.size() == kBatch) break;
      out.add(e);
    }
    sent_ = out.size();
    body["queued"] = s_["events"].size() - sent_;
    std::string json;
    serializeJson(body, json);
    return json;
  }

  // Applies the server's reply to the last syncBody(). Events are dropped only here, once
  // the server has confirmed them, so a lost reply just means they are sent again.
  bool applyReply(const std::string& json) {
    JsonDocument r;
    if (deserializeJson(r, json) != DeserializationError::Ok || !r["plan"].is<JsonArray>() || !r["graceSeconds"].is<int>()) return false;
    JsonArray events = s_["events"];
    for (size_t i = 0; i < sent_; i++) events.remove(0);
    sent_ = 0;
    s_["plan"] = r["plan"];
    s_["grace"] = r["graceSeconds"];
    JsonArray handled = s_["handled"];
    while (handled.size() > kHandled) handled.remove(0);
    return persist();
  }

  size_t queued() { return s_["events"].size(); }

 private:
  static constexpr size_t kBatch = 20;
  static constexpr size_t kHandled = 200;

  bool isHandled(const char* id) {
    for (JsonVariant h : s_["handled"].as<JsonArray>()) if (h == id) return true;
    return false;
  }

  void log(const char* type, int64_t now, const char* id, const int* pills) {
    JsonObject e = s_["events"].add<JsonObject>();
    int seq = s_["seq"];
    s_["seq"] = seq + 1;
    e["seq"] = seq;
    e["type"] = type;
    e["at"] = now;
    e["doseId"] = std::string(id);  // copied: the plan it points into may be replaced
    if (pills) for (int i = 0; i < 4; i++) e["pills"][i] = pills[i];
  }

  bool persist() {
    s_.shrinkToFit();
    if (s_.overflowed()) return false;
    std::string json;
    serializeJson(s_, json);
    return save_(json);
  }

  Save save_;
  JsonDocument s_;
  size_t sent_ = 0;
  bool clockReady_ = false;
};
