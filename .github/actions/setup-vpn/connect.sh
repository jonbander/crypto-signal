#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# connect.sh — تجاوز حظر IP الجغرافي لمصادر بيانات السوق عبر شبكة VPN Gate
# (مشروع أكاديمي مفتوح المصدر من جامعة تسوكوبا، اليابان — مبني على SoftEther
#  مفتوح المصدر، آلاف الخوادم التطوعية، بلا حساب وبلا مفاتيح).
#
# قائمة الخوادم تُجلب من مصدرين مستقلين (الأول مرآة محدثة كل ساعة على GitHub
# تصل إليها runners الموثوقة، والثاني الـ API الرسمي):
#       1) raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror  (CSV نصي)
#       2) www.vpngate.net/api/iphone/                                 (CSV رسمي)
#
# المنطق (بلا أي فشل صلب — أسوأ حالة نكمل الدورة بلا VPN):
#   1) فحص الوصول المباشر للمصادر الثلاثة (Binance / المرآة الرسمية / Bybit).
#      إن عمل أي مصدر مباشرة فلا حاجة لـ VPN إطلاقاً — وتكمل سلسلة الاحتياط.
#   2) وإلا تُجلب قائمة خوادم VPN Gate وتُفلتر دولاً متوافقة مع Binance (بحد
#      أقصى 3 خوادم لكل دولة للتنويع)، وتُرتّب (TCP 443 أولاً ثم أعلى Score)،
#      ويُجرّب الخادم تلو الآخر: رفع نفق OpenVPN → فحص المصادر عبر النفق →
#      أول خادم يعيد فتح الوصول يُعتمد.
#   3) حركة GitHub نفسها (checkout / git push / اتصال العامل) تُستثنى من النفق
#      بمسارات مباشرة عبر api.github.com/meta — فلا يتأخر الاتصال مع GitHub.
#   4) VPN_TEST_ONLY=1 يشغّل الجلب والترشيح فقط بلا أي نفق (اختبار جاف).
# ---------------------------------------------------------------------------
set -u
trap 'sudo pkill openvpn 2>/dev/null || true; exit 0' TERM INT

code_of() {
  local c
  c=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 12 "$1" 2>/dev/null || true)
  [[ "$c" =~ ^[0-9]{3}$ ]] || c=000
  echo "$c"
}

SOURCES="binance|https://api.binance.com/api/v3/ping
binance-vision|https://data-api.binance.vision/api/v3/ping
bybit|https://api.bybit.com/v5/market/time"

DIRECT_OK=""
echo "--- VPN: فحص الوصول المباشر من الـ runner ---"
while IFS='|' read -r name url; do
  c=$(code_of "$url")
  echo "direct ${name}: HTTP ${c}"
  if [ "$c" = "200" ] && [ -z "$DIRECT_OK" ]; then DIRECT_OK="$name"; fi
done <<< "$SOURCES"

if [ -n "$DIRECT_OK" ] && [ "${VPN_TEST_ONLY:-0}" != "1" ]; then
  echo "VPN_SKIPPED — direct access works via ${DIRECT_OK}; no VPN needed"
  exit 0
fi

if [ "${VPN_TEST_ONLY:-0}" != "1" ]; then
  if ! command -v python3 >/dev/null 2>&1; then
    sudo apt-get update -qq >/dev/null 2>&1 || true
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 >/dev/null 2>&1 || true
  fi
  if ! command -v openvpn >/dev/null 2>&1; then
    sudo apt-get update -qq >/dev/null 2>&1 || true
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openvpn >/dev/null 2>&1 || true
  fi
  sudo modprobe tun 2>/dev/null || true
  [ -e /dev/net/tun ] || sudo mkdir -p /dev/net 2>/dev/null || true
  [ -e /dev/net/tun ] || sudo mknod /dev/net/tun c 10 200 2>/dev/null || true
fi

