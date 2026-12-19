# تقرير تشخيص الشبكة v2 — runner

- الوقت (UTC): 2026-12-19 16:10:47
- node: v24.24.0 / runner: Linux

## هوية الخروج
- ipify: 3.42.157.93
- ipinfo: {
  "ip": "3.42.157.93",
  "hostname": "ec2-3-42-157-93.us-west-2.compute.amazonaws.com",
  "city": "Boardman",
  "region": "Oregon",
  "country": "US",
  "loc": "45.8399,-119.7006",
  "org": "AS16509 Amazon.com, Inc.",
  "postal": "97818",
  "timezone": "America/Los_Angeles",
  "readme": "https://i

## المصادر قبل الـ VPN
- binance: HTTP 451
- binance-vision: HTTP 200
- bybit: HTTP 403
- runner-exit: ip=3.42.157.93 loc=US 

## VPN — مخرجات connect.sh الفعلية
- vpn-exit-code: 0
```
--- VPN: فحص الوصول المباشر من الـ runner ---
direct binance: HTTP 451
direct binance-vision: HTTP 200
direct bybit: HTTP 403
VPN_SKIPPED — direct access works via binance-vision; no VPN needed
```

## المصادر بعد الـ VPN
- binance: HTTP 451
- binance-vision: HTTP 200
- bybit: HTTP 403
- runner-exit: ip=3.42.157.93 loc=US 

## دورة الجمع الكاملة (نفس أمر الدورات المجدولة)
- collect-exit-code: 0
```
[مصادر] BTCUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[مصادر] BTCUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] BTCUSDT: SHORT — 24 نقطة تغيّر في النافذة
[مصادر] XRPUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] XRPUSDT: FLAT — 24 نقطة تغيّر في النافذة
[مصادر] ADAUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] ADAUSDT: FLAT — 24 نقطة تغيّر في النافذة
[مصادر] SOLUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] SOLUSDT: SHORT — 24 نقطة تغيّر في النافذة
[مصادر] DOGEUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] DOGEUSDT: SHORT — 24 نقطة تغيّر في النافذة
[مصادر] BNBUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] BNBUSDT: SHORT — 24 نقطة تغيّر في النافذة
[مصادر] ETHUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] ETHUSDT: SHORT — 24 نقطة تغيّر في النافذة
[مصادر] TRXUSDT 4h: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[نظام4س] TRXUSDT: FLAT — 24 نقطة تغيّر في النافذة
[مصادر] ETHUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[مصادر] BNBUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[مصادر] SOLUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[مصادر] XRPUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[مصادر] ADAUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[مصادر] DOGEUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
[مصادر] TRXUSDT 15m: استُخدم binance-vision — Binance غير متاح من هذه البيئة
{"ok":true,"at":"2026-12-19T16:10:59.581Z","durationMs":3881,"collected":8,"skipped":[],"actions":{"WAIT":7,"BUY":1},"regimeGateBlocked":0,"regimesActive":8,"regimeGate":"off","total":331,"wins":148,"losses":102,"neutral":75,"open":6}
```
