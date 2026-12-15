#!/usr/bin/env bash
# Seeds the registry with a Node, Device, two Sources (child -> parent), a Flow, a Sender and a Receiver,
# then keeps the Node alive with heartbeats until killed.
#
# nmos-testing's IS-04-02 suite registers its own resources without heartbeating them, so they are
# garbage-collected before test_25 (ancestry) runs and it reports "No Sources found in registry".
# A heartbeated seed keeps at least one Source present for the duration of the run.
#
# It also creates a persistent Query API subscription per API version: the suite's
# GET/OPTIONS /subscriptions/{subscriptionId} tests (auto_query_18/19) can only run if one exists.
#
# Usage: seed-registry.sh <registry-host-ip> [port] [api-version]
set -euo pipefail

HOST="${1:?registry host ip required}"
PORT="${2:-8080}"
VER="${3:-v1.3}"
REG="http://${HOST}:${PORT}/x-nmos/registration/${VER}"

NODE=3b8be755-08ff-452b-b217-c9151eb21193
DEVICE=9126cc2f-4c26-4c9b-a6cd-93c4381c9be5
SRC_PARENT=0f1d2b7c-5d5a-4f0e-8a38-4c2d4f6d9a01
SRC_CHILD=0f1d2b7c-5d5a-4f0e-8a38-4c2d4f6d9a02
FLOW=0f1d2b7c-5d5a-4f0e-8a38-4c2d4f6d9a03
SENDER=0f1d2b7c-5d5a-4f0e-8a38-4c2d4f6d9a04
RECEIVER=0f1d2b7c-5d5a-4f0e-8a38-4c2d4f6d9a05
V="1539092520:12286989"

post() {
  curl -fsS -o /dev/null -w "POST $1 -> %{http_code}\n" -X POST "${REG}/resource" \
    -H 'Content-Type: application/json' -d "{\"type\":\"$1\",\"data\":$2}"
}

post node '{"id":"'$NODE'","version":"'$V'","label":"Seed Node","description":"CI seed node","tags":{},
  "href":"http://'$HOST'/","hostname":"seed-node","caps":{},
  "api":{"versions":["v1.2","v1.3"],"endpoints":[{"host":"'$HOST'","port":80,"protocol":"http"}]},
  "services":[],"clocks":[],"interfaces":[]}'
post device '{"id":"'$DEVICE'","version":"'$V'","label":"Seed Device","description":"CI seed device","tags":{},
  "type":"urn:x-nmos:device:generic","node_id":"'$NODE'","senders":[],"receivers":[],"controls":[]}'
post source '{"id":"'$SRC_PARENT'","version":"'$V'","label":"Seed Parent Source","description":"CI seed parent source",
  "tags":{},"caps":{},"format":"urn:x-nmos:format:video","clock_name":null,"device_id":"'$DEVICE'","parents":[]}'
post source '{"id":"'$SRC_CHILD'","version":"'$V'","label":"Seed Child Source","description":"CI seed child source",
  "tags":{},"caps":{},"format":"urn:x-nmos:format:video","clock_name":null,"device_id":"'$DEVICE'","parents":["'$SRC_PARENT'"]}'
post flow '{"id":"'$FLOW'","version":"'$V'","label":"Seed Flow","description":"CI seed flow","tags":{},
  "format":"urn:x-nmos:format:video","source_id":"'$SRC_CHILD'","device_id":"'$DEVICE'","parents":[],
  "grain_rate":{"numerator":25,"denominator":1},"frame_width":1920,"frame_height":1080,
  "interlace_mode":"progressive","colorspace":"BT709","media_type":"video/raw",
  "components":[{"name":"Y","width":1920,"height":1080,"bit_depth":10},
                {"name":"Cb","width":960,"height":1080,"bit_depth":10},
                {"name":"Cr","width":960,"height":1080,"bit_depth":10}]}'

post sender '{"id":"'$SENDER'","version":"'$V'","label":"Seed Sender","description":"CI seed sender","tags":{},
  "flow_id":"'$FLOW'","transport":"urn:x-nmos:transport:rtp","device_id":"'$DEVICE'","manifest_href":"http://'$HOST'/seed.sdp",
  "interface_bindings":[],"subscription":{"receiver_id":null,"active":false}}'
post receiver '{"id":"'$RECEIVER'","version":"'$V'","label":"Seed Receiver","description":"CI seed receiver","tags":{},
  "format":"urn:x-nmos:format:video","caps":{"media_types":["video/raw"]},"device_id":"'$DEVICE'",
  "transport":"urn:x-nmos:transport:rtp","interface_bindings":[],"subscription":{"sender_id":null,"active":false}}'

# Subscriptions are scoped to the API version they were created under, so make one per version the
# registry serves. A version it does not serve is skipped.
for v in v1.2 v1.3; do
  curl -sS -o /dev/null -w "POST subscription ($v) -> %{http_code}\n" -X POST \
    "http://${HOST}:${PORT}/x-nmos/query/${v}/subscriptions" -H 'Content-Type: application/json' \
    -d '{"max_update_rate_ms":100,"persist":true,"resource_path":"/nodes","params":{}}' || true
done

echo "Seeded; sending heartbeats for node ${NODE}"
while true; do
  curl -fsS -o /dev/null -X POST "${REG}/health/nodes/${NODE}" || echo "heartbeat failed" >&2
  sleep 4
done
