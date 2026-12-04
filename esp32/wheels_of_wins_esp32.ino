#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

// --- Wi-Fi & Supabase REST HTTP Config ---
const char* WIFI_SSID     = "wheels";
const char* WIFI_PASS     = "wheels123456789";
const char* SUPABASE_URL  = "https://vqbeomcxzjhpclekaahh.supabase.co/rest/v1/esp32_device?id=eq.esp32-devkit-1";
const char* SUPABASE_KEY  = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZxYmVvbWN4empocGNsZWthYWhoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU1ODc1MzAsImV4cCI6MjExMTE2MzUzMH0.mW21dDySIhQW3U9Hv0rWBE4Ibad6ZNnw8oXmolXax-k";

// --- Exact Pinout Mapping ---
#define OLED_SDA   21
#define OLED_SCL   22
#define L298N_ENA  14
#define L298N_IN1  26
#define L298N_IN2  27
#define BUZZER_PIN 25

const int FSR_PINS[5] = {34, 35, 32, 33, 36}; // FSR 1..5 (ADC1)
const int HIT_THRESHOLD = 400;                // Adjust (0-4095) based on resistor/press force

Adafruit_SSD1306 display(128, 64, &Wire, -1);

// --- Device State ---
int fsrValues[5]   = {0, 0, 0, 0, 0};
int activeZone     = 0;
unsigned long hitSeq = 0;
bool motorRunning  = false;
int motorPwm       = 0;
String oledMessage = "READY";
bool syncOnline    = false;

unsigned long lastSyncMs     = 0;
unsigned long lastHitMs      = 0;
unsigned long lastWifiRetry  = 0;
const unsigned long SYNC_ACTIVE_MS  = 500;   // Poll faster while game active
const unsigned long SYNC_IDLE_MS    = 1500;  // Heartbeat every 1.5s when idle (webpage ONLINE window is 6s)
const unsigned long HIT_DEBOUNCE_MS = 250;   // Prevent single-hit bounce double scoring

void updateOLED() {
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);

  display.setCursor(0, 0);
  display.printf("NET:%s", syncOnline ? "ONLINE" : "OFFLINE");
  display.setCursor(74, 0);
  display.printf("HIT#%lu", hitSeq);

  display.setCursor(0, 12);
  display.print("MSG: ");
  display.println(oledMessage.substring(0, 15));

  display.setCursor(0, 24);
  display.printf("MOTOR: %s (PWM %d)", motorRunning ? "ON" : "OFF", motorPwm);

  display.setCursor(0, 36);
  display.printf("ZONE HIT: %s", activeZone > 0 ? String(activeZone).c_str() : "NONE");

  display.setCursor(0, 48);
  display.printf("F1:%d F2:%d F3:%d", fsrValues[0], fsrValues[1], fsrValues[2]);
  display.setCursor(0, 56);
  display.printf("F4:%d F5:%d", fsrValues[3], fsrValues[4]);

  display.display();
}

void applyMotorState() {
  if (motorRunning) {
    digitalWrite(L298N_IN1, HIGH);
    digitalWrite(L298N_IN2, LOW);
    analogWrite(L298N_ENA, constrain(motorPwm, 0, 255));
  } else {
    digitalWrite(L298N_IN1, LOW);
    digitalWrite(L298N_IN2, LOW);
    analogWrite(L298N_ENA, 0);
  }
}

void beepBuzzer(int durationMs) {
  tone(BUZZER_PIN, 2000, durationMs);
}

// 1. Send FSR telemetry + authentic heartbeat uptime to Supabase (HTTP PATCH)
bool sendPatchPayload(int zoneToSend) {
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;

  if (!http.begin(client, SUPABASE_URL)) return false;
  http.setTimeout(4000);
  http.addHeader("apikey", SUPABASE_KEY);
  http.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Prefer", "return=minimal");

  JsonDocument doc;
  JsonArray arr = doc["fsr_values"].to<JsonArray>();
  for (int i = 0; i < 5; i++) arr.add(fsrValues[i]);
  doc["active_zone"] = zoneToSend;
  doc["hit_seq"] = hitSeq;
  doc["esp32_uptime_ms"] = millis();

  String payload;
  serializeJson(doc, payload);
  int code = http.PATCH(payload);
  http.end();

  if (code == 404 && zoneToSend > 0) {
    // Fallback for split-Supabase DB if trigger has not been refreshed yet
    return sendPatchPayload(0);
  }

  syncOnline = (code >= 200 && code < 300);
  if (!syncOnline) {
    Serial.printf("Supabase PATCH error: %d\n", code);
  }
  return syncOnline;
}

bool pushSensorsToSupabase() {
  return sendPatchPayload(activeZone);
}

