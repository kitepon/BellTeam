#!/bin/sh
# Fail closed: block this container's own egress to private/loopback-other/link-local/CGNAT ranges before Chromium exists,
# then drop to the unprivileged user with no capabilities. Any failure exits (the restart policy retries; Chromium never starts unguarded).
set -eu
iptables -F OUTPUT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8 0.0.0.0/8 224.0.0.0/4; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
# Verify the guard is in place before starting anything.
[ "$(iptables -S OUTPUT | grep -c -- '-j REJECT')" -ge 8 ]
exec setpriv --reuid=1002 --regid=1002 --clear-groups --bounding-set=-all --inh-caps=-all --no-new-privs node /app/launcher.mjs
