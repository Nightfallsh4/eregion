#!/bin/sh
# Run ONLY under an isolated user + network namespace (see the test harness).
set -eu
fixture=$1
bun=$2
original_net=$3
[ "$(readlink /proc/self/ns/net)" != "$original_net" ]
# No public routes, aliases or listeners are installed in the host namespace.
[ "$(id -u)" -eq 0 ]
[ -z "$(ip route show)" ]
dir=$(mktemp -d)
pid=
cleanup() {
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
    rm -rf "$dir"
}
trap cleanup EXIT
openssl req -new -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:P-256 -days 1 \
    -subj /CN=docs.fixture.invalid -addext subjectAltName=DNS:docs.fixture.invalid \
    -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>"$dir/cert.log"
unshare -n sh -eu -c '
    touch "$1/ns-ready"
    while [ ! -e "$1/go" ]; do sleep .02; done
    exec "$2" "$3" server "$1/server-ready" "$1/key.pem" "$1/cert.pem"
' sh "$dir" "$bun" "$fixture" &
pid=$!
wait_for() {
    for _ in $(seq 1 100); do
        [ ! -e "$1" ] || return 0
        kill -0 "$pid" 2>/dev/null || return 1
        sleep .02
    done
    return 1
}
wait_for "$dir/ns-ready"
ip link add ef-client type veth peer name ef-server
ip link set ef-server netns "$pid"
ip addr add 93.184.216.35/24 dev ef-client
ip addr add 10.55.0.1/24 dev ef-client
ip addr add 169.254.169.1/24 dev ef-client
ip -6 addr add fd00::1/64 dev ef-client nodad
ip link set ef-client up
ip link set lo up
nsenter -t "$pid" -n ip addr add 93.184.216.34/24 dev ef-server
nsenter -t "$pid" -n ip addr add 10.55.0.2/24 dev ef-server
nsenter -t "$pid" -n ip addr add 169.254.169.254/24 dev ef-server
nsenter -t "$pid" -n ip -6 addr add fd00::2/64 dev ef-server nodad
nsenter -t "$pid" -n ip link set ef-server up
nft -f - <<'RULES'
table inet factory_fixture {
    counter public_packets {}
    counter protected_packets {}
    chain output {
        type filter hook output priority 0; policy drop;
        ip daddr 93.184.216.34 tcp dport { 4080, 4443 } counter name public_packets accept
        ip daddr { 10.55.0.2, 169.254.169.254, 127.0.0.1 } tcp dport 4080 counter name protected_packets accept
        ip6 daddr fd00::2 tcp dport 4080 counter name protected_packets accept
        ip6 nexthdr icmpv6 accept
    }
}
RULES
touch "$dir/go"
wait_for "$dir/server-ready"
HTTP_PROXY=http://10.55.0.2:4080 HTTPS_PROXY=http://10.55.0.2:4080 NODE_EXTRA_CA_CERTS="$dir/cert.pem" "$bun" "$fixture" client
nft list counter inet factory_fixture public_packets | grep -Eq 'packets [1-9][0-9]* '
nft list counter inet factory_fixture protected_packets | grep -Eq 'packets 0 bytes 0'
printf '%s\n' 'Disposable veth fixture: documented public request left the namespace; no protected packets were sent.'
