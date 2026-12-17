# CAC Grafana assets (ENC-1035)

Repo-canonical Grafana specs for the CAC daemon, following the pattern used for Enclave. Stack: Grafana Cloud stack "shippopotamuslabs" (the same Grafana as Enclave).

## Files

- `dashboard-cac-overview.json` — "CAC — Daemon Overview" (uid `cac-daemon-overview`): sessions over time, provisioning success/failure by environment with duration p95, auth refusals by reason, daemon health (uptime, telemetry exports), and a Loki logs panel for provisioning failures. Datasources are templating variables (`prometheus`, `loki`), so the dashboard imports without fixed datasource uids.
- `alerting/rules.yaml` — Grafana file-provisioning alert rule `cac-provisioning-failures` in folder "CAC": fires when `increase(cac_provisioning_failures_total[10m]) > 0` sustained for 10m, severity warning. Triage fields: environment, exit_code, stage.
- `alerting/contactpoints.yaml` — contact point `cac-alerts-email`, an email receiver.
- `alerting/policies.yaml` — root notification policy routing to `cac-alerts-email`.

## Alert destination

Alerts go to the named contact point `cac-alerts-email` (browntown.development@gmail.com). Confirm that destination at import time and replace it in `alerting/contactpoints.yaml` if alerts should go elsewhere.

## Daemon configuration

Set these Fly secrets on the daemon (names only here; values never live in this repo):

- `CAC_OTLP_ENDPOINT`
- `CAC_OTLP_USERNAME`
- `CAC_OTLP_PASSWORD`
- `CAC_OTLP_EXPORT_INTERVAL_MS` (optional, default 30000)

Grafana Cloud OTLP endpoint shape: `https://otlp-gateway-<region>.grafana.net/otlp`, where the username is the Grafana Cloud instance ID and the password is a Grafana Cloud API token. The daemon posts to `<endpoint>/v1/metrics` and `<endpoint>/v1/logs` with Basic auth. Equivalent `telemetry` fields exist in cac.json; env wins over file.

Metric notes: OTLP to Mimir converts dots to underscores. The daemon emits cumulative counters and histograms already named in the `cac_*` form used by the dashboard queries (for example `cac_sessions_created_total`, `cac_provisioning_duration_ms_bucket` after histogram conversion).

Log label assumption: the Loki panel queries `{service_name="cac-daemon"} |= "provisioning"`, assuming Grafana Cloud maps the OTLP resource attribute `service.name="cac-daemon"` to the `service_name` label. Verify that label on first import and adjust the query if the stack names it differently.

## Import steps

1. Dashboard: Grafana > Dashboards > New > Import, upload `dashboard-cac-overview.json`, and pick the stack's Prometheus and Loki datasources for the two template variables.
2. Alert rule datasource: `alerting/rules.yaml` names the hosted Prometheus datasource by its literal Grafana Cloud uid, `grafanacloud-prom`. If this stack's Prometheus datasource uid differs, replace that one value before provisioning the rule, or the rule never evaluates.
2. Alerting: copy `alerting/` into the Grafana provisioning directory (`provisioning/alerting/`) and restart Grafana, or recreate the same rule, contact point, and policy through the Alerting API/UI. For Grafana Cloud, use the Alerting API where file provisioning is not available.

## Acceptance walkthrough

1. Configure the OTLP secrets and restart the daemon; confirm the boot log line announcing telemetry export.
2. Create a session in an environment with a deliberately failing bootstrap script.
3. Watch `cac_provisioning_failures_total` appear with environment, script_revision, exit_code, and stage labels, and the matching ERROR log record in the Loki panel.
4. Keep failures occurring (or repeat) so the 10-minute sustained condition holds and watch the `cac-provisioning-failures` alert fire and route to `cac-alerts-email`.

## Verification status

Verified by automated tests: the OTLP payload shapes, cumulative counters, histogram buckets, log records, auth header, failure swallowing, config resolution, secret masking, and MCP auth events (see `test/telemetry.test.ts`). Needs the live import: dashboard rendering against the real stack, the Loki label name, alert delivery to the email destination, and the end-to-end walkthrough above. None of those were exercised against the live Grafana Cloud stack in this change.