# ---------- جلب قائمة خوادم VPN Gate (مرآة GitHub أولاً ثم الـ API الرسمي) ----------
LIST=""
for u in \
  "https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/data/vpngate.csv" \
  "https://www.vpngate.net/api/iphone/" \
  "http://www.vpngate.net/api/iphone/"; do
  echo "fetching VPN Gate server list: ${u}"
  if curl -sS -L --max-time 45 "$u" -o /tmp/vpngate.raw && [ -s /tmp/vpngate.raw ]; then
    if head -c 400 /tmp/vpngate.raw | grep -qi "HostName"; then
      cp /tmp/vpngate.raw /tmp/vpngate.csv
      LIST=/tmp/vpngate.csv
      break
    fi
    if base64 -d /tmp/vpngate.raw 2>/dev/null | head -c 400 | grep -qi "HostName"; then
      base64 -d /tmp/vpngate.raw > /tmp/vpngate.csv
      LIST=/tmp/vpngate.csv
      break
    fi
  fi
done
if [ -z "$LIST" ]; then
  echo "VPN_FAILED — could not fetch VPN Gate list; continuing without VPN"
  exit 0
fi
echo "server list fetched: $(wc -l < /tmp/vpngate.csv) lines"

# ---------- ترشيح وترتيب الخوادم المرشحة ----------
python3 - "$LIST" <<'PY'
import base64, csv, re, sys

# دول متوافقة مع Binance بالأولوية — الفحص الفعلي عبر النفق هو الفيصل النهائي
PREFER = ['DE', 'SG', 'AE', 'CH', 'FR', 'BR', 'HK', 'TR', 'RO', 'KR', 'JP', 'TH', 'VN', 'TW', 'NL']
EXCLUDE = {'US', 'CN', 'IR', 'KP', 'CU', 'SY', 'SD', 'RU', 'BY'}
MAX_PER_COUNTRY = 3  # تنويع الدول بدل استنفاد مرشحات دولة واحدة

raw = open(sys.argv[1], encoding='utf-8', errors='replace').read()
lines = raw.splitlines()
hdr_i = next((i for i, l in enumerate(lines) if l.startswith('#HostName')), None)
if hdr_i is None:
    sys.exit(3)
rows = list(csv.reader(lines[hdr_i:]))
hdr = [h.strip() for h in rows[0]]
try:
    i_score = hdr.index('Score')
    i_cc = hdr.index('CountryShort')
    i_cfg = hdr.index('OpenVPN_ConfigData_Base64')
except ValueError:
    sys.exit(4)

cands = []
for r in rows[1:]:
    if len(r) <= i_cfg:
        continue
    b64 = r[i_cfg].strip()
    if not b64:
        continue
    cc = (r[i_cc] or '').strip().upper()
    if cc in EXCLUDE:
        continue
    try:
        score = int(r[i_score] or 0)
    except ValueError:
        score = 0
    if score <= 0:
        continue
    try:
        cfg = base64.b64decode(b64).decode('utf-8', errors='replace')
    except Exception:
        continue
    if 'proto ' not in cfg:
        continue
    if 'redirect-gateway' not in cfg:
        cfg += '\nredirect-gateway def1\n'
    tier = PREFER.index(cc) if cc in PREFER else len(PREFER)
    tcp = 0 if re.search(r'^\s*proto\s+tcp', cfg, re.M) else 1
    cands.append((tier, tcp, -score, cc, cfg))

cands.sort(key=lambda x: (x[0], x[1], x[2]))
n = 0
manifest = []
per_cc = {}
for tier, _, _, cc, cfg in cands:
    if n >= 8:
        break
    if per_cc.get(cc, 0) >= MAX_PER_COUNTRY:
        continue
    with open('/tmp/vpn-%d.ovpn' % n, 'w', encoding='utf-8') as f:
        f.write(cfg)
    per_cc[cc] = per_cc.get(cc, 0) + 1
    manifest.append('%d\t%s' % (n, cc))
    n += 1
open('/tmp/vpn-manifest.tsv', 'w').write('\n'.join(manifest) + '\n')
print('candidates selected: %d (%s)' % (n, ', '.join('%s x%d' % (k, v) for k, v in per_cc.items())))
PY
sel_ok=$?
if [ "$sel_ok" -ne 0 ] || [ ! -s /tmp/vpn-manifest.tsv ]; then
  echo "VPN_FAILED — no usable VPN Gate candidates; continuing without VPN"
  exit 0
