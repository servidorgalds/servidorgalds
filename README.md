# IoT Telemetry Server — ESP32-S3 Gateway

Servidor de telemetria de baixa latência em Node.js + Express + SQLite (WAL).

---

## 🚀 Deploy Rápido

```bash
npm install
node server.js
```

Acesse o dashboard em: `http://localhost:3000`

---

## ⚙️ Variáveis de Ambiente

| Variável         | Padrão                          | Descrição                              |
|------------------|---------------------------------|----------------------------------------|
| `PORT`           | `3000`                          | Porta HTTP                             |
| `DEVICE_TOKEN`   | `esp32-secret-token-change-me`  | Token secreto no header dos dispositivos |
| `DASHBOARD_PASS` | `admin123`                      | Senha do dashboard web                 |
| `DB_PATH`        | `./telemetry.db`                | Caminho do arquivo SQLite              |

> ⚠️ **Troque os valores padrão antes de colocar em produção!**

---

## 📡 API — Endpoint de Ingestão

### `POST /api/v1/sensor-data`

Autenticação via header `X-Device-Token`.

**Request:**
```json
{
  "device_id":   "esp32-sensor-01",
  "session_id":  "session-abc123",
  "data_packet": "T:25.4,H:62.1,P:1013.2",
  "timestamp":   "2024-01-15T10:30:00Z"
}
```

**Response (201):**
```json
{ "ok": true, "id": 42 }
```

**Nota de segurança:** Tokens ausentes ou inválidos retornam `404` (não `401`) para ocultar a API de scanners de rede.

---

## 🔌 Exemplo de Código ESP32-S3 (Arduino/IDF)

```cpp
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>

const char* SERVER_URL    = "https://your-app.onrender.com/api/v1/sensor-data";
const char* DEVICE_TOKEN  = "esp32-secret-token-change-me";
const char* DEVICE_ID     = "esp32-sensor-01";
const char* SESSION_ID    = "session-001";

void sendTelemetry(float temp, float humidity) {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  http.begin(SERVER_URL);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Token", DEVICE_TOKEN);

  StaticJsonDocument<256> doc;
  doc["device_id"]   = DEVICE_ID;
  doc["session_id"]  = SESSION_ID;
  doc["data_packet"] = "T:" + String(temp) + ",H:" + String(humidity);
  doc["timestamp"]   = "2024-01-15T10:30:00Z"; // use NTP em produção

  String payload;
  serializeJson(doc, payload);

  int code = http.POST(payload);
  http.end();
}
```

---

## 🌐 Deploy no Render

1. Crie um **Web Service** com o repositório
2. Build command: `npm install`
3. Start command: `node server.js`
4. Adicione as variáveis de ambiente no painel do Render
5. Adicione um **Persistent Disk** montado em `/data` e defina `DB_PATH=/data/telemetry.db`

## 🚂 Deploy no Railway

1. `railway login && railway init`
2. `railway up`
3. Configure as variáveis via `railway variables set KEY=value`

---

## 🔒 Segurança

- Token de dispositivo com comparação `timingSafeEqual` (evita timing attacks)
- Dashboard protegido por HTTP Basic Auth
- Retorno `404` em autenticações falhas (security through obscurity)
- Validação de tamanho e tipo em todos os campos de entrada
- Header `X-Powered-By` removido
