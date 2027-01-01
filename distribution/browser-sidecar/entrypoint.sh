#!/bin/sh
# Fail closed: block this container's own egress before Chromium exists, then drop to the unprivileged user with no capabilities.
# Any failure exits (the restart policy retries; Chromium never starts unguarded). Contract: docs/architecture/modules/browser/README.md ("サイドカーの出口規則").
#
# Loopback is closed to page traffic whatever the DNS answer: a public name resolving to 127.0.0.1 would otherwise reach Chromium's unauthenticated
# --remote-debugging-port and the launcher's relay on 7788. Only three flows may use lo:
#   1. root (the docker healthcheck, uid 0; Chromium and the launcher run as 1002)
#   2. the launcher's CDP link: source 127.0.0.2 -> 127.0.0.1 (the launcher binds 127.0.0.2; a page cannot pick its source, and a page that connects to
#      127.0.0.2 has destination 127.0.0.2, so it never matches -d 127.0.0.1)
#   3. Docker's embedded DNS (127.0.0.11), original destination port 53 only
set -eu
iptables -F OUTPUT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -o lo -m owner --uid-owner 0 -j ACCEPT
iptables -A OUTPUT -o lo -s 127.0.0.2 -d 127.0.0.1 -j ACCEPT
for proto in udp tcp; do
  iptables -A OUTPUT -o lo -d 127.0.0.11 -p "$proto" -m conntrack --ctorigdstport 53 -j ACCEPT
done
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8 0.0.0.0/8 224.0.0.0/4 240.0.0.0/4; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
# Verify the guard is in place before starting anything: the three loopback exceptions exist, the blanket "all lo" accept does not.
[ "$(iptables -S OUTPUT | grep -c -- '-j REJECT')" -ge 9 ]
iptables -C OUTPUT -o lo -s 127.0.0.2 -d 127.0.0.1 -j ACCEPT
if iptables -C OUTPUT -o lo -j ACCEPT 2>/dev/null; then exit 1; fi

# IPv6: when the stack is on, loopback / link-local / unique-local / multicast and the IPv4-embedding ranges are refused too (v4-mapped, NAT64, 6to4, Teredo).
# When the host turns it off (compose sets net.ipv6.conf.all.disable_ipv6) there is nothing to filter.
if [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 1)" = 0 ]; then
  ip6tables -F OUTPUT
  ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  ip6tables -A OUTPUT -o lo -m owner --uid-owner 0 -j ACCEPT
  for net in ::/96 ::ffff:0:0/96 64:ff9b::/96 2002::/16 2001::/32 fc00::/7 fe80::/10 fec0::/10 ff00::/8; do
    ip6tables -A OUTPUT -d "$net" -j REJECT
  done
  [ "$(ip6tables -S OUTPUT | grep -c -- '-j REJECT')" -ge 9 ]
fi
exec setpriv --reuid=1002 --regid=1002 --groups=1001 --bounding-set=-all --inh-caps=-all --no-new-privs node /app/distribution/browser-sidecar/launcher.mjs