fi
cat /tmp/vpn-manifest.tsv

if [ "${VPN_TEST_ONLY:-0}" = "1" ]; then
  echo "VPN_TEST_ONLY — stopping before tunnel phase"
  exit 0
fi

# ---------- استثناء حركة GitHub وDNS الـ runner من النفق ----------
ORIG_GW=$(ip route show default | awk '/default/{print $3; exit}')
echo "original gateway: ${ORIG_GW:-?}"

python3 - <<'PY' > /tmp/exclude.cidrs 2>/dev/null || true
import json, urllib.request
try:
    meta = json.load(urllib.request.urlopen('https://api.github.com/meta', timeout=15))
    out = []
    for k in ('actions', 'api', 'git', 'web', 'packages', 'hooks'):
        for c in meta.get(k) or []:
            if ':' not in c:
                out.append(c)
    print('\n'.join(sorted(set(out))))
except Exception:
    pass
PY

if [ ! -s /tmp/exclude.cidrs ]; then
  printf '140.82.112.0/20\n143.55.64.0/20\n185.199.108.0/22\n192.30.252.0/22\n13.107.0.0/16\n20.0.0.0/8\n' > /tmp/exclude.cidrs
fi
grep -E 'nameserver [0-9.]+' /etc/resolv.conf 2>/dev/null | awk '{print $2}' >> /tmp/exclude.cidrs || true
echo '168.63.129.16/32' >> /tmp/exclude.cidrs  # DNS الداخلي في Azure
sort -u -o /tmp/exclude.cidrs /tmp/exclude.cidrs
echo "excluded from tunnel: $(wc -l < /tmp/exclude.cidrs) ranges (GitHub control plane + runner DNS)"

# ---------- تجربة الخوادم بالتتابع ----------
N=$(wc -l < /tmp/vpn-manifest.tsv)
CONNECTED=""
i=0
while [ "$i" -lt "$N" ]; do
  conf="/tmp/vpn-${i}.ovpn"
  country=$(awk -F'\t' -v n="$i" '$1==n{print $2}' /tmp/vpn-manifest.tsv)
  echo "=== trying VPN Gate server #${i} (country ${country:-?}) ==="
  sudo openvpn --config "$conf" --daemon --log "/tmp/ovpn-${i}.log" \
    --ping 10 --ping-restart 25 --connect-retry-max 2 --verb 3 \
    --data-ciphers 'AES-128-GCM:AES-256-GCM:CHACHA20-POLY1305:AES-128-CBC:AES-256-CBC' \
    --data-ciphers-fallback AES-128-CBC
  up=no
  for t in $(seq 1 18); do
    if ip link show tun0 >/dev/null 2>&1; then up=yes; break; fi
    sleep 1
  done
  if [ "$up" = "yes" ]; then
    while read -r cidr; do
      [ -n "$cidr" ] && sudo ip route add "$cidr" via "$ORIG_GW" 2>/dev/null || true
    done < /tmp/exclude.cidrs
    sleep 2
    loc=$(curl -sS --max-time 8 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | sed -n 's/^loc=//p' | head -1)
    echo "--- VPN: فحص المصادر عبر النفق (exit loc=${loc:-?}) ---"
    VPN_OK=""
    while IFS='|' read -r name url; do
      c=$(code_of "$url")
      echo "via-vpn ${name}: HTTP ${c}"
      [ "$c" = "200" ] && VPN_OK="$name"
    done <<< "$SOURCES"
    if [ -n "$VPN_OK" ]; then
      echo "VPN_CONNECTED — exit=${loc:-unknown} (server country ${country:-?}); market data reachable via ${VPN_OK}"
      CONNECTED="${country:-?}"
      break
    fi
  else
    echo "tunnel #${i} did not come up — log tail:"
    tail -5 "/tmp/ovpn-${i}.log" 2>/dev/null || true
  fi
  sudo pkill openvpn 2>/dev/null || true
  sleep 2
  i=$((i + 1))
done

if [ -z "$CONNECTED" ]; then
  echo "VPN_FAILED — no VPN Gate server restored access; continuing WITHOUT VPN (three-source fallback chain will decide)"
  exit 0
fi
exit 0
