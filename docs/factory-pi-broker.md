# Factory Pi broker

**Current scope:** Pi-backed management turns and operator model selection. Existing
Pi workflow workers still use their owner-installed offline image model. Worker
broker mounts, the public-web tool, review/test egress and network grants are
not enabled: they require separately verified per-phase containers and a
reviewed egress enforcement profile. A test fixture image is not a Pi coding
worker, and a tested fetcher is not a deployed worker network boundary.

## Trust boundary

The coordinator and the broker are separate trust domains. The broker uses the
owner-enrolled Pi agent directory and runs under a different OS account. Only
those owner-controlled components may open the administrative Unix socket. Do
not mount its socket, parent directory, configuration, Pi agent directory or
process environment into any worker. Never point the broker at an interactive
user's Pi directory.

The administrative socket lives in a broker-owned, non-group-writable directory.
Only the dedicated coordinator account should share its access group. A process
with access to this socket is trusted to attest coordinator job and role
identities, but the broker independently enforces its installation ID and model
allowlist. Each turn first receives a random capability tied to the entire
immutable, expiring binding. The capability can open only once; replay entries
are retained until expiry. Restart invalidates all outstanding capabilities.
The broker bounds the request, response, connection lifetime and number of turns
and cancels provider I/O on disconnect or revocation. It returns only enumerated
errors; raw provider diagnostics, headers and credentials do not cross the socket.
Inventory does not refresh OAuth or invoke a model.

A worker integration must use a distinct socket façade mounted only into a
verified per-phase container. It must not mount the administrative socket or put
all phase capabilities in one container. Names, environment variables and bearer
tokens inside a shared job container do not establish this boundary.

## Owner setup (manual, opt-in)

Use Bun 1.4.0 and a trusted local release with `bun install --frozen-lockfile`.
The broker requires Pi coding-agent and pi-ai **0.73.1**; a mismatched version is
rejected. Locally configured models can use the APIs shipped by that version.
The headless broker does not run extension discovery or execute a project to
register custom providers. Extension-only provider registrations and provider
modes without a resolved Pi request key are unsupported. It passes native Pi
text, tool calls, signatures and usage; it does not accept arbitrary provider
headers, API keys, request hooks or transport options from a turn. Management
expects one valid JSON response, not model-driven direct tool calls.

1. The OS owner installs the [broker service template](../scripts/factory/eregion-factory-model-broker.service)
   separately from the [coordinator service](../scripts/factory/eregion-factory.service).
   Use a dedicated, unprivileged **broker account** and a different coordinator
   account. Give only these accounts the socket's access group. Use a trusted
   root-controlled release path, broker-owned socket directory (0750), and
   owner-only configuration and state (0600/0700). The coordinator must not be
   able to write the broker's installation, agent directory or socket parent.
2. As the **broker account** from a trusted empty working directory, start the
   pinned Pi CLI with `PI_CODING_AGENT_DIR` pointing at its private agent
   directory, e.g. `/var/lib/eregion-factory-broker/pi`, and use Pi's `/login`
   for the desired provider. Follow Pi's provider-supported API key enrollment
   where appropriate. Do not copy your interactive `auth.json`, shell
   environment, sessions or OAuth tokens. Secret input and any browser login
   are operator actions outside the dashboard. Provider login and entitlement
   do not imply that API usage is included in a subscription.
3. Give the broker a new mode-0600 enrollment outside every worker root. Example
   (replace the model with an exact model ID in the installed Pi registry):

   ```json
   {
     "version": 1,
     "installationId": "local-factory",
     "socketPath": "/run/eregion-factory-model-broker/control.sock",
     "agentDir": "/var/lib/eregion-factory-broker/pi",
     "allowedModels": ["openai-codex/EXACT_MODEL_ID"],
     "authModes": { "openai-codex": "oauth" }
   }
   ```

   Default `stored` mode requires a Pi-stored credential. Set `oauth` to require
   a subscription login for the chosen provider, or `api-key` to require a
   Pi-stored API key explicitly. `pi-config` selects owner-configured Pi
   environment or `models.json` credentials, with no stored login. The broker
   does not fall back from a missing/failed stored credential to `models.json`,
   ambient keys, another model or another provider. Adding another supported
   provider requires only Pi enrollment, its explicit auth mode and an exact
   allowlist entry, followed by a broker restart. Review terms, entitlements,
   possible charges and quotas before approving any real request.
4. Install/start the service only after reviewing its paths and permissions.
   To rotate or revoke a login, stop the broker, use Pi as the broker identity,
   then restart. A restart closes streams and invalidates issued capabilities;
   it does not retry them. On provider rejection, inspect the operator account's
   entitlement, quota and exact model outside the worker. Inventory checks
   configured authentication only, not whether a provider will accept a call.

## Empty coordinator configuration

A new installation can use a private configuration without cloning a repository
or selecting a worker image. Use a **new** private path rather than overwriting
an existing file. Example, with a new dashboard secret generated locally:

```json
{
  "stateDir": "/var/lib/eregion-factory/state",
  "operatorId": "factory-owner",
  "projects": [],
  "repos": [],
  "intent": { "version": 1, "standingPreferences": [], "priorities": {} },
  "dashboard": { "port": 4318, "secret": "REPLACE_WITH_RANDOM_SECRET" },
  "piBroker": {
    "installationId": "local-factory",
    "socketPath": "/run/eregion-factory-model-broker/control.sock"
  }
}
```

Run `bun run factory -- doctor --config <private-config>` as the coordinator
account. `no-projects` is an idle state, not a request to fabricate a repository.
`doctor` is read-only and opening the loopback dashboard performs no model call.
In **Agents**, select an allowed model for each management role in its scope.
Sign in outside the browser if the selected Pi provider is not authenticated.
Selections apply to new turns; existing pinned turns keep their exact models.
A missing broker leaves setup readable but blocks Pi-backed inference. Existing
`management.endpoint` configurations remain supported and are mutually
exclusive with `piBroker`.

Back up private settings and SQLite state before applying a revised enrollment;
make a separate protected backup of the broker configuration. Keep the agent
store off workers, preview bundles and verification, including update probation.
No schema change is needed for these settings (schema 26); older builds do not
understand `piBroker`. Use the previous approved settings/config alongside a
proper rollback with the coordinator stopped; do not overwrite newer task
state with a stale database just to switch models.

## Disposable checks

```sh
bun test tests/factory-pi-{provider,broker,settings,network-acceptance}.test.ts tests/factory-empty-setup.test.ts tests/factory-network-fetch.test.ts
EREGION_FACTORY_DOCS_NETNS_TEST=1 bun test tests/factory-network-disposable.test.ts
```

The second test requires Linux user namespaces, `ip`, `nsenter`, `unshare`,
`nft` and `openssl`. It creates two disposable namespaces linked only to one
another; the simulated public address is not accessed on the Internet. It
checks pinned HTTP(S), TLS hostname validation and zero packets to protected
destinations even when proxy environment variables are present.
This is **not** the reviewer/tester Podman gate. No arbitrary protocol/port
matrix is supported for workers today; current worker, verification and
probation networking remains offline. No real provider, subscription, public
website or deployment is exercised by these tests.
