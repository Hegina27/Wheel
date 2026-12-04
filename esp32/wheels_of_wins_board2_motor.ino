#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

// --- Wi-Fi & Supabase REST HTTP Config (Board 2: Motor, Reverse, OLED, Buzzer) ---
const char* WIFI_SSID     = "wheels";
const char* WIFI_PASS     = "wheels123456789";
const char* SUPABASE_URL  = "https://vqbeomcxzjhpclekaahh.supabase.co/rest/v1/esp32_device?id=eq.esp32-devkit-2";
const char* SUPABASE_KEY  = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZxYmVvbWN4empocGNsZWthYWhoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU1ODc1MzAsImV4cCI6MjExMTE2MzUzMH0.mW21dDySIhQW3U9Hv0rWBE4Ibad6ZNnw8oXmolXax-k";

// --- Exact Pinout Mapping ---
#define OLED_SDA   21
#define OLED_SCL   22
#define L298N_ENA  14
#define L298N_IN1  26
#define L298N_IN2  27
#define BUZZER_PIN 25

Adafruit_SSD1306 display(128, 64, &Wire, -1);

// --- Board 2 Device State ---
bool motorRunning  = false;
int motorPwm       = 0;
bool motorReverse  = false;
String oledMessage = "READY";
bool syncOnline    = false;

unsigned long lastPullMs     = 0;
unsigned long lastHeartbeat  = 0;
unsigned long lastWifiRetry  = 0;
const unsigned long PULL_ACTIVE_MS = 500;   // Poll motor/OLED commands every 500ms while spinning
const unsigned long PULL_IDLE_MS   = 1000;  // Poll every 1s while idle
const unsigned long HEARTBEAT_MS   = 1500;  // Refresh last_seen_at every 1.5s for dashboard ONLINE badge

void updateOLED() {
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);

  display.setCursor(0, 0);
  display.printf("B2:%s", syncOnline ? "ONLINE" : "OFFLINE");
  display.setCursor(74, 0);
  display.printf("DIR:%s", motorReverse ? "REV" : "FWD");

  display.setCursor(0, 16);
  display.print("MSG: ");
  display.println(oledMessage.substring(0, 15));

  display.setCursor(0, 32);
  display.printf("MOTOR: %s", motorRunning ? "SPINNING" : "STOPPED");

  display.setCursor(0, 48);
  display.printf("SPEED PWM: %d / 255", motorPwm);

  display.display();
}

void applyMotorState() {
  if (motorRunning) {
    if (motorReverse) {
      digitalWrite(L298N_IN1, LOW);
      digitalWrite(L298N_IN2, HIGH);
    } else {
      digitalWrite(L298N_IN1, HIGH);
      digitalWrite(L298N_IN2, LOW);
    }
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

// 1. Send Board 2 heartbeat so webpage reports esp32-devkit-2 ONLINE
void pushHeartbeatToSupabase() {
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;

  if (!http.begin(client, SUPABASE_URL)) return;
  http.setTimeout(4000);
  http.addHeader("apikey", SUPABASE_KEY);
  http.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("Prefer", "return=minimal");

  JsonDocument doc;
  doc["esp32_uptime_ms"] = millis();

  String payload;
  serializeJson(doc, payload);
  int code = http.PATCH(payload);
  http.end();

  syncOnline = (code >= 200 && code < 300);
  if (!syncOnline) {
    Serial.printf("B2 Heartbeat PATCH error: %d\n", code);
  }
}

// 2. Pull motor speed, start/stop, direction, buzzer, and OLED message from Board 2 row
void pullCommandsFromSupabase() {
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;

  String getUrl = String(SUPABASE_URL) + "&select=motor_running,motor_pwm,motor_reverse,buzzer_trigger,oled_message";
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
      motorReverse = row["motor_reverse"] | false;
      const char* msgPtr = row["oled_message"] | "READY";
      oledMessage  = String(msgPtr);
      shouldResetBuzz = row["buzzer_trigger"] | false;

      applyMotorState();
    }
  } else {
    syncOnline = false;
    Serial.printf("B2 GET error: %d\n", code);
  }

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
  applyMotorState();

  Wire.begin(OLED_SDA, OLED_SCL);
  if (display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) {
    display.clearDisplay();
    display.setTextSize(1);
    display.setTextColor(SSD1306_WHITE);
    display.setCursor(0, 0);
    display.println("Wheels of Wins B2");
    display.println("Connecting WiFi...");
    display.display();
  }

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) {
    delay(300);
    Serial.print(".");
  }
  Serial.println("\nBoard 2 WiFi Connected!");

  beepBuzzer(100);
  pushHeartbeatToSupabase();
  pullCommandsFromSupabase();
  updateOLED();
}

void loop() {
  unsigned long now = millis();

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

  if (now - lastHeartbeat >= HEARTBEAT_MS) {
    lastHeartbeat = now;
    pushHeartbeatToSupabase();
  }

  unsigned long pullInterval = motorRunning ? PULL_ACTIVE_MS : PULL_IDLE_MS;
  if (now - lastPullMs >= pullInterval) {
    lastPullMs = now;
    pullCommandsFromSupabase();
    updateOLED();
  }
}