// 2. Fetch web dashboard & DB trigger commands from Supabase (HTTP GET)
void pullCommandsFromSupabase() {
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;

  String getUrl = String(SUPABASE_URL) + "&select=motor_running,motor_pwm,buzzer_trigger,oled_message";
  if (!http.begin(client, getUrl)) return;
  http.setTimeout(4000);
  http.addHeader("apikey", SUPABASE_KEY);
  http.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);

  int code = http.GET();
  bool shouldResetBuzz = false;

  if (code == 200) {
    syncOnline = true;
    String response = http.getString();
    JsonDocument doc;
    if (!deserializeJson(doc, response) && doc.size() > 0) {
      JsonObject row = doc[0];
      motorRunning = row["motor_running"] | false;
      motorPwm     = row["motor_pwm"] | 0;
      const char* msgPtr = row["oled_message"] | "READY";
      oledMessage  = String(msgPtr);
      shouldResetBuzz = row["buzzer_trigger"] | false;

      applyMotorState();
    }
  } else {
    syncOnline = false;
    Serial.printf("Supabase GET error: %d\n", code);
  }

  // Always close GET HTTPClient before opening a new PATCH request on client
  http.end();

  if (shouldResetBuzz) {
    beepBuzzer(220);

    WiFiClientSecure resetClient;
    resetClient.setInsecure();
    HTTPClient resetHttp;
    if (resetHttp.begin(resetClient, SUPABASE_URL)) {
      resetHttp.setTimeout(3000);
      resetHttp.addHeader("apikey", SUPABASE_KEY);
      resetHttp.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);
      resetHttp.addHeader("Content-Type", "application/json");
      resetHttp.addHeader("Prefer", "return=minimal");
      resetHttp.PATCH("{\"buzzer_trigger\":false}");
      resetHttp.end();
    }
  }
}

void setup() {
  Serial.begin(115200);

  pinMode(L298N_ENA, OUTPUT);
  pinMode(L298N_IN1, OUTPUT);
  pinMode(L298N_IN2, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  for (int i = 0; i < 5; i++) pinMode(FSR_PINS[i], INPUT);

  applyMotorState();

  Wire.begin(OLED_SDA, OLED_SCL);
  if (display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) {
    display.clearDisplay();
    display.setTextSize(1);
    display.setTextColor(SSD1306_WHITE);
    display.setCursor(0, 0);
    display.println("Wheels of Wins");
    display.println("Connecting WiFi...");
    display.display();
  }

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) {
    delay(300);
    Serial.print(".");
  }
  Serial.println("\nWiFi Connected!");

  beepBuzzer(100);
  pushSensorsToSupabase();
  pullCommandsFromSupabase();
  updateOLED();
}

void loop() {
  unsigned long now = millis();

  // Handle temporary Wi-Fi dropouts safely
  if (WiFi.status() != WL_CONNECTED) {
    syncOnline = false;
    if (motorRunning) {
      motorRunning = false;
      motorPwm = 0;
      applyMotorState();
      oledMessage = "WIFI LOST";
      updateOLED();
    }
    if (now - lastWifiRetry >= 5000) {
      lastWifiRetry = now;
      WiFi.reconnect();
    }
    return;
  }

  // Read all 5 FSR sensors and detect strongest zone pressure
  int maxVal = 0;
  int hitZone = 0;
  for (int i = 0; i < 5; i++) {
    fsrValues[i] = analogRead(FSR_PINS[i]);
    if (fsrValues[i] > HIT_THRESHOLD && fsrValues[i] > maxVal) {
      maxVal = fsrValues[i];
      hitZone = i + 1;
    }
  }

  // Trigger immediate feedback + scoring sync on new debounced FSR strike
  if (hitZone > 0 && hitZone != activeZone && (now - lastHitMs >= HIT_DEBOUNCE_MS)) {
    // Brief peak capture over 8ms so true strike force is recorded
    for (int sample = 0; sample < 4; sample++) {
      delay(2);
      int peakSample = analogRead(FSR_PINS[hitZone - 1]);
      if (peakSample > fsrValues[hitZone - 1]) {
        fsrValues[hitZone - 1] = peakSample;
      }
    }

    activeZone = hitZone;
    hitSeq++;
    lastHitMs = millis();

    beepBuzzer(120);
    updateOLED();
    pushSensorsToSupabase();
    pullCommandsFromSupabase(); // Immediately pull updated +10% motor PWM & score
    updateOLED();
    lastSyncMs = millis();
  } else if (hitZone == 0 && activeZone != 0) {
    // Release detected: reset active_zone back to 0 in Supabase
    activeZone = 0;
    pushSensorsToSupabase();
    updateOLED();
    lastSyncMs = millis();
  }

  // Periodic bidirectional heartbeat & command sync with Supabase
  unsigned long interval = motorRunning ? SYNC_ACTIVE_MS : SYNC_IDLE_MS;
  if (millis() - lastSyncMs >= interval) {
    lastSyncMs = millis();
    pushSensorsToSupabase();
    pullCommandsFromSupabase();
    updateOLED();
  }
}
