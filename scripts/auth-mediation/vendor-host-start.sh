#!/bin/sh
# Fail closed: install this container's egress rules before the vendor host listens, then drop to 1003:1001 with no capability.
# Any failure exits (the restart policy retries). Contract: docs/architecture/modules/runtime/vendor-host-unit.md.
set -eu
PATH="$PATH:/usr/sbin:/sbin"
iptables -F OUTPUT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for proto in udp tcp; do
  iptables -A OUTPUT -o lo -d 127.0.0.11 -p "$proto" -m conntrack --ctorigdstport 53 -j ACCEPT
done
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8 0.0.0.0/8 224.0.0.0/4 240.0.0.0/4; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
iptables -A OUTPUT -p tcp --dport 443 -j ACCEPT
iptables -A OUTPUT -p tcp --dport 53 -j ACCEPT
iptables -A OUTPUT -p udp --dport 53 -j ACCEPT
iptables -A OUTPUT -j REJECT
# Verify the last rule is in place before serving.
iptables -C OUTPUT -j REJECT
# The service turns IPv6 off; where it is on all the same, nothing leaves over it.
if [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 1)" = 0 ]; then
  ip6tables -F OUTPUT
  ip6tables -A OUTPUT -j REJECT
fi
exec setpriv --reuid=1003 --regid=1001 --clear-groups --bounding-set=-all --inh-caps=-all --no-new-privs node /app/src/auth-mediation-vendorhost.mjs
