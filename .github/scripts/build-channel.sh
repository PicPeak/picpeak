#!/usr/bin/env bash
# Prints the release channel an image build belongs to, from the branch or
# tag it is built from, for /app/BUILD_CHANNEL (backend/src/utils/
# releaseChannel.js). The stamp wins over backend/package.json's version,
# which on the stable branch still says -beta.N during a promotion.
#
#   stable branch, stable tag vX.Y.Z      -> stable
#   main, beta tag vX.Y.Z-beta.N          -> beta
#   a pull request                        -> the channel of its base branch
#   anything else                         -> nothing (the version decides)
#
# Inputs (env): EVENT_NAME, REF (a release passes refs/tags/<tag_name>),
# BASE_REF (the PR's base branch).
set -euo pipefail

ref="${REF:-}"
if [[ "${EVENT_NAME:-}" == "pull_request" ]]; then
  ref="refs/heads/${BASE_REF:-}"
fi

case "$ref" in
  refs/heads/stable) echo stable ;;
  refs/heads/main) echo beta ;;
  *)
    if [[ "$ref" =~ ^refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      echo stable
    elif [[ "$ref" =~ ^refs/tags/v[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$ ]]; then
      echo beta
    else
      echo ""
    fi
    ;;
esac
