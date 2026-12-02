#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Exports SonarQube Cloud results for this analysis (pull request or branch)
# to JSON files and writes a summary table to the GitHub job summary.
#
# Env: SONAR_TOKEN (required), SONAR_HOST_URL (default https://sonarcloud.io),
#      SONAR_PR (pull request number, optional), SONAR_BRANCH (optional)
# Project key is read from sonar-project.properties.
# Output directory: sonar-reports/
# -----------------------------------------------------------------------------
set -uo pipefail

HOST="${SONAR_HOST_URL:-https://sonarcloud.io}"
KEY=$(grep -E '^sonar.projectKey=' sonar-project.properties | cut -d= -f2- | tr -d '\r')
OUT="sonar-reports"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
mkdir -p "$OUT"

if [ -z "${SONAR_TOKEN:-}" ]; then
  echo "## SonarQube: no results (SONAR_TOKEN not available)" >> "$SUMMARY"
  exit 0
fi

# Scope the API calls to this pull request or branch
if [ -n "${SONAR_PR:-}" ]; then
  SCOPE="pullRequest=$SONAR_PR"; LABEL="pull request #$SONAR_PR"
else
  SCOPE="branch=${SONAR_BRANCH:-main}"; LABEL="branch ${SONAR_BRANCH:-main}"
fi

get() { curl -s -u "$SONAR_TOKEN:" "$HOST/api/$1"; }
get "qualitygates/project_status?projectKey=$KEY&$SCOPE"                                   > "$OUT/quality-gate.json"
get "issues/search?componentKeys=$KEY&$SCOPE&impactSoftwareQualities=SECURITY&resolved=false&ps=500" > "$OUT/security-issues.json"
get "issues/search?componentKeys=$KEY&$SCOPE&resolved=false&ps=500"                         > "$OUT/all-issues.json"
get "hotspots/search?projectKey=$KEY&$SCOPE&ps=500"                                         > "$OUT/security-hotspots.json"
get "measures/component?component=$KEY&$SCOPE&metricKeys=vulnerabilities,security_rating,security_hotspots,security_hotspots_reviewed,bugs,code_smells,ncloc" \
                                                                                            > "$OUT/measures.json"

status=$(jq -r '.projectStatus.status // "NOT_AVAILABLE"' "$OUT/quality-gate.json" 2>/dev/null || echo NOT_AVAILABLE)
{
  echo "## SonarQube Cloud quality gate: \`$status\` ($LABEL)"
  echo
  echo "Dashboard: $HOST/dashboard?id=$KEY&$SCOPE"
  echo
  echo "| Condition | Actual | Threshold | Result |"
  echo "|---|---|---|---|"
  jq -r '.projectStatus.conditions[]? | "| \(.metricKey) | \(.actualValue // "-") | \(.comparator) \(.errorThreshold) | \(.status) |"' "$OUT/quality-gate.json" 2>/dev/null
  echo
  echo "### Security findings"
  echo "| Type | Severity / Probability | Location | Message |"
  echo "|---|---|---|---|"
  jq -r '.issues[]? | "| VULNERABILITY | \(.severity // "-") | `\(.component | split(":")[1] // .component):\(.line // "")` | \(.message | gsub("\\|"; "/")) |"' "$OUT/security-issues.json" 2>/dev/null
  jq -r '.hotspots[]? | "| HOTSPOT (\(.status)) | \(.vulnerabilityProbability) | `\(.component | split(":")[1] // .component):\(.line // "")` | \(.message | gsub("\\|"; "/")) |"' "$OUT/security-hotspots.json" 2>/dev/null
  echo
  echo "_Full JSON reports are in the \`sonarqube-reports\` workflow artifact._"
} >> "$SUMMARY"
