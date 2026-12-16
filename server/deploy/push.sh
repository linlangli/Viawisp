#!/usr/bin/env bash
# Runs on the GitHub runner. An earlier push may finish testing after a newer one.
set -euo pipefail
head_sha=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)
if [[ "$head_sha" != "$GITHUB_SHA" ]]; then
  echo "Skipping superseded commit $GITHUB_SHA"
  exit 0
fi
for field in DEPLOY_HOST DEPLOY_USER DEPLOY_PORT DEPLOY_SSH_KEY DEPLOY_KNOWN_HOSTS PILOT_SUBSCRIPTION_ADMIN_KEY PILOT_OPERATOR_KEY PILOT_DATA_KEY; do
  if [[ -z ${!field:-} ]]; then
    echo "::error::Missing production secret: $field"
    exit 1
  fi
done
[[ $DEPLOY_PORT =~ ^[0-9]{1,5}$ && $DEPLOY_USER =~ ^[a-zA-Z0-9_.-]+$ ]]
[[ $DEPLOY_HOST =~ ^[a-zA-Z0-9:][a-zA-Z0-9.:-]*$ ]]
[[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]

umask 077
auth=$(mktemp -d)
trap 'rm -rf -- "$auth"' EXIT
printf '%s\n' "$DEPLOY_SSH_KEY" | tr -d '\r' > "$auth/key"
printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > "$auth/hosts"
unset DEPLOY_SSH_KEY DEPLOY_KNOWN_HOSTS GH_TOKEN
ssh_args=(-F /dev/null -p "$DEPLOY_PORT" -i "$auth/key" -l "$DEPLOY_USER"
  -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes
  -o UserKnownHostsFile="$auth/hosts" -o ConnectTimeout=15 -o ServerAliveInterval=15)
# Keep application credentials separate from the Git archive and all release directories.
python3 - > "$auth/input" <<'PYTHON'
import json, os
names = ("PILOT_SUBSCRIPTION_ADMIN_KEY", "PILOT_OPERATOR_KEY", "PILOT_DATA_KEY", "PROXYCHECK_API_KEY")
print(json.dumps({name: os.environ.get(name, "") for name in names}))
PYTHON
unset PILOT_SUBSCRIPTION_ADMIN_KEY PILOT_OPERATOR_KEY PILOT_DATA_KEY PROXYCHECK_API_KEY
{
  cat "$auth/input"
  git archive --format=tar.gz "$GITHUB_SHA" bin/mihomo-pilot lib templates/base.yaml package.json \
    server/control.py server/subscriptions.py server/worker.py server/requirements.txt server/deploy/activate.sh
} | ssh "${ssh_args[@]}" "$DEPLOY_HOST" "set -eu
    umask 077
    stage=\$(mktemp -d)
    trap 'rm -rf -- \"\$stage\"' EXIT
    cd \"\$stage\"
    IFS= read -r payload
    printf '%s\n' \"\$payload\" > .deploy-input
    unset payload
    tar -xzf -
    bash server/deploy/activate.sh $GITHUB_SHA"
