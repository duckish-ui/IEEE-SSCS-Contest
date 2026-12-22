#include <unity.h>

#include "dose_engine.h"

static std::string flash;
static bool flashWorks;
static const int ONE[4] = {1, 0, 0, 0};
static const char* REPLY = R"({"graceSeconds":1800,"serverTime":900,"plan":[
  {"id":"1:20260302","due":1000,"pills":[1,0,0,0]},{"id":"2:20260302","due":5000,"pills":[0,2,0,0]}]})";

static DoseEngine boot() {
  DoseEngine e([](const std::string& s) { if (flashWorks) flash = s; return flashWorks; });
  e.load(flash, "install-1");
  return e;
}
static DoseEngine planned() {
  DoseEngine e = boot();
  e.syncBody("t");
  TEST_ASSERT_TRUE(e.applyReply(REPLY));
  return e;
}
static bool sends(DoseEngine& e, const char* text) { return e.syncBody("t").find(text) != std::string::npos; }

void setUp() { flash.clear(); flashWorks = true; }
void tearDown() {}

void test_dispenses_once() {
  DoseEngine e = planned();
  Dose d;
  TEST_ASSERT_FALSE(e.next(1000, d));  // clock unknown
  e.clockReady(990);
  TEST_ASSERT_FALSE(e.next(999, d));
  TEST_ASSERT_TRUE(e.next(1000, d));
  TEST_ASSERT_EQUAL_STRING("1:20260302", d.id.c_str());
  TEST_ASSERT_TRUE(e.begin(d, 1000));
  e.finish(d, 1005, ONE, false);
  TEST_ASSERT_FALSE(e.next(1010, d));
  TEST_ASSERT_TRUE(sends(e, "dose_completed"));
}

void test_power_cut_mid_dose_is_reported_not_repeated() {
  Dose d;
  { DoseEngine e = planned(); e.clockReady(990); e.next(1000, d); e.begin(d, 1000); }
  DoseEngine e = boot();
  e.clockReady(1100);
  TEST_ASSERT_FALSE(e.next(1100, d));
  TEST_ASSERT_TRUE(sends(e, "dose_interrupted"));
}

void test_late_dose_is_skipped() {
  DoseEngine e = planned();
  e.clockReady(2800);
  Dose d;
  TEST_ASSERT_FALSE(e.next(2800, d));
  TEST_ASSERT_TRUE(sends(e, "dose_skipped"));
  TEST_ASSERT_EQUAL(1, e.queued());
}

void test_events_survive_a_lost_reply_and_a_reboot() {
  Dose d;
  { DoseEngine e = planned(); e.clockReady(990); e.next(1000, d); e.begin(d, 1000); e.finish(d, 1005, ONE, true); e.syncBody("t"); }
  DoseEngine e = boot();
  TEST_ASSERT_EQUAL(2, e.queued());
  TEST_ASSERT_TRUE(sends(e, "dose_jammed"));
  TEST_ASSERT_FALSE(e.applyReply("<html>gateway error</html>"));
  TEST_ASSERT_EQUAL(2, e.queued());
  e.syncBody("t");
  TEST_ASSERT_TRUE(e.applyReply(REPLY));  // a reply that still lists the dose must not repeat it
  TEST_ASSERT_EQUAL(0, e.queued());
  e.clockReady(1010);
  TEST_ASSERT_FALSE(e.next(1010, d));
}

void test_refuses_to_dispense_when_storage_fails() {
  DoseEngine e = planned();
  e.clockReady(990);
  Dose d;
  TEST_ASSERT_TRUE(e.next(1000, d));
  flashWorks = false;
  TEST_ASSERT_FALSE(e.begin(d, 1000));
}

int main() {
  UNITY_BEGIN();
  RUN_TEST(test_dispenses_once);
  RUN_TEST(test_power_cut_mid_dose_is_reported_not_repeated);
  RUN_TEST(test_late_dose_is_skipped);
  RUN_TEST(test_events_survive_a_lost_reply_and_a_reboot);
  RUN_TEST(test_refuses_to_dispense_when_storage_fails);
  return UNITY_END();
}
