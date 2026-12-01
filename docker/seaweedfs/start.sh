#!/bin/sh
# Local S3-compatible storage for expense bills (docker-compose.yml). Starts SeaweedFS, creates the
# development bucket once it answers, then marks itself ready for the healthcheck. The credentials
# in s3.json are for this container only.
set -e
rm -f /tmp/ready
weed server -dir=/data -ip.bind=0.0.0.0 -s3 -s3.port=8333 -s3.config=/etc/fairshare/s3.json \
  -s3.allowedOrigins="${ALLOWED_ORIGINS}" &
server=$!
until echo 's3.bucket.list' | weed shell >/dev/null 2>&1; do sleep 1; done
# Fails harmlessly when the bucket survives from an earlier start (the data is a volume).
echo "s3.bucket.create -name ${BUCKET}" | weed shell >/dev/null 2>&1 || true
touch /tmp/ready
wait "$server"
